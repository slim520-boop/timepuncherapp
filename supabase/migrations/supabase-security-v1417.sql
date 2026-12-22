-- ============================================================================
-- TimePuncher Team Time Clock Security Migration (v1.4.17)
-- Target project: Supabase tycxtjvdlsrtqtqzthyh
--
-- Safe & non-destructive:
--   * Preserves all existing teams, employees, PINs, and shifts.
--   * Idempotent: safe to re-run if needed.
--
-- What this migration adds/hardens:
--   1b) Safety pass to bcrypt-hash any non-bcrypt pin_hash values (no-op if already bcrypt).
--   1c) Server-side PIN rate limiting & lockout audit log:
--       - 5 wrong PINs for the same employee in 15 min -> 15-min employee lockout
--       - 10 wrong PINs across the team in 15 min      -> 15-min team lockout
--       - Exact lockout message: "Too many wrong PINs. Try again in 15 minutes."
--       - 3 lockouts in one UTC day (employee or team) -> stays locked until manager unlocks
--       - New RLS-protected table public.team_pin_attempts for manager visibility
--       - Manager RPCs: get_team_pin_security, unlock_employee_pin, unlock_team_pin
--       - Also enforces team lockout on join_team_with_code
--   1e) Adds rotate_invite_code(p_team_id) so managers can rotate invite codes
--       (in addition to existing rotate_kiosk_token).
--   1f) Enables RLS & manager-only SELECT policy on team_pin_attempts; revokes anon
--       table access across all team tables; restricts team_employees SELECT to managers.
--   1h) Removes hourly_rate from my_team_memberships() and removes clock_in from
--       kiosk_get_team() so kiosk and employee views never expose pay rates or
--       other employees' hours.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 0. Ensure pgcrypto extension exists in extensions schema
-- ----------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- ----------------------------------------------------------------------------
-- 1. Safety migration: hash any hypothetical plaintext/non-bcrypt PINs (1b)
-- ----------------------------------------------------------------------------
UPDATE public.team_employees
SET pin_hash = extensions.crypt(pin_hash, extensions.gen_salt('bf')),
    pin_set = true
WHERE pin_hash IS NOT NULL
  AND pin_hash <> ''
  AND pin_hash !~ '^\$2[abxy]\$';

-- ----------------------------------------------------------------------------
-- 2. Add lockout tracking columns to public.teams and public.team_employees (1c)
-- ----------------------------------------------------------------------------
ALTER TABLE public.teams
  ADD COLUMN IF NOT EXISTS pin_locked_until timestamptz,
  ADD COLUMN IF NOT EXISTS pin_lockout_required_unlock boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pin_lockout_count_day integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pin_lockout_day date,
  ADD COLUMN IF NOT EXISTS pin_window_reset_at timestamptz;

ALTER TABLE public.team_employees
  ADD COLUMN IF NOT EXISTS pin_lockout_required_unlock boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pin_lockout_count_day integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pin_lockout_day date,
  ADD COLUMN IF NOT EXISTS pin_window_reset_at timestamptz;

-- ----------------------------------------------------------------------------
-- 3. Create failed PIN attempts log table with RLS & indexes (1c, 1f)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.team_pin_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  employee_id uuid REFERENCES public.team_employees(id) ON DELETE SET NULL,
  employee_name text,
  source text NOT NULL DEFAULT 'kiosk' CHECK (source IN ('kiosk', 'invite')),
  reason text NOT NULL DEFAULT 'wrong_pin',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_team_pin_attempts_team_created
  ON public.team_pin_attempts (team_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_team_pin_attempts_emp_created
  ON public.team_pin_attempts (employee_id, created_at DESC)
  WHERE employee_id IS NOT NULL;

ALTER TABLE public.team_pin_attempts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.team_pin_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.team_pin_attempts TO authenticated;

DROP POLICY IF EXISTS team_pin_attempts_manager_select ON public.team_pin_attempts;
CREATE POLICY team_pin_attempts_manager_select
  ON public.team_pin_attempts
  FOR SELECT
  TO authenticated
  USING ((SELECT private.owns_team(team_id)));

-- ----------------------------------------------------------------------------
-- 4. Defense-in-depth table & RLS hardening (1f, 1h)
--    - Ensure anon has zero direct table privileges on any team/user table.
--    - Restrict team_employees SELECT to team managers only (employees use
--      my_team_memberships() which omits hourly_rate and PIN fields).
-- ----------------------------------------------------------------------------
REVOKE ALL ON public.teams FROM PUBLIC, anon;
REVOKE ALL ON public.team_employees FROM PUBLIC, anon;
REVOKE ALL ON public.team_shifts FROM PUBLIC, anon;
REVOKE ALL ON public.user_data FROM PUBLIC, anon;

ALTER TABLE public.teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_data ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS team_employees_select ON public.team_employees;
CREATE POLICY team_employees_select
  ON public.team_employees
  FOR SELECT
  TO authenticated
  USING ((SELECT private.owns_team(team_id)));

-- ----------------------------------------------------------------------------
-- 5. Update private.kiosk_get_team (1h: do not return clock_in / other hours)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.kiosk_get_team(p_kiosk_token text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_team public.teams%rowtype;
  v_emps jsonb;
BEGIN
  IF p_kiosk_token IS NULL OR p_kiosk_token !~ '^[0-9a-f]{32}$' THEN
    RAISE EXCEPTION 'KIOSK_NOT_FOUND: this kiosk link is not valid' USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO v_team FROM public.teams t WHERE t.kiosk_token = p_kiosk_token;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'KIOSK_NOT_FOUND: this kiosk link is not valid' USING ERRCODE = 'P0001';
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', e.id,
           'display_name', e.display_name,
           'status', CASE
             WHEN s.id IS NULL THEN 'out'
             WHEN s.break_started_at IS NOT NULL THEN 'break'
             ELSE 'in'
           END
         ) ORDER BY lower(e.display_name)), '[]'::jsonb)
    INTO v_emps
    FROM public.team_employees e
    LEFT JOIN public.team_shifts s ON s.employee_id = e.id AND s.clock_out IS NULL
    WHERE e.team_id = v_team.id AND e.active;

  RETURN jsonb_build_object(
    'team_name', v_team.name,
    'employees', v_emps,
    'server_time', now()
  );
END;
$function$;

-- ----------------------------------------------------------------------------
-- 6. Update private.my_team_memberships (1h: omit hourly_rate from employee view)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.my_team_memberships()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'employee_id', e.id,
    'team_id', e.team_id,
    'team_name', t.name,
    'display_name', e.display_name,
    'active', e.active,
    'overtime_threshold_hours', t.overtime_threshold_hours,
    'overtime_multiplier', t.overtime_multiplier
  ) ORDER BY e.created_at), '[]'::jsonb)
  FROM public.team_employees e
  JOIN public.teams t ON t.id = e.team_id
  WHERE e.user_id = (SELECT auth.uid())
    AND (SELECT auth.uid()) IS NOT NULL;
$function$;

-- ----------------------------------------------------------------------------
-- 7. Server-side PIN verification + sliding 15-min rate limits + 3/day lock (1a, 1c)
--    Returns jsonb: { ok: true } or { ok: false, error: '...', message: '...' }
--    (Returning jsonb rather than raising ensures failed attempt logs & locks commit.)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.verify_kiosk_pin(
  p_team_id uuid,
  p_employee_id uuid,
  p_pin text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_now timestamptz := now();
  v_today date := (v_now AT TIME ZONE 'utc')::date;
  v_team public.teams%rowtype;
  v_emp public.team_employees%rowtype;
  v_ok boolean;
  v_emp_since timestamptz;
  v_team_since timestamptz;
  v_emp_fails integer;
  v_team_fails integer;
  v_emp_day_locks integer;
  v_team_day_locks integer;
  v_emp_locked boolean := false;
  v_team_locked boolean := false;
  v_emp_need_mgr boolean := false;
  v_team_need_mgr boolean := false;
BEGIN
  -- Lock rows in consistent order (teams -> team_employees) to avoid deadlocks
  SELECT * INTO v_team FROM public.teams t WHERE t.id = p_team_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'KIOSK_NOT_FOUND', 'message', 'This kiosk link is not valid.');
  END IF;

  SELECT * INTO v_emp
  FROM public.team_employees e
  WHERE e.id = p_employee_id AND e.team_id = p_team_id AND e.active
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'PIN_INVALID', 'message', 'Wrong PIN. Try again.');
  END IF;

  -- Check existing manager-unlock-required locks first
  IF v_team.pin_lockout_required_unlock THEN
    INSERT INTO public.team_pin_attempts (team_id, employee_id, employee_name, source, reason, created_at)
    VALUES (v_team.id, v_emp.id, v_emp.display_name, 'kiosk', 'team_locked_manager', v_now);
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'PIN_LOCKED_MANAGER',
      'message', 'Too many wrong PINs. PIN entry is locked until your manager unlocks it.'
    );
  END IF;

  IF v_emp.pin_lockout_required_unlock THEN
    INSERT INTO public.team_pin_attempts (team_id, employee_id, employee_name, source, reason, created_at)
    VALUES (v_team.id, v_emp.id, v_emp.display_name, 'kiosk', 'employee_locked_manager', v_now);
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'PIN_LOCKED_MANAGER',
      'message', 'Too many wrong PINs. PIN entry is locked until your manager unlocks it.'
    );
  END IF;

  -- Check existing 15-minute timed locks
  IF v_team.pin_locked_until IS NOT NULL AND v_team.pin_locked_until > v_now THEN
    INSERT INTO public.team_pin_attempts (team_id, employee_id, employee_name, source, reason, created_at)
    VALUES (v_team.id, v_emp.id, v_emp.display_name, 'kiosk', 'team_locked_15m', v_now);
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'PIN_LOCKED',
      'message', 'Too many wrong PINs. Try again in 15 minutes.'
    );
  END IF;

  IF v_emp.pin_locked_until IS NOT NULL AND v_emp.pin_locked_until > v_now THEN
    INSERT INTO public.team_pin_attempts (team_id, employee_id, employee_name, source, reason, created_at)
    VALUES (v_team.id, v_emp.id, v_emp.display_name, 'kiosk', 'employee_locked_15m', v_now);
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'PIN_LOCKED',
      'message', 'Too many wrong PINs. Try again in 15 minutes.'
    );
  END IF;

  -- Verify bcrypt hash on server
  v_ok := v_emp.pin_hash IS NOT NULL
      AND p_pin IS NOT NULL
      AND p_pin ~ '^[0-9]{4,6}$'
      AND extensions.crypt(p_pin, v_emp.pin_hash) = v_emp.pin_hash;

  IF v_ok THEN
    IF v_emp.pin_failed_count <> 0 OR v_emp.pin_locked_until IS NOT NULL THEN
      UPDATE public.team_employees
      SET pin_failed_count = 0,
          pin_locked_until = NULL,
          pin_window_reset_at = v_now
      WHERE id = v_emp.id;
    END IF;
    RETURN jsonb_build_object('ok', true);
  END IF;

  -- Record failed PIN attempt
  INSERT INTO public.team_pin_attempts (team_id, employee_id, employee_name, source, reason, created_at)
  VALUES (v_team.id, v_emp.id, v_emp.display_name, 'kiosk', 'wrong_pin', v_now);

  -- Count employee wrong PINs within sliding 15-minute window (since last reset/lockout)
  v_emp_since := GREATEST(v_now - interval '15 minutes', COALESCE(v_emp.pin_window_reset_at, '-infinity'::timestamptz));
  SELECT count(*)::integer INTO v_emp_fails
  FROM public.team_pin_attempts a
  WHERE a.employee_id = v_emp.id
    AND a.reason = 'wrong_pin'
    AND a.created_at > v_emp_since;

  -- Count team-wide wrong PINs within sliding 15-minute window (since last reset/lockout)
  v_team_since := GREATEST(v_now - interval '15 minutes', COALESCE(v_team.pin_window_reset_at, '-infinity'::timestamptz));
  SELECT count(*)::integer INTO v_team_fails
  FROM public.team_pin_attempts a
  WHERE a.team_id = v_team.id
    AND a.reason = 'wrong_pin'
    AND a.created_at > v_team_since;

  -- Employee threshold: 5 wrong PINs in 15 minutes
  IF v_emp_fails >= 5 THEN
    v_emp_locked := true;
    v_emp_day_locks := CASE WHEN v_emp.pin_lockout_day = v_today THEN v_emp.pin_lockout_count_day + 1 ELSE 1 END;
    v_emp_need_mgr := (v_emp_day_locks >= 3);
    UPDATE public.team_employees
    SET pin_failed_count = v_emp_fails,
        pin_locked_until = v_now + interval '15 minutes',
        pin_lockout_day = v_today,
        pin_lockout_count_day = v_emp_day_locks,
        pin_lockout_required_unlock = v_emp_need_mgr,
        pin_window_reset_at = v_now
    WHERE id = v_emp.id;
  ELSE
    UPDATE public.team_employees
    SET pin_failed_count = v_emp_fails,
        pin_locked_until = NULL
    WHERE id = v_emp.id;
  END IF;

  -- Team threshold: 10 wrong PINs in 15 minutes
  IF v_team_fails >= 10 THEN
    v_team_locked := true;
    v_team_day_locks := CASE WHEN v_team.pin_lockout_day = v_today THEN v_team.pin_lockout_count_day + 1 ELSE 1 END;
    v_team_need_mgr := (v_team_day_locks >= 3);
    UPDATE public.teams
    SET pin_locked_until = v_now + interval '15 minutes',
        pin_lockout_day = v_today,
        pin_lockout_count_day = v_team_day_locks,
        pin_lockout_required_unlock = v_team_need_mgr,
        pin_window_reset_at = v_now
    WHERE id = v_team.id;
  END IF;

  IF v_team_need_mgr OR v_emp_need_mgr THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'PIN_LOCKED_MANAGER',
      'message', 'Too many wrong PINs. PIN entry is locked until your manager unlocks it.'
    );
  END IF;

  IF v_team_locked OR v_emp_locked THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'PIN_LOCKED',
      'message', 'Too many wrong PINs. Try again in 15 minutes.'
    );
  END IF;

  RETURN jsonb_build_object('ok', false, 'error', 'PIN_INVALID', 'message', 'Wrong PIN. Try again.');
END;
$function$;

-- Update private.kiosk_punch to use private.verify_kiosk_pin
CREATE OR REPLACE FUNCTION private.kiosk_punch(
  p_kiosk_token text,
  p_employee_id uuid,
  p_pin text,
  p_action text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_team_id uuid;
  v_check jsonb;
BEGIN
  IF p_kiosk_token IS NULL OR p_kiosk_token !~ '^[0-9a-f]{32}$' OR p_employee_id IS NULL THEN
    RAISE EXCEPTION 'KIOSK_NOT_FOUND: this kiosk link is not valid' USING ERRCODE = 'P0001';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('clock_in','start_break','end_break','clock_out') THEN
    RAISE EXCEPTION 'INVALID_ACTION: action must be clock_in, start_break, end_break or clock_out' USING ERRCODE = 'P0001';
  END IF;

  SELECT t.id INTO v_team_id FROM public.teams t WHERE t.kiosk_token = p_kiosk_token;
  IF v_team_id IS NULL THEN
    RAISE EXCEPTION 'KIOSK_NOT_FOUND: this kiosk link is not valid' USING ERRCODE = 'P0001';
  END IF;

  v_check := private.verify_kiosk_pin(v_team_id, p_employee_id, p_pin);
  IF COALESCE((v_check->>'ok')::boolean, false) IS NOT TRUE THEN
    RETURN v_check;
  END IF;

  RETURN private.apply_punch(p_employee_id, p_action, 'kiosk');
END;
$function$;

-- ----------------------------------------------------------------------------
-- 8. Harden private.join_team_with_code with team PIN rate limit & audit log
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.join_team_with_code(
  p_invite_code text,
  p_pin text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_now timestamptz := now();
  v_today date := (v_now AT TIME ZONE 'utc')::date;
  v_team public.teams%rowtype;
  v_emp public.team_employees%rowtype;
  v_code text := upper(btrim(COALESCE(p_invite_code, '')));
  v_match uuid;
  v_n integer := 0;
  v_team_since timestamptz;
  v_team_fails integer;
  v_team_day_locks integer;
  v_team_need_mgr boolean := false;
  r record;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_SIGNED_IN: sign in required' USING ERRCODE = '42501';
  END IF;
  IF v_code !~ '^[0-9A-F]{8}$' OR p_pin IS NULL OR p_pin !~ '^[0-9]{4,6}$' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'JOIN_INVALID', 'message', 'Check the invite code and PIN and try again.');
  END IF;

  SELECT * INTO v_team FROM public.teams t WHERE t.invite_code = v_code FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'JOIN_INVALID', 'message', 'Check the invite code and PIN and try again.');
  END IF;

  IF v_team.owner_id = v_uid THEN
    RAISE EXCEPTION 'JOIN_OWN_TEAM: you manage this team, so you do not need to join it' USING ERRCODE = 'P0001';
  END IF;

  IF v_team.pin_lockout_required_unlock THEN
    INSERT INTO public.team_pin_attempts (team_id, employee_id, employee_name, source, reason, created_at)
    VALUES (v_team.id, NULL, 'Invite code join', 'invite', 'team_locked_manager', v_now);
    RETURN jsonb_build_object('ok', false, 'error', 'PIN_LOCKED_MANAGER', 'message', 'Too many wrong PINs. PIN entry is locked until your manager unlocks it.');
  END IF;

  IF v_team.pin_locked_until IS NOT NULL AND v_team.pin_locked_until > v_now THEN
    INSERT INTO public.team_pin_attempts (team_id, employee_id, employee_name, source, reason, created_at)
    VALUES (v_team.id, NULL, 'Invite code join', 'invite', 'team_locked_15m', v_now);
    RETURN jsonb_build_object('ok', false, 'error', 'PIN_LOCKED', 'message', 'Too many wrong PINs. Try again in 15 minutes.');
  END IF;

  FOR r IN SELECT e.id FROM public.team_employees e WHERE e.team_id = v_team.id AND e.active AND e.pin_hash IS NOT NULL LOOP
    IF private.pin_matches(r.id, p_pin) THEN
      v_match := r.id;
      v_n := v_n + 1;
    END IF;
  END LOOP;

  IF v_n <> 1 THEN
    INSERT INTO public.team_pin_attempts (team_id, employee_id, employee_name, source, reason, created_at)
    VALUES (v_team.id, NULL, 'Invite code join', 'invite', 'wrong_pin', v_now);

    v_team_since := GREATEST(v_now - interval '15 minutes', COALESCE(v_team.pin_window_reset_at, '-infinity'::timestamptz));
    SELECT count(*)::integer INTO v_team_fails
    FROM public.team_pin_attempts a
    WHERE a.team_id = v_team.id AND a.reason = 'wrong_pin' AND a.created_at > v_team_since;

    IF v_team_fails >= 10 THEN
      v_team_day_locks := CASE WHEN v_team.pin_lockout_day = v_today THEN v_team.pin_lockout_count_day + 1 ELSE 1 END;
      v_team_need_mgr := (v_team_day_locks >= 3);
      UPDATE public.teams
      SET pin_locked_until = v_now + interval '15 minutes',
          pin_lockout_day = v_today,
          pin_lockout_count_day = v_team_day_locks,
          pin_lockout_required_unlock = v_team_need_mgr,
          pin_window_reset_at = v_now
      WHERE id = v_team.id;

      IF v_team_need_mgr THEN
        RETURN jsonb_build_object('ok', false, 'error', 'PIN_LOCKED_MANAGER', 'message', 'Too many wrong PINs. PIN entry is locked until your manager unlocks it.');
      END IF;
      RETURN jsonb_build_object('ok', false, 'error', 'PIN_LOCKED', 'message', 'Too many wrong PINs. Try again in 15 minutes.');
    END IF;

    RETURN jsonb_build_object('ok', false, 'error', 'JOIN_INVALID', 'message', 'Check the invite code and PIN and try again.');
  END IF;

  SELECT * INTO v_emp FROM public.team_employees e WHERE e.id = v_match FOR UPDATE;
  IF v_emp.user_id IS NOT NULL AND v_emp.user_id <> v_uid THEN
    RAISE EXCEPTION 'ALREADY_LINKED: this employee is already linked to another account. Ask your manager for help.' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM public.team_employees e WHERE e.team_id = v_team.id AND e.user_id = v_uid AND e.id <> v_emp.id) THEN
    RAISE EXCEPTION 'ALREADY_LINKED: your account is already linked to another employee on this team' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.team_employees SET user_id = v_uid WHERE id = v_emp.id;
  RETURN jsonb_build_object('ok', true, 'team_id', v_team.id, 'team_name', v_team.name, 'employee_id', v_emp.id, 'display_name', v_emp.display_name);
END;
$function$;

-- ----------------------------------------------------------------------------
-- 9. Update private.set_employee_pin to also clear manager-unlock lockout state
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.set_employee_pin(p_employee_id uuid, p_pin text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_team uuid;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'NOT_SIGNED_IN: sign in required' USING ERRCODE = '42501'; END IF;
  IF p_pin IS NULL OR p_pin !~ '^[0-9]{4,6}$' THEN
    RAISE EXCEPTION 'INVALID_PIN: PIN must be 4 to 6 digits' USING ERRCODE = 'P0001';
  END IF;
  SELECT e.team_id INTO v_team
  FROM public.team_employees e
  JOIN public.teams t ON t.id = e.team_id
  WHERE e.id = p_employee_id AND t.owner_id = v_uid;
  IF v_team IS NULL THEN
    RAISE EXCEPTION 'NOT_ALLOWED: only the team manager can set this PIN' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.team_employees o
    WHERE o.team_id = v_team AND o.id <> p_employee_id
      AND o.pin_hash IS NOT NULL
      AND o.pin_hash = extensions.crypt(p_pin, o.pin_hash)
  ) THEN
    RAISE EXCEPTION 'PIN_IN_USE: another employee on this team already uses that PIN. Choose a different PIN.' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.team_employees
  SET pin_hash = extensions.crypt(p_pin, extensions.gen_salt('bf')),
      pin_set = true,
      pin_failed_count = 0,
      pin_locked_until = NULL,
      pin_lockout_required_unlock = false,
      pin_lockout_count_day = 0,
      pin_window_reset_at = now()
  WHERE id = p_employee_id;

  RETURN jsonb_build_object('ok', true, 'employee_id', p_employee_id, 'pin_set', true);
END;
$function$;

-- ----------------------------------------------------------------------------
-- 10. Rotate invite code RPC (1e)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.rotate_invite_code(p_team_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_code text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_SIGNED_IN: sign in required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.teams
  SET invite_code = upper(substr(encode(extensions.gen_random_bytes(6), 'hex'), 1, 8))
  WHERE id = p_team_id AND owner_id = v_uid
  RETURNING invite_code INTO v_code;

  IF v_code IS NULL THEN
    RAISE EXCEPTION 'NOT_ALLOWED: only the team manager can rotate the invite code' USING ERRCODE = '42501';
  END IF;
  RETURN v_code;
END;
$function$;

CREATE OR REPLACE FUNCTION public.rotate_invite_code(p_team_id uuid)
RETURNS text
LANGUAGE sql
SET search_path TO ''
AS $function$
  SELECT private.rotate_invite_code(p_team_id);
$function$;

-- ----------------------------------------------------------------------------
-- 11. Manager PIN security & unlock RPCs (1c)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.get_team_pin_security(p_team_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_now timestamptz := now();
  v_today date := (v_now AT TIME ZONE 'utc')::date;
  v_team public.teams%rowtype;
  v_locked_emps jsonb;
  v_attempts jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_SIGNED_IN: sign in required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_team FROM public.teams t WHERE t.id = p_team_id AND t.owner_id = v_uid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_ALLOWED: only the team manager can view PIN security status' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'employee_id', e.id,
    'display_name', e.display_name,
    'locked_until', e.pin_locked_until,
    'requires_manager_unlock', e.pin_lockout_required_unlock,
    'lockouts_today', CASE WHEN e.pin_lockout_day = v_today THEN e.pin_lockout_count_day ELSE 0 END
  ) ORDER BY lower(e.display_name)), '[]'::jsonb)
  INTO v_locked_emps
  FROM public.team_employees e
  WHERE e.team_id = v_team.id
    AND (e.pin_lockout_required_unlock OR (e.pin_locked_until IS NOT NULL AND e.pin_locked_until > v_now));

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', a.id,
    'employee_id', a.employee_id,
    'employee_name', COALESCE(a.employee_name, 'Unknown'),
    'source', a.source,
    'reason', a.reason,
    'created_at', a.created_at
  ) ORDER BY a.created_at DESC), '[]'::jsonb)
  INTO v_attempts
  FROM (
    SELECT id, employee_id, employee_name, source, reason, created_at
    FROM public.team_pin_attempts
    WHERE team_id = v_team.id
    ORDER BY created_at DESC
    LIMIT 25
  ) a;

  RETURN jsonb_build_object(
    'team_locked', (v_team.pin_lockout_required_unlock OR (v_team.pin_locked_until IS NOT NULL AND v_team.pin_locked_until > v_now)),
    'team_locked_until', v_team.pin_locked_until,
    'team_requires_manager_unlock', v_team.pin_lockout_required_unlock,
    'team_lockouts_today', CASE WHEN v_team.pin_lockout_day = v_today THEN v_team.pin_lockout_count_day ELSE 0 END,
    'locked_employees', v_locked_emps,
    'recent_attempts', v_attempts
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_team_pin_security(p_team_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO ''
AS $function$
  SELECT private.get_team_pin_security(p_team_id);
$function$;

CREATE OR REPLACE FUNCTION private.unlock_employee_pin(p_employee_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_emp_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_SIGNED_IN: sign in required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.team_employees e
  SET pin_failed_count = 0,
      pin_locked_until = NULL,
      pin_lockout_required_unlock = false,
      pin_lockout_count_day = 0,
      pin_window_reset_at = now()
  FROM public.teams t
  WHERE e.id = p_employee_id
    AND e.team_id = t.id
    AND t.owner_id = v_uid
  RETURNING e.id INTO v_emp_id;

  IF v_emp_id IS NULL THEN
    RAISE EXCEPTION 'NOT_ALLOWED: only the team manager can unlock this employee' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('ok', true, 'employee_id', v_emp_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.unlock_employee_pin(p_employee_id uuid)
RETURNS jsonb
LANGUAGE sql
SET search_path TO ''
AS $function$
  SELECT private.unlock_employee_pin(p_employee_id);
$function$;

CREATE OR REPLACE FUNCTION private.unlock_team_pin(p_team_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_tid uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_SIGNED_IN: sign in required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.teams
  SET pin_locked_until = NULL,
      pin_lockout_required_unlock = false,
      pin_lockout_count_day = 0,
      pin_window_reset_at = now()
  WHERE id = p_team_id AND owner_id = v_uid
  RETURNING id INTO v_tid;

  IF v_tid IS NULL THEN
    RAISE EXCEPTION 'NOT_ALLOWED: only the team manager can unlock team PIN entry' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('ok', true, 'team_id', v_tid);
END;
$function$;

CREATE OR REPLACE FUNCTION public.unlock_team_pin(p_team_id uuid)
RETURNS jsonb
LANGUAGE sql
SET search_path TO ''
AS $function$
  SELECT private.unlock_team_pin(p_team_id);
$function$;

-- ----------------------------------------------------------------------------
-- 12. Tighten function EXECUTE grants (only kiosk RPCs callable by anon)
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.rotate_invite_code(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rotate_invite_code(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.get_team_pin_security(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_team_pin_security(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.unlock_employee_pin(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unlock_employee_pin(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.unlock_team_pin(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unlock_team_pin(uuid) TO authenticated;

REVOKE ALL ON FUNCTION private.verify_kiosk_pin(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.rotate_invite_code(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.get_team_pin_security(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.unlock_employee_pin(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.unlock_team_pin(uuid) FROM PUBLIC, anon, authenticated;

COMMIT;
