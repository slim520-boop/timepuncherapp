-- TimePuncher v1.4.19: paid Team plans (Team Pro $9/mo up to 25 employees, Team Unlimited $15/mo unlimited)
-- Idempotent and non-destructive. Review, then apply once to project tycxtjvdlsrtqtqzthyh.
-- Live state inspected read-only on Dec 21, 2026:
--   teams.plan check allows only 'free','pro'; teams.max_employees is NOT NULL with CHECK (max_employees > 0)
--   authenticated has column-level UPDATE only on name, overtime_threshold_hours, overtime_multiplier
--   service_role currently has NO SELECT/UPDATE on public.teams (needed by the Stripe webhook) -> granted below
--   employee limit trigger: team_employees_enforce_limit -> private.team_employees_enforce_limit() (only caps plan='free')

BEGIN;

-- 1. Billing columns -------------------------------------------------------
ALTER TABLE public.teams ADD COLUMN IF NOT EXISTS stripe_customer_id text;
ALTER TABLE public.teams ADD COLUMN IF NOT EXISTS stripe_subscription_id text;
ALTER TABLE public.teams ADD COLUMN IF NOT EXISTS subscription_status text;
ALTER TABLE public.teams ADD COLUMN IF NOT EXISTS current_period_end timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS teams_stripe_customer_id_uidx
  ON public.teams (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS teams_stripe_subscription_id_uidx
  ON public.teams (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;

-- 2. Plan + max_employees constraints --------------------------------------
ALTER TABLE public.teams DROP CONSTRAINT IF EXISTS teams_plan_check;
ALTER TABLE public.teams ADD CONSTRAINT teams_plan_check
  CHECK (plan IN ('free', 'pro', 'unlimited'));

ALTER TABLE public.teams ALTER COLUMN max_employees DROP NOT NULL;
ALTER TABLE public.teams DROP CONSTRAINT IF EXISTS teams_max_employees_check;
ALTER TABLE public.teams ADD CONSTRAINT teams_max_employees_check
  CHECK (max_employees IS NULL OR max_employees > 0);

-- Optional consistency: keep max_employees aligned with plan for existing rows (no-op while all rows are free/5).
UPDATE public.teams SET max_employees = 25 WHERE plan = 'pro' AND max_employees IS DISTINCT FROM 25;
UPDATE public.teams SET max_employees = NULL WHERE plan = 'unlimited' AND max_employees IS NOT NULL;
UPDATE public.teams SET max_employees = 5 WHERE plan = 'free' AND max_employees IS DISTINCT FROM 5;

-- 3. Employee-limit trigger: free <= 5, pro <= 25, unlimited = no cap --------
CREATE OR REPLACE FUNCTION private.team_employees_enforce_limit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_plan text;
  v_max integer;
  v_count integer;
  v_limit integer;
begin
  if new.active and (tg_op = 'INSERT' or old.active = false or old.team_id <> new.team_id) then
    select t.plan, t.max_employees into v_plan, v_max from public.teams t where t.id = new.team_id for update;
    if v_plan = 'unlimited' then
      return new; -- no active employee cap
    elsif v_plan = 'pro' then
      v_limit := 25;
    else
      -- 'free' (and any unexpected value) keeps the free cap
      v_limit := 5;
    end if;
    select count(*) into v_count from public.team_employees e
      where e.team_id = new.team_id and e.active and e.id <> new.id;
    if v_count >= v_limit then
      if v_plan = 'pro' then
        raise exception 'PRO_PLAN_EMPLOYEE_LIMIT: Team Pro supports up to 25 active employees. Upgrade to Team Unlimited for unlimited employees.'
          using errcode = 'P0001';
      else
        raise exception 'FREE_PLAN_EMPLOYEE_LIMIT: Free teams are limited to 5 active employees. Upgrade to Team Pro ($9/mo, up to 25) or Team Unlimited ($15/mo, unlimited).'
          using errcode = 'P0001';
      end if;
    end if;
  end if;
  return new;
end; $function$;

REVOKE ALL ON FUNCTION private.team_employees_enforce_limit() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS team_employees_enforce_limit ON public.team_employees;
CREATE TRIGGER team_employees_enforce_limit
  BEFORE INSERT OR UPDATE OF active, team_id ON public.team_employees
  FOR EACH ROW EXECUTE FUNCTION private.team_employees_enforce_limit();

-- 4. Block self-upgrades on public.teams ------------------------------------
-- SECURITY INVOKER on purpose: current_user is then the role that issued the UPDATE
-- ('authenticated'/'anon' via PostgREST, 'service_role' for the webhook, 'postgres' for
-- SECURITY DEFINER manager RPCs such as rotate_kiosk_token / unlock_* which run as owner).
CREATE OR REPLACE FUNCTION private.teams_protect_billing()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' then
      if new.plan is distinct from 'free'
         or new.max_employees is distinct from 5
         or new.stripe_customer_id is not null
         or new.stripe_subscription_id is not null
         or new.subscription_status is not null
         or new.current_period_end is not null then
        raise exception 'NOT_ALLOWED: plan and billing fields are managed by TimePuncher billing' using errcode = '42501';
      end if;
    else
      if new.plan is distinct from old.plan
         or new.max_employees is distinct from old.max_employees
         or new.stripe_customer_id is distinct from old.stripe_customer_id
         or new.stripe_subscription_id is distinct from old.stripe_subscription_id
         or new.subscription_status is distinct from old.subscription_status
         or new.current_period_end is distinct from old.current_period_end
         or new.owner_id is distinct from old.owner_id then
        raise exception 'NOT_ALLOWED: plan and billing fields are managed by TimePuncher billing' using errcode = '42501';
      end if;
    end if;
  end if;
  return new;
end; $function$;

REVOKE ALL ON FUNCTION private.teams_protect_billing() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS teams_protect_billing ON public.teams;
CREATE TRIGGER teams_protect_billing
  BEFORE INSERT OR UPDATE ON public.teams
  FOR EACH ROW EXECUTE FUNCTION private.teams_protect_billing();

-- Column-level privileges (defense in depth). Managers keep UPDATE on name/overtime settings only.
REVOKE UPDATE ON public.teams FROM anon, authenticated;
GRANT UPDATE (name, overtime_threshold_hours, overtime_multiplier) ON public.teams TO authenticated;
REVOKE INSERT ON public.teams FROM anon, authenticated;
GRANT INSERT (owner_id, name, overtime_threshold_hours, overtime_multiplier) ON public.teams TO authenticated;

-- Managers may read their own billing status (RLS teams_owner_select limits rows to the owner).
GRANT SELECT (stripe_customer_id, stripe_subscription_id, subscription_status, current_period_end) ON public.teams TO authenticated;

-- The Stripe webhook (Worker) reads and updates teams with the service role key.
GRANT SELECT, UPDATE ON public.teams TO service_role;

-- 5. anon stays locked out; RLS stays on ------------------------------------
REVOKE ALL ON public.teams FROM anon;
REVOKE ALL ON public.team_employees FROM anon;
REVOKE ALL ON public.team_shifts FROM anon;
REVOKE ALL ON public.team_pin_attempts FROM anon;
REVOKE ALL ON public.user_data FROM anon;

ALTER TABLE public.teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_pin_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_data ENABLE ROW LEVEL SECURITY;

COMMIT;

-- Post-apply checks (read-only):
--   select column_name from information_schema.columns where table_schema='public' and table_name='teams' and column_name like 'stripe%' or column_name in ('subscription_status','current_period_end');
--   select conname, pg_get_constraintdef(oid) from pg_constraint where conrelid='public.teams'::regclass and conname in ('teams_plan_check','teams_max_employees_check');
--   select tgname, pg_get_triggerdef(oid) from pg_trigger where tgrelid='public.teams'::regclass and not tgisinternal;
--   select grantee, privilege_type, column_name from information_schema.column_privileges where table_schema='public' and table_name='teams' and grantee in ('anon','authenticated','service_role') order by 1,2,3;
