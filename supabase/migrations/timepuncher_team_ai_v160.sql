-- TimePuncher v1.6.0: Team Unlimited AI plan, AI usage limits and saved weekly summaries.
-- Idempotent and non-destructive. Safe to apply before the site is deployed.
--
--   * plan 'ai' has no employee limit, everything in 'pro' and the AI assistant. It replaces 'unlimited', which is no
--     longer sold. 'unlimited' stays allowed so the old value never breaks anything.
--   * team_ai_usage counts AI requests per team, month and kind. Only the Worker (service role) can write it,
--     so a browser cannot reset its own limit. The manager can read their own count.
--   * team_weekly_summaries keeps one summary per team and week. Questions and answers are not stored.

BEGIN;

-- 1. Allow the new plan ------------------------------------------------------------
ALTER TABLE public.teams DROP CONSTRAINT IF EXISTS teams_plan_check;
ALTER TABLE public.teams ADD CONSTRAINT teams_plan_check
  CHECK (plan IN ('free', 'pro', 'unlimited', 'ai'));

-- 2. Functions that check the plan (same as before, with 'ai' added) ----------------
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
    if v_plan in ('unlimited', 'ai') then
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
        raise exception 'PRO_PLAN_EMPLOYEE_LIMIT: Team Pro supports up to 25 active employees. Upgrade to Team Unlimited AI for unlimited employees.'
          using errcode = 'P0001';
      else
        raise exception 'FREE_PLAN_EMPLOYEE_LIMIT: Free teams are limited to 5 active employees. Upgrade to Team Pro (up to 25) or Team Unlimited AI (unlimited).'
          using errcode = 'P0001';
      end if;
    end if;
  end if;
  return new;
end; $function$;

CREATE OR REPLACE FUNCTION private.add_shift_image(p_shift_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := (select auth.uid());
  v_role text;
  v_shift public.team_shifts%rowtype;
  v_plan text;
  v_active boolean;
  v_id uuid := gen_random_uuid();
  v_path text;
begin
  if v_uid is null then raise exception 'NOT_SIGNED_IN: sign in required' using errcode = '42501'; end if;
  v_role := private.shift_role(p_shift_id);
  if v_role is null then raise exception 'NOT_ALLOWED: you can only add images to your own shifts' using errcode = '42501'; end if;
  -- Locking the shift makes simultaneous uploads count correctly.
  select * into v_shift from public.team_shifts s where s.id = p_shift_id for update;
  select t.plan into v_plan from public.teams t where t.id = v_shift.team_id;
  if v_plan not in ('pro', 'unlimited', 'ai') then
    raise exception 'PAID_PLAN_REQUIRED: Screenshots on shifts are part of the paid team plans.' using errcode = 'P0001';
  end if;
  if v_role = 'employee' then
    select e.active into v_active from public.team_employees e where e.id = v_shift.employee_id;
    if not v_active then raise exception 'NOT_ALLOWED: this employee is not active' using errcode = '42501'; end if;
    if v_shift.approved then raise exception 'SHIFT_APPROVED: This shift was approved by your manager and can no longer be changed.' using errcode = '42501'; end if;
  end if;
  if (select count(*) from public.team_shift_attachments a where a.shift_id = p_shift_id) >= 5 then
    raise exception 'IMAGE_LIMIT: A shift can have up to 5 images. Remove one first.' using errcode = 'P0001';
  end if;
  v_path := v_shift.team_id || '/' || p_shift_id || '/' || v_id || '.jpg';
  insert into public.team_shift_attachments (id, team_id, shift_id, uploaded_by, path)
    values (v_id, v_shift.team_id, p_shift_id, v_uid, v_path);
  return jsonb_build_object('id', v_id, 'path', v_path);
end; $function$;

CREATE OR REPLACE FUNCTION private.my_team_memberships()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'employee_id', e.id,
    'team_id', e.team_id,
    'team_name', t.name,
    'display_name', e.display_name,
    'active', e.active,
    'images_enabled', t.plan IN ('pro', 'unlimited', 'ai'),
    'overtime_threshold_hours', t.overtime_threshold_hours,
    'overtime_multiplier', t.overtime_multiplier
  ) ORDER BY e.created_at), '[]'::jsonb)
  FROM public.team_employees e
  JOIN public.teams t ON t.id = e.team_id
  WHERE e.user_id = (SELECT auth.uid())
    AND (SELECT auth.uid()) IS NOT NULL;
$function$;

-- 3. Usage counter -------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.team_ai_usage (
  team_id uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  period date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('ask', 'summary')),
  used integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  PRIMARY KEY (team_id, period, kind)
);

-- 4. Saved weekly summaries -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.team_weekly_summaries (
  team_id uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  week_start date NOT NULL,
  summary text NOT NULL CHECK (char_length(summary) <= 8000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, week_start)
);

ALTER TABLE public.team_ai_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_weekly_summaries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.team_ai_usage, public.team_weekly_summaries FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.team_ai_usage, public.team_weekly_summaries TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.team_ai_usage, public.team_weekly_summaries TO service_role;

DROP POLICY IF EXISTS team_ai_usage_select ON public.team_ai_usage;
CREATE POLICY team_ai_usage_select ON public.team_ai_usage
  FOR SELECT TO authenticated USING (private.owns_team(team_id));
DROP POLICY IF EXISTS team_weekly_summaries_select ON public.team_weekly_summaries;
CREATE POLICY team_weekly_summaries_select ON public.team_weekly_summaries
  FOR SELECT TO authenticated USING (private.owns_team(team_id));

-- 5. Take one request from this month's allowance, or give it back if the AI call failed --------
-- ai_use returns how many are left, or -1 when the allowance is used up. One statement, so two
-- requests at the same moment cannot both take the last one.
CREATE OR REPLACE FUNCTION public.ai_use(p_team_id uuid, p_kind text, p_limit integer)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
declare
  v_used integer;
begin
  if p_limit < 1 then return -1; end if;
  insert into public.team_ai_usage as u (team_id, period, kind, used)
    values (p_team_id, date_trunc('month', now() at time zone 'utc')::date, p_kind, 1)
    on conflict (team_id, period, kind) do update set used = u.used + 1 where u.used < p_limit
    returning u.used into v_used;
  if v_used is null then return -1; end if;
  return p_limit - v_used;
end; $function$;

CREATE OR REPLACE FUNCTION public.ai_refund(p_team_id uuid, p_kind text)
 RETURNS void
 LANGUAGE sql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
  update public.team_ai_usage set used = greatest(used - 1, 0)
  where team_id = p_team_id and kind = p_kind and period = date_trunc('month', now() at time zone 'utc')::date;
$function$;

REVOKE ALL ON FUNCTION public.ai_use(uuid, text, integer), public.ai_refund(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_use(uuid, text, integer), public.ai_refund(uuid, text) TO service_role;

COMMIT;
