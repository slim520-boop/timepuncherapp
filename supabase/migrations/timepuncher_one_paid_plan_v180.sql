-- TimePuncher v1.8.0: one paid plan (Pro Unlimited, $4.99 a month) and a free plan for up to 10 active employees.
-- Idempotent. Apply before the site and Worker are deployed, so the new free limit works as soon as it is advertised.
--
--   * Free teams: 5 -> 10 active employees.
--   * Any paid plan value ('pro', 'unlimited', 'ai'): no employee limit. New subscriptions are saved as 'ai'.

BEGIN;

-- 1. Employee limit ----------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.team_employees_enforce_limit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_plan text;
  v_count integer;
begin
  if new.active and (tg_op = 'INSERT' or old.active = false or old.team_id <> new.team_id) then
    select t.plan into v_plan from public.teams t where t.id = new.team_id for update;
    if v_plan in ('pro', 'unlimited', 'ai') then
      return new; -- no active employee cap
    end if;
    -- 'free' (and any unexpected value) keeps the free cap
    select count(*) into v_count from public.team_employees e
      where e.team_id = new.team_id and e.active and e.id <> new.id;
    if v_count >= 10 then
      raise exception 'FREE_PLAN_EMPLOYEE_LIMIT: Free teams are limited to 10 active employees. Upgrade to Pro Unlimited for any number of employees.'
        using errcode = 'P0001';
    end if;
  end if;
  return new;
end; $function$;

-- 2. New teams start with max_employees = 10. The insert check and policy must agree with the default.
ALTER TABLE public.teams ALTER COLUMN max_employees SET DEFAULT 10;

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
         or new.max_employees is distinct from 10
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

ALTER POLICY teams_owner_insert ON public.teams
  WITH CHECK (owner_id = (SELECT auth.uid()) AND plan = 'free' AND max_employees = 10);

-- 3. Existing teams -------------------------------------------------------------------
UPDATE public.teams SET max_employees = 10 WHERE plan = 'free' AND max_employees IS DISTINCT FROM 10;
UPDATE public.teams SET max_employees = NULL WHERE plan IN ('pro', 'unlimited', 'ai') AND max_employees IS NOT NULL;

COMMIT;
