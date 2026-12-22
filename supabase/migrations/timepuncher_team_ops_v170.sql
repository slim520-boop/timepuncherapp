-- TimePuncher v1.7.0: work schedules, shift swaps, GPS at clock-in and pay runs.
-- Additive and safe to apply before the site is deployed.
--
--   * team_schedule: planned shifts. The manager edits them. employee_id null means an open shift.
--   * team_shift_requests: cover, swap and open-shift requests. Only the functions below write it, and a manager must
--     approve before a shift changes hands.
--   * team_punch_locations: one point per clock-in or clock-out, only when the manager turned GPS on (paid plans).
--     Kept 90 days. A punch never fails because a location is missing.
--   * team_pay_runs / team_pay_items: a saved snapshot of a pay period. Records only: no money moves and no tax is worked out.

BEGIN;

-- 1. Schedules -----------------------------------------------------------------------
CREATE TABLE public.team_schedule (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  employee_id uuid REFERENCES public.team_employees(id) ON DELETE CASCADE,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  break_minutes integer NOT NULL DEFAULT 0 CHECK (break_minutes BETWEEN 0 AND 480),
  note text CHECK (note IS NULL OR char_length(note) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT team_schedule_length CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '24 hours')
);
CREATE INDEX team_schedule_team_starts_idx ON public.team_schedule (team_id, starts_at);
CREATE INDEX team_schedule_employee_starts_idx ON public.team_schedule (employee_id, starts_at);

CREATE TABLE public.team_shift_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  schedule_id uuid NOT NULL CONSTRAINT team_shift_requests_schedule_fk REFERENCES public.team_schedule(id) ON DELETE CASCADE,
  swap_schedule_id uuid CONSTRAINT team_shift_requests_swap_fk REFERENCES public.team_schedule(id) ON DELETE CASCADE,
  from_employee_id uuid REFERENCES public.team_employees(id) ON DELETE CASCADE,
  to_employee_id uuid REFERENCES public.team_employees(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'approved', 'declined', 'canceled')),
  note text CHECK (note IS NULL OR char_length(note) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);
CREATE UNIQUE INDEX team_shift_requests_one_pending_idx ON public.team_shift_requests (schedule_id) WHERE status IN ('open', 'claimed');
CREATE UNIQUE INDEX team_shift_requests_one_swap_idx ON public.team_shift_requests (swap_schedule_id) WHERE status = 'claimed';
CREATE INDEX team_shift_requests_team_idx ON public.team_shift_requests (team_id, status);
CREATE INDEX team_shift_requests_from_idx ON public.team_shift_requests (from_employee_id);
CREATE INDEX team_shift_requests_to_idx ON public.team_shift_requests (to_employee_id);

CREATE FUNCTION private.team_schedule_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
begin
  if tg_op = 'UPDATE' and new.team_id <> old.team_id then
    raise exception 'NOT_ALLOWED: a planned shift cannot move to another team' using errcode = '42501';
  end if;
  if new.employee_id is not null and (tg_op = 'INSERT' or new.employee_id is distinct from old.employee_id)
     and not exists (select 1 from public.team_employees e where e.id = new.employee_id and e.team_id = new.team_id and e.active) then
    raise exception 'SHIFT_TEAM_MISMATCH: choose an active employee of this team' using errcode = 'P0001';
  end if;
  -- A changed shift is not the one people asked about, so waiting requests end.
  if tg_op = 'UPDATE' and (new.employee_id is distinct from old.employee_id or new.starts_at <> old.starts_at or new.ends_at <> old.ends_at) then
    update public.team_shift_requests r set status = 'canceled', decided_at = now()
      where r.status in ('open', 'claimed') and (r.schedule_id = new.id or r.swap_schedule_id = new.id);
  end if;
  return new;
end; $$;
CREATE TRIGGER team_schedule_guard BEFORE INSERT OR UPDATE ON public.team_schedule FOR EACH ROW EXECUTE FUNCTION private.team_schedule_guard();

ALTER TABLE public.team_schedule ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_shift_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.team_schedule, public.team_shift_requests FROM anon, authenticated;
GRANT SELECT, DELETE ON public.team_schedule TO authenticated;
GRANT INSERT (team_id, employee_id, starts_at, ends_at, break_minutes, note) ON public.team_schedule TO authenticated;
GRANT UPDATE (employee_id, starts_at, ends_at, break_minutes, note) ON public.team_schedule TO authenticated;
GRANT SELECT ON public.team_shift_requests TO authenticated;
GRANT ALL ON public.team_schedule, public.team_shift_requests TO service_role;
CREATE POLICY team_schedule_manager_select ON public.team_schedule FOR SELECT TO authenticated USING ((select private.owns_team(team_id)));
CREATE POLICY team_schedule_manager_insert ON public.team_schedule FOR INSERT TO authenticated WITH CHECK ((select private.owns_team(team_id)));
CREATE POLICY team_schedule_manager_update ON public.team_schedule FOR UPDATE TO authenticated USING ((select private.owns_team(team_id))) WITH CHECK ((select private.owns_team(team_id)));
CREATE POLICY team_schedule_manager_delete ON public.team_schedule FOR DELETE TO authenticated USING ((select private.owns_team(team_id)));
CREATE POLICY team_shift_requests_manager_select ON public.team_shift_requests FOR SELECT TO authenticated USING ((select private.owns_team(team_id)));

-- 2. Employee side of schedules and swaps ----------------------------------------------
-- Returns the team of the signed-in person's own active employee record, or stops.
CREATE FUNCTION private.my_team_as(p_employee_id uuid) RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $$
declare v_team uuid;
begin
  select e.team_id into v_team from public.team_employees e where e.id = p_employee_id and e.user_id = (select auth.uid()) and e.active;
  if v_team is null then raise exception 'NOT_ALLOWED: you can only use your own schedule' using errcode = '42501'; end if;
  return v_team;
end; $$;

CREATE FUNCTION private.schedule_clash(p_employee_id uuid, p_start timestamptz, p_end timestamptz, p_skip uuid[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  select exists (select 1 from public.team_schedule s where s.employee_id = p_employee_id and s.starts_at < p_end and s.ends_at > p_start and s.id <> all (array_remove(p_skip, null)));
$$;

CREATE FUNCTION private.my_schedule(p_employee_id uuid) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $$
declare v_team uuid := private.my_team_as(p_employee_id);
begin
  return jsonb_build_object(
    'shifts', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'starts_at', s.starts_at, 'ends_at', s.ends_at, 'break_minutes', s.break_minutes, 'note', s.note,
        'request', case when r.id is null then null else jsonb_build_object('id', r.id, 'status', r.status, 'to_name', te.display_name, 'swap_starts_at', w.starts_at, 'swap_ends_at', w.ends_at) end) order by s.starts_at), '[]'::jsonb)
      from public.team_schedule s
      left join public.team_shift_requests r on r.schedule_id = s.id and r.status in ('open', 'claimed')
      left join public.team_employees te on te.id = r.to_employee_id
      left join public.team_schedule w on w.id = r.swap_schedule_id
      where s.employee_id = p_employee_id and s.ends_at > now() and s.starts_at < now() + interval '35 days'),
    'available', (select coalesce(jsonb_agg(jsonb_build_object('schedule_id', s.id, 'starts_at', s.starts_at, 'ends_at', s.ends_at, 'break_minutes', s.break_minutes, 'note', coalesce(r.note, s.note), 'from_name', fe.display_name) order by s.starts_at), '[]'::jsonb)
      from public.team_schedule s
      left join public.team_shift_requests r on r.schedule_id = s.id and r.status in ('open', 'claimed')
      left join public.team_employees fe on fe.id = r.from_employee_id
      where s.team_id = v_team and s.starts_at > now() and s.starts_at < now() + interval '35 days'
        and ((s.employee_id is null and r.id is null) or (r.status = 'open' and s.employee_id <> p_employee_id))),
    'asked', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'starts_at', s.starts_at, 'ends_at', s.ends_at, 'from_name', fe.display_name, 'swap_starts_at', w.starts_at, 'swap_ends_at', w.ends_at) order by s.starts_at), '[]'::jsonb)
      from public.team_shift_requests r join public.team_schedule s on s.id = r.schedule_id
      left join public.team_employees fe on fe.id = r.from_employee_id
      left join public.team_schedule w on w.id = r.swap_schedule_id
      where r.to_employee_id = p_employee_id and r.status = 'claimed'),
    'decided', (select coalesce(jsonb_agg(jsonb_build_object('status', r.status, 'starts_at', s.starts_at, 'mine', r.from_employee_id is not distinct from p_employee_id, 'to_name', te.display_name, 'decided_at', r.decided_at) order by r.decided_at desc), '[]'::jsonb)
      from public.team_shift_requests r join public.team_schedule s on s.id = r.schedule_id left join public.team_employees te on te.id = r.to_employee_id
      where (r.from_employee_id = p_employee_id or r.to_employee_id = p_employee_id) and r.status in ('approved', 'declined') and r.decided_at > now() - interval '7 days' and s.ends_at > now()));
end; $$;

CREATE FUNCTION private.offer_shift(p_employee_id uuid, p_schedule_id uuid, p_note text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
declare v_team uuid := private.my_team_as(p_employee_id); v_s public.team_schedule%rowtype; v_id uuid;
begin
  select * into v_s from public.team_schedule s where s.id = p_schedule_id and s.team_id = v_team for update;
  if not found or v_s.employee_id is distinct from p_employee_id then raise exception 'NOT_ALLOWED: this is no longer your shift' using errcode = '42501'; end if;
  if v_s.starts_at <= now() then raise exception 'SHIFT_STARTED: this shift has already started' using errcode = 'P0001'; end if;
  if exists (select 1 from public.team_shift_requests r where r.status in ('open', 'claimed') and (r.schedule_id = v_s.id or r.swap_schedule_id = v_s.id)) then
    raise exception 'ALREADY_OFFERED: this shift is already part of a request' using errcode = 'P0001';
  end if;
  insert into public.team_shift_requests (team_id, schedule_id, from_employee_id, note)
    values (v_team, v_s.id, p_employee_id, nullif(left(btrim(coalesce(p_note, '')), 200), '')) returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id);
end; $$;

CREATE FUNCTION private.take_shift(p_employee_id uuid, p_schedule_id uuid, p_swap_schedule_id uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
declare v_team uuid := private.my_team_as(p_employee_id); v_s public.team_schedule%rowtype; v_w public.team_schedule%rowtype; v_r public.team_shift_requests%rowtype;
begin
  -- Lock both shifts in a fixed order so two people cannot take the same one.
  perform 1 from public.team_schedule s where s.id in (p_schedule_id, p_swap_schedule_id) and s.team_id = v_team order by s.id for update;
  select * into v_s from public.team_schedule s where s.id = p_schedule_id and s.team_id = v_team;
  if not found then raise exception 'SHIFT_GONE: this shift is no longer available' using errcode = 'P0001'; end if;
  if v_s.starts_at <= now() then raise exception 'SHIFT_STARTED: this shift has already started' using errcode = 'P0001'; end if;
  select * into v_r from public.team_shift_requests r where r.schedule_id = v_s.id and r.status in ('open', 'claimed') for update;
  if v_s.employee_id is null then
    if found then raise exception 'SHIFT_GONE: someone else already asked for this shift' using errcode = 'P0001'; end if;
    if p_swap_schedule_id is not null then raise exception 'NOT_ALLOWED: an open shift cannot be swapped' using errcode = 'P0001'; end if;
  elsif v_s.employee_id = p_employee_id then raise exception 'NOT_ALLOWED: this is already your shift' using errcode = 'P0001';
  elsif not found or v_r.status <> 'open' then raise exception 'SHIFT_GONE: this shift is no longer available' using errcode = 'P0001';
  end if;
  if p_swap_schedule_id is not null then
    select * into v_w from public.team_schedule s where s.id = p_swap_schedule_id and s.team_id = v_team;
    if not found or v_w.employee_id is distinct from p_employee_id or v_w.starts_at <= now() then raise exception 'NOT_ALLOWED: choose one of your own upcoming shifts' using errcode = 'P0001'; end if;
    if exists (select 1 from public.team_shift_requests r where r.status in ('open', 'claimed') and (r.schedule_id = v_w.id or r.swap_schedule_id = v_w.id)) then
      raise exception 'ALREADY_OFFERED: that shift is already part of a request' using errcode = 'P0001';
    end if;
    if private.schedule_clash(v_s.employee_id, v_w.starts_at, v_w.ends_at, array[v_s.id]) then
      raise exception 'SHIFT_OVERLAP: your teammate already works at that time' using errcode = 'P0001';
    end if;
  end if;
  if private.schedule_clash(p_employee_id, v_s.starts_at, v_s.ends_at, array[v_s.id, p_swap_schedule_id]) then
    raise exception 'SHIFT_OVERLAP: you already have a shift at that time' using errcode = 'P0001';
  end if;
  if v_s.employee_id is null then
    insert into public.team_shift_requests (team_id, schedule_id, to_employee_id, status) values (v_team, v_s.id, p_employee_id, 'claimed');
  else
    update public.team_shift_requests set to_employee_id = p_employee_id, swap_schedule_id = p_swap_schedule_id, status = 'claimed' where id = v_r.id;
  end if;
  return jsonb_build_object('ok', true);
end; $$;

CREATE FUNCTION private.cancel_shift_request(p_employee_id uuid, p_request_id uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
declare v_team uuid := private.my_team_as(p_employee_id); v_r public.team_shift_requests%rowtype;
begin
  select * into v_r from public.team_shift_requests r where r.id = p_request_id and r.team_id = v_team for update;
  if not found or v_r.status not in ('open', 'claimed') then raise exception 'REQUEST_CLOSED: this request is already closed' using errcode = 'P0001'; end if;
  if v_r.from_employee_id = p_employee_id or (v_r.from_employee_id is null and v_r.to_employee_id = p_employee_id) then
    update public.team_shift_requests set status = 'canceled', decided_at = now() where id = v_r.id;
  elsif v_r.to_employee_id = p_employee_id then
    update public.team_shift_requests set status = 'open', to_employee_id = null, swap_schedule_id = null where id = v_r.id;
  else raise exception 'NOT_ALLOWED: this is not your request' using errcode = '42501';
  end if;
  return jsonb_build_object('ok', true);
end; $$;

CREATE FUNCTION private.decide_shift_request(p_request_id uuid, p_approve boolean) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
declare v_r public.team_shift_requests%rowtype; v_s public.team_schedule%rowtype; v_w public.team_schedule%rowtype;
begin
  select * into v_r from public.team_shift_requests r where r.id = p_request_id;
  if not found or not private.owns_team(v_r.team_id) then raise exception 'NOT_ALLOWED: only the manager can do this' using errcode = '42501'; end if;
  perform 1 from public.team_schedule s where s.id in (v_r.schedule_id, v_r.swap_schedule_id) order by s.id for update;
  select * into v_r from public.team_shift_requests r where r.id = p_request_id for update;
  if v_r.status not in ('open', 'claimed') then raise exception 'REQUEST_CLOSED: this request is already closed' using errcode = 'P0001'; end if;
  if p_approve is not true then
    update public.team_shift_requests set status = 'declined', decided_at = now() where id = v_r.id;
    return jsonb_build_object('ok', true);
  end if;
  if v_r.status <> 'claimed' then raise exception 'NOT_CLAIMED: nobody has asked to take this shift yet' using errcode = 'P0001'; end if;
  select * into v_s from public.team_schedule s where s.id = v_r.schedule_id;
  if private.schedule_clash(v_r.to_employee_id, v_s.starts_at, v_s.ends_at, array[v_s.id, v_r.swap_schedule_id]) then
    raise exception 'SHIFT_OVERLAP: that person now has another shift at the same time' using errcode = 'P0001';
  end if;
  if v_r.swap_schedule_id is not null then
    select * into v_w from public.team_schedule s where s.id = v_r.swap_schedule_id;
    if private.schedule_clash(v_r.from_employee_id, v_w.starts_at, v_w.ends_at, array[v_s.id, v_w.id]) then
      raise exception 'SHIFT_OVERLAP: the swap would give someone two shifts at the same time' using errcode = 'P0001';
    end if;
  end if;
  update public.team_shift_requests set status = 'approved', decided_at = now() where id = v_r.id;
  update public.team_schedule set employee_id = v_r.to_employee_id where id = v_s.id;
  if v_r.swap_schedule_id is not null then update public.team_schedule set employee_id = v_r.from_employee_id where id = v_r.swap_schedule_id; end if;
  return jsonb_build_object('ok', true);
end; $$;

-- 3. GPS at clock-in and clock-out -----------------------------------------------------
ALTER TABLE public.teams
  ADD COLUMN gps_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN work_lat double precision CHECK (work_lat BETWEEN -90 AND 90),
  ADD COLUMN work_lng double precision CHECK (work_lng BETWEEN -180 AND 180),
  ADD COLUMN work_radius_m integer NOT NULL DEFAULT 150 CHECK (work_radius_m BETWEEN 50 AND 5000);
GRANT UPDATE (gps_enabled, work_lat, work_lng, work_radius_m) ON public.teams TO authenticated;

CREATE TABLE public.team_punch_locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  shift_id uuid NOT NULL REFERENCES public.team_shifts(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.team_employees(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('clock_in', 'clock_out')),
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  accuracy_m integer CHECK (accuracy_m >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '90 days'
);
CREATE INDEX team_punch_locations_team_idx ON public.team_punch_locations (team_id, created_at);
CREATE INDEX team_punch_locations_shift_idx ON public.team_punch_locations (shift_id);
CREATE INDEX team_punch_locations_employee_idx ON public.team_punch_locations (employee_id);
CREATE INDEX team_punch_locations_expires_idx ON public.team_punch_locations (expires_at);
ALTER TABLE public.team_punch_locations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.team_punch_locations FROM anon, authenticated;
GRANT SELECT ON public.team_punch_locations TO authenticated;
GRANT ALL ON public.team_punch_locations TO service_role;
CREATE POLICY team_punch_locations_manager_select ON public.team_punch_locations FOR SELECT TO authenticated USING ((select private.owns_team(team_id)));
CREATE POLICY team_punch_locations_self_select ON public.team_punch_locations FOR SELECT TO authenticated USING (employee_id IN (select private.my_employee_ids()));

CREATE FUNCTION private.employee_punch_located(p_employee_id uuid, p_action text, p_lat double precision, p_lng double precision, p_accuracy double precision) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
declare v jsonb := private.employee_punch(p_employee_id, p_action); v_team uuid; v_on boolean; v_saved boolean := false;
begin
  if p_action in ('clock_in', 'clock_out') and p_lat between -90 and 90 and p_lng between -180 and 180 then
    select t.id, t.gps_enabled and t.plan in ('pro', 'unlimited', 'ai') into v_team, v_on
      from public.team_employees e join public.teams t on t.id = e.team_id where e.id = p_employee_id;
    if v_on then
      insert into public.team_punch_locations (team_id, shift_id, employee_id, action, lat, lng, accuracy_m)
        values (v_team, (v->'shift'->>'id')::uuid, p_employee_id, p_action, p_lat, p_lng, case when p_accuracy between 0 and 1000000 then round(p_accuracy)::integer end);
      v_saved := true;
    end if;
  end if;
  return v || jsonb_build_object('located', v_saved);
end; $$;

CREATE OR REPLACE FUNCTION private.my_team_memberships() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'employee_id', e.id,
    'team_id', e.team_id,
    'team_name', t.name,
    'display_name', e.display_name,
    'active', e.active,
    'images_enabled', t.plan IN ('pro', 'unlimited', 'ai'),
    'gps_enabled', t.gps_enabled AND t.plan IN ('pro', 'unlimited', 'ai'),
    'overtime_threshold_hours', t.overtime_threshold_hours,
    'overtime_multiplier', t.overtime_multiplier
  ) ORDER BY e.created_at), '[]'::jsonb)
  FROM public.team_employees e
  JOIN public.teams t ON t.id = e.team_id
  WHERE e.user_id = (SELECT auth.uid())
    AND (SELECT auth.uid()) IS NOT NULL;
$$;

-- 4. Pay runs ----------------------------------------------------------------------------
CREATE TABLE public.team_pay_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  period_start date NOT NULL,
  period_end date NOT NULL,
  pay_date date NOT NULL,
  total_gross numeric(12,2) NOT NULL DEFAULT 0,
  total_net numeric(12,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT team_pay_runs_period CHECK (period_end >= period_start AND period_end - period_start <= 62)
);
CREATE INDEX team_pay_runs_team_idx ON public.team_pay_runs (team_id, period_end DESC);

CREATE TABLE public.team_pay_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pay_run_id uuid NOT NULL REFERENCES public.team_pay_runs(id) ON DELETE CASCADE,
  team_id uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  employee_id uuid REFERENCES public.team_employees(id) ON DELETE SET NULL,
  employee_name text NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  pay_date date NOT NULL,
  regular_hours numeric(10,4) NOT NULL CHECK (regular_hours >= 0),
  overtime_hours numeric(10,4) NOT NULL CHECK (overtime_hours >= 0),
  rate numeric(10,2) NOT NULL CHECK (rate >= 0),
  overtime_multiplier numeric(4,2) NOT NULL,
  hours_pay numeric(12,2) NOT NULL,
  extra numeric(12,2) NOT NULL DEFAULT 0 CHECK (extra >= 0),
  taxes numeric(12,2) NOT NULL DEFAULT 0 CHECK (taxes >= 0),
  deductions numeric(12,2) NOT NULL DEFAULT 0 CHECK (deductions >= 0),
  gross numeric(12,2) NOT NULL,
  net numeric(12,2) NOT NULL CHECK (net >= 0),
  note text CHECK (note IS NULL OR char_length(note) <= 200),
  paid_method text CHECK (paid_method IN ('cash', 'check', 'direct_deposit', 'other')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX team_pay_items_run_idx ON public.team_pay_items (pay_run_id);
CREATE INDEX team_pay_items_team_idx ON public.team_pay_items (team_id);
CREATE INDEX team_pay_items_employee_idx ON public.team_pay_items (employee_id, period_end DESC);
ALTER TABLE public.team_pay_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_pay_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.team_pay_runs, public.team_pay_items FROM anon, authenticated;
GRANT SELECT, DELETE ON public.team_pay_runs TO authenticated;
GRANT SELECT ON public.team_pay_items TO authenticated;
GRANT UPDATE (paid_method) ON public.team_pay_items TO authenticated;
GRANT ALL ON public.team_pay_runs, public.team_pay_items TO service_role;
CREATE POLICY team_pay_runs_manager_select ON public.team_pay_runs FOR SELECT TO authenticated USING ((select private.owns_team(team_id)));
CREATE POLICY team_pay_runs_manager_delete ON public.team_pay_runs FOR DELETE TO authenticated USING ((select private.owns_team(team_id)));
CREATE POLICY team_pay_items_manager_select ON public.team_pay_items FOR SELECT TO authenticated USING ((select private.owns_team(team_id)));
CREATE POLICY team_pay_items_manager_update ON public.team_pay_items FOR UPDATE TO authenticated USING ((select private.owns_team(team_id))) WITH CHECK ((select private.owns_team(team_id)));
CREATE POLICY team_pay_items_self_select ON public.team_pay_items FOR SELECT TO authenticated USING (employee_id IN (select private.my_employee_ids()));

CREATE FUNCTION private.save_pay_run(p_team_id uuid, p_start date, p_end date, p_pay_date date, p_items jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
declare v_plan text; v_mult numeric; v_run uuid; i jsonb; v_name text; v_reg numeric; v_ot numeric; v_rate numeric; v_x numeric; v_t numeric; v_d numeric; v_pay numeric; v_net numeric;
begin
  if not private.owns_team(p_team_id) then raise exception 'NOT_ALLOWED: only the manager can run payroll' using errcode = '42501'; end if;
  select t.plan, t.overtime_multiplier into v_plan, v_mult from public.teams t where t.id = p_team_id for update;
  if v_plan not in ('pro', 'unlimited', 'ai') then raise exception 'PAID_PLAN_REQUIRED: Pay runs are part of the paid team plans.' using errcode = 'P0001'; end if;
  if p_start is null or p_end is null or p_pay_date is null or p_end < p_start or p_end - p_start > 62 then raise exception 'BAD_PERIOD: choose a pay period of up to 63 days' using errcode = 'P0001'; end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 1000 then raise exception 'NO_ITEMS: there is nobody to pay in this period' using errcode = 'P0001'; end if;
  if exists (select 1 from public.team_pay_runs r where r.team_id = p_team_id and r.period_start <= p_end and r.period_end >= p_start) then
    raise exception 'PAY_RUN_OVERLAP: You already saved a pay run that covers some of these days. Delete it first or pick other dates.' using errcode = 'P0001';
  end if;
  insert into public.team_pay_runs (team_id, period_start, period_end, pay_date) values (p_team_id, p_start, p_end, p_pay_date) returning id into v_run;
  for i in select * from jsonb_array_elements(p_items) loop
    select e.display_name into v_name from public.team_employees e where e.id = (i->>'employee_id')::uuid and e.team_id = p_team_id;
    if v_name is null then raise exception 'SHIFT_TEAM_MISMATCH: that employee is not on this team' using errcode = 'P0001'; end if;
    v_reg := round(coalesce((i->>'regular_hours')::numeric, 0), 4); v_ot := round(coalesce((i->>'overtime_hours')::numeric, 0), 4); v_rate := round(coalesce((i->>'rate')::numeric, 0), 2);
    v_x := round(coalesce((i->>'extra')::numeric, 0), 2); v_t := round(coalesce((i->>'taxes')::numeric, 0), 2); v_d := round(coalesce((i->>'deductions')::numeric, 0), 2);
    if least(v_reg, v_ot, v_rate, v_x, v_t, v_d) < 0 or greatest(v_reg, v_ot) > 1600 or greatest(v_rate, v_x, v_t, v_d) > 1000000 then raise exception 'BAD_AMOUNT: check the numbers for %', v_name using errcode = 'P0001'; end if;
    v_pay := round(v_reg * v_rate + v_ot * v_rate * v_mult, 2); v_net := v_pay + v_x - v_t - v_d;
    if v_net < 0 then raise exception 'BAD_AMOUNT: Taxes and deductions are more than the pay for %.', v_name using errcode = 'P0001'; end if;
    insert into public.team_pay_items (pay_run_id, team_id, employee_id, employee_name, period_start, period_end, pay_date, regular_hours, overtime_hours, rate, overtime_multiplier, hours_pay, extra, taxes, deductions, gross, net, note)
      values (v_run, p_team_id, (i->>'employee_id')::uuid, v_name, p_start, p_end, p_pay_date, v_reg, v_ot, v_rate, v_mult, v_pay, v_x, v_t, v_d, v_pay + v_x, v_net, nullif(left(btrim(coalesce(i->>'note', '')), 200), ''));
  end loop;
  update public.team_pay_runs r set total_gross = x.g, total_net = x.n from (select sum(gross) g, sum(net) n from public.team_pay_items where pay_run_id = v_run) x where r.id = v_run;
  return jsonb_build_object('ok', true, 'id', v_run);
end; $$;

-- 5. Public entry points (thin wrappers, signed-in people only) -----------------------------
CREATE FUNCTION public.my_schedule(p_employee_id uuid) RETURNS jsonb LANGUAGE sql STABLE SET search_path TO '' AS $$ select private.my_schedule(p_employee_id); $$;
CREATE FUNCTION public.offer_shift(p_employee_id uuid, p_schedule_id uuid, p_note text DEFAULT NULL) RETURNS jsonb LANGUAGE sql SET search_path TO '' AS $$ select private.offer_shift(p_employee_id, p_schedule_id, p_note); $$;
CREATE FUNCTION public.take_shift(p_employee_id uuid, p_schedule_id uuid, p_swap_schedule_id uuid DEFAULT NULL) RETURNS jsonb LANGUAGE sql SET search_path TO '' AS $$ select private.take_shift(p_employee_id, p_schedule_id, p_swap_schedule_id); $$;
CREATE FUNCTION public.cancel_shift_request(p_employee_id uuid, p_request_id uuid) RETURNS jsonb LANGUAGE sql SET search_path TO '' AS $$ select private.cancel_shift_request(p_employee_id, p_request_id); $$;
CREATE FUNCTION public.decide_shift_request(p_request_id uuid, p_approve boolean) RETURNS jsonb LANGUAGE sql SET search_path TO '' AS $$ select private.decide_shift_request(p_request_id, p_approve); $$;
CREATE FUNCTION public.employee_punch_located(p_employee_id uuid, p_action text, p_lat double precision DEFAULT NULL, p_lng double precision DEFAULT NULL, p_accuracy double precision DEFAULT NULL) RETURNS jsonb LANGUAGE sql SET search_path TO '' AS $$ select private.employee_punch_located(p_employee_id, p_action, p_lat, p_lng, p_accuracy); $$;
CREATE FUNCTION public.save_pay_run(p_team_id uuid, p_start date, p_end date, p_pay_date date, p_items jsonb) RETURNS jsonb LANGUAGE sql SET search_path TO '' AS $$ select private.save_pay_run(p_team_id, p_start, p_end, p_pay_date, p_items); $$;

DO $$ declare f regprocedure; begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private') and p.proname in ('my_schedule', 'offer_shift', 'take_shift', 'cancel_shift_request', 'decide_shift_request', 'employee_punch_located', 'save_pay_run', 'my_team_as', 'schedule_clash', 'team_schedule_guard') loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
    if (select proname from pg_proc where oid = f) not in ('my_team_as', 'schedule_clash', 'team_schedule_guard') then execute format('grant execute on function %s to authenticated', f); end if;
  end loop;
end $$;

COMMIT;
