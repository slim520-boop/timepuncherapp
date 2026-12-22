
-- Apply a punch action to an employee. Caller must already be authorized.
create or replace function private.apply_punch(p_employee_id uuid, p_action text, p_source text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_emp public.team_employees%rowtype;
  v_shift public.team_shifts%rowtype;
  v_now timestamptz := now();
  v_status text;
  v_add integer;
begin
  if p_action is null or p_action not in ('clock_in','start_break','end_break','clock_out') then
    raise exception 'INVALID_ACTION: action must be clock_in, start_break, end_break or clock_out' using errcode = 'P0001';
  end if;
  select * into v_emp from public.team_employees e where e.id = p_employee_id for update;
  if not found or not v_emp.active then
    raise exception 'EMPLOYEE_INACTIVE: this employee is not active' using errcode = 'P0001';
  end if;
  select * into v_shift from public.team_shifts s where s.employee_id = p_employee_id and s.clock_out is null for update;

  if p_action = 'clock_in' then
    if found then
      raise exception 'ALREADY_CLOCKED_IN: already clocked in' using errcode = 'P0001';
    end if;
    insert into public.team_shifts (team_id, employee_id, clock_in, source)
      values (v_emp.team_id, p_employee_id, v_now, p_source) returning * into v_shift;
    v_status := 'in';
  elsif not found then
    raise exception 'NOT_CLOCKED_IN: not clocked in' using errcode = 'P0001';
  elsif p_action = 'start_break' then
    if v_shift.break_started_at is not null then
      raise exception 'ALREADY_ON_BREAK: already on break' using errcode = 'P0001';
    end if;
    update public.team_shifts set break_started_at = v_now where id = v_shift.id returning * into v_shift;
    v_status := 'break';
  elsif p_action = 'end_break' then
    if v_shift.break_started_at is null then
      raise exception 'NOT_ON_BREAK: not on break' using errcode = 'P0001';
    end if;
    v_add := greatest(0, round(extract(epoch from (v_now - v_shift.break_started_at)) / 60))::integer;
    update public.team_shifts set break_minutes = break_minutes + v_add, break_started_at = null where id = v_shift.id returning * into v_shift;
    v_status := 'in';
  else -- clock_out
    v_add := 0;
    if v_shift.break_started_at is not null then
      v_add := greatest(0, round(extract(epoch from (v_now - v_shift.break_started_at)) / 60))::integer;
    end if;
    update public.team_shifts set clock_out = v_now, break_minutes = break_minutes + v_add, break_started_at = null where id = v_shift.id returning * into v_shift;
    v_status := 'out';
  end if;

  return jsonb_build_object(
    'ok', true,
    'action', p_action,
    'status', v_status,
    'employee_id', v_emp.id,
    'display_name', v_emp.display_name,
    'at', v_now,
    'shift', jsonb_build_object('id', v_shift.id, 'clock_in', v_shift.clock_in, 'clock_out', v_shift.clock_out,
                                'break_started_at', v_shift.break_started_at, 'break_minutes', v_shift.break_minutes)
  );
end; $$;

-- Verify a PIN for an employee row, with lockout after repeated failures. Returns true/false.
create or replace function private.check_pin(p_employee_id uuid, p_pin text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_hash text;
  v_locked timestamptz;
  v_failed integer;
  v_ok boolean;
begin
  select e.pin_hash, e.pin_locked_until, e.pin_failed_count into v_hash, v_locked, v_failed
    from public.team_employees e where e.id = p_employee_id for update;
  if v_locked is not null and v_locked > now() then
    raise exception 'PIN_LOCKED: too many wrong PIN attempts. Try again in 15 minutes or ask your manager to reset your PIN.' using errcode = 'P0001';
  end if;
  v_ok := v_hash is not null and p_pin is not null and p_pin ~ '^[0-9]{4,6}$'
          and extensions.crypt(p_pin, v_hash) = v_hash;
  if v_ok then
    if v_failed <> 0 or v_locked is not null then
      update public.team_employees set pin_failed_count = 0, pin_locked_until = null where id = p_employee_id;
    end if;
  else
    update public.team_employees
      set pin_failed_count = case when v_locked is not null then 1 else v_failed + 1 end,
          pin_locked_until = case when (case when v_locked is not null then 1 else v_failed + 1 end) >= 5 then now() + interval '15 minutes' else null end
      where id = p_employee_id;
  end if;
  return v_ok;
end; $$;

-- ===== Manager: set/reset an employee PIN =====
create or replace function private.set_employee_pin(p_employee_id uuid, p_pin text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_team uuid;
begin
  if v_uid is null then raise exception 'NOT_SIGNED_IN: sign in required' using errcode = '42501'; end if;
  if p_pin is null or p_pin !~ '^[0-9]{4,6}$' then
    raise exception 'INVALID_PIN: PIN must be 4 to 6 digits' using errcode = 'P0001';
  end if;
  select e.team_id into v_team from public.team_employees e
    join public.teams t on t.id = e.team_id
    where e.id = p_employee_id and t.owner_id = v_uid;
  if v_team is null then
    raise exception 'NOT_ALLOWED: only the team manager can set this PIN' using errcode = '42501';
  end if;
  -- PINs identify the employee when they join with the invite code, so they must be unique within a team.
  if exists (select 1 from public.team_employees o where o.team_id = v_team and o.id <> p_employee_id
             and o.pin_hash is not null and o.pin_hash = extensions.crypt(p_pin, o.pin_hash)) then
    raise exception 'PIN_IN_USE: another employee on this team already uses that PIN. Choose a different PIN.' using errcode = 'P0001';
  end if;
  update public.team_employees
    set pin_hash = extensions.crypt(p_pin, extensions.gen_salt('bf')), pin_set = true, pin_failed_count = 0, pin_locked_until = null
    where id = p_employee_id;
  return jsonb_build_object('ok', true, 'employee_id', p_employee_id, 'pin_set', true);
end; $$;

create or replace function public.set_employee_pin(p_employee_id uuid, p_pin text)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.set_employee_pin(p_employee_id, p_pin);
$$;

-- ===== Manager: rotate kiosk token =====
create or replace function private.rotate_kiosk_token(p_team_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_token text;
begin
  if v_uid is null then raise exception 'NOT_SIGNED_IN: sign in required' using errcode = '42501'; end if;
  update public.teams set kiosk_token = encode(extensions.gen_random_bytes(16), 'hex')
    where id = p_team_id and owner_id = v_uid
    returning kiosk_token into v_token;
  if v_token is null then
    raise exception 'NOT_ALLOWED: only the team manager can rotate the kiosk link' using errcode = '42501';
  end if;
  return v_token;
end; $$;

create or replace function public.rotate_kiosk_token(p_team_id uuid)
returns text language sql security invoker set search_path = '' as $$
  select private.rotate_kiosk_token(p_team_id);
$$;

-- ===== Kiosk: team roster with live status =====
create or replace function private.kiosk_get_team(p_kiosk_token text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_team public.teams%rowtype;
  v_emps jsonb;
begin
  if p_kiosk_token is null or p_kiosk_token !~ '^[0-9a-f]{32}$' then
    raise exception 'KIOSK_NOT_FOUND: this kiosk link is not valid' using errcode = 'P0001';
  end if;
  select * into v_team from public.teams t where t.kiosk_token = p_kiosk_token;
  if not found then
    raise exception 'KIOSK_NOT_FOUND: this kiosk link is not valid' using errcode = 'P0001';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', e.id,
           'display_name', e.display_name,
           'status', case when s.id is null then 'out' when s.break_started_at is not null then 'break' else 'in' end,
           'clock_in', s.clock_in
         ) order by lower(e.display_name)), '[]'::jsonb)
    into v_emps
    from public.team_employees e
    left join public.team_shifts s on s.employee_id = e.id and s.clock_out is null
    where e.team_id = v_team.id and e.active;
  return jsonb_build_object('team_name', v_team.name, 'employees', v_emps, 'server_time', now());
end; $$;

create or replace function public.kiosk_get_team(p_kiosk_token text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select private.kiosk_get_team(p_kiosk_token);
$$;

-- ===== Kiosk: punch with PIN =====
create or replace function private.kiosk_punch(p_kiosk_token text, p_employee_id uuid, p_pin text, p_action text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_team_id uuid;
begin
  if p_kiosk_token is null or p_kiosk_token !~ '^[0-9a-f]{32}$' or p_employee_id is null then
    raise exception 'KIOSK_NOT_FOUND: this kiosk link is not valid' using errcode = 'P0001';
  end if;
  if p_action is null or p_action not in ('clock_in','start_break','end_break','clock_out') then
    raise exception 'INVALID_ACTION: action must be clock_in, start_break, end_break or clock_out' using errcode = 'P0001';
  end if;
  select t.id into v_team_id from public.teams t where t.kiosk_token = p_kiosk_token;
  if v_team_id is null then
    raise exception 'KIOSK_NOT_FOUND: this kiosk link is not valid' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.team_employees e where e.id = p_employee_id and e.team_id = v_team_id and e.active) then
    raise exception 'PIN_INVALID: wrong PIN' using errcode = 'P0001';
  end if;
  if not private.check_pin(p_employee_id, p_pin) then
    return jsonb_build_object('ok', false, 'error', 'PIN_INVALID', 'message', 'Wrong PIN. Try again.');
  end if;
  return private.apply_punch(p_employee_id, p_action, 'kiosk');
end; $$;

create or replace function public.kiosk_punch(p_kiosk_token text, p_employee_id uuid, p_pin text, p_action text)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.kiosk_punch(p_kiosk_token, p_employee_id, p_pin, p_action);
$$;

-- ===== Employee: link own login with invite code + PIN =====
create or replace function private.join_team_with_code(p_invite_code text, p_pin text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_team public.teams%rowtype;
  v_emp public.team_employees%rowtype;
  v_code text := upper(btrim(coalesce(p_invite_code, '')));
  v_match uuid;
  v_n integer := 0;
  r record;
begin
  if v_uid is null then raise exception 'NOT_SIGNED_IN: sign in required' using errcode = '42501'; end if;
  if v_code !~ '^[0-9A-F]{8}$' or p_pin is null or p_pin !~ '^[0-9]{4,6}$' then
    raise exception 'JOIN_INVALID: check the invite code and PIN and try again' using errcode = 'P0001';
  end if;
  select * into v_team from public.teams t where t.invite_code = v_code;
  if not found then
    raise exception 'JOIN_INVALID: check the invite code and PIN and try again' using errcode = 'P0001';
  end if;
  if v_team.owner_id = v_uid then
    raise exception 'JOIN_OWN_TEAM: you manage this team, so you do not need to join it' using errcode = 'P0001';
  end if;
  for r in select e.id, e.pin_locked_until from public.team_employees e where e.team_id = v_team.id and e.active and e.pin_hash is not null loop
    if r.pin_locked_until is not null and r.pin_locked_until > now() then continue; end if;
    if private.check_pin(r.id, p_pin) then
      v_match := r.id; v_n := v_n + 1;
    end if;
  end loop;
  if v_n <> 1 then
    raise exception 'JOIN_INVALID: check the invite code and PIN and try again' using errcode = 'P0001';
  end if;
  select * into v_emp from public.team_employees e where e.id = v_match for update;
  if v_emp.user_id is not null and v_emp.user_id <> v_uid then
    raise exception 'ALREADY_LINKED: this employee is already linked to another account. Ask your manager for help.' using errcode = 'P0001';
  end if;
  update public.team_employees set user_id = v_uid where id = v_emp.id;
  return jsonb_build_object('ok', true, 'team_id', v_team.id, 'team_name', v_team.name, 'employee_id', v_emp.id, 'display_name', v_emp.display_name);
end; $$;

create or replace function public.join_team_with_code(p_invite_code text, p_pin text)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.join_team_with_code(p_invite_code, p_pin);
$$;

-- ===== Employee: list linked memberships (team name + own row, no tokens) =====
create or replace function private.my_team_memberships()
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'employee_id', e.id, 'team_id', e.team_id, 'team_name', t.name, 'display_name', e.display_name,
    'hourly_rate', e.hourly_rate, 'active', e.active,
    'overtime_threshold_hours', t.overtime_threshold_hours, 'overtime_multiplier', t.overtime_multiplier
  ) order by e.created_at), '[]'::jsonb)
  from public.team_employees e join public.teams t on t.id = e.team_id
  where e.user_id = (select auth.uid()) and (select auth.uid()) is not null;
$$;

create or replace function public.my_team_memberships()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select private.my_team_memberships();
$$;

-- ===== Employee: punch own shift from phone =====
create or replace function private.employee_punch(p_employee_id uuid, p_action text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then raise exception 'NOT_SIGNED_IN: sign in required' using errcode = '42501'; end if;
  if not exists (select 1 from public.team_employees e where e.id = p_employee_id and e.user_id = v_uid and e.active) then
    raise exception 'NOT_ALLOWED: you can only punch your own shifts' using errcode = '42501';
  end if;
  return private.apply_punch(p_employee_id, p_action, 'web');
end; $$;

create or replace function public.employee_punch(p_employee_id uuid, p_action text)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.employee_punch(p_employee_id, p_action);
$$;

-- ===== Privileges =====
revoke all on function private.owns_team(uuid), private.my_employee_ids(), private.apply_punch(uuid, text, text),
  private.check_pin(uuid, text), private.team_employees_enforce_limit(), private.team_shifts_guard() from public, anon, authenticated;
grant execute on function private.owns_team(uuid), private.my_employee_ids() to authenticated;

revoke all on function private.set_employee_pin(uuid, text), private.rotate_kiosk_token(uuid), private.join_team_with_code(text, text),
  private.my_team_memberships(), private.employee_punch(uuid, text) from public, anon, authenticated;
grant execute on function private.set_employee_pin(uuid, text), private.rotate_kiosk_token(uuid), private.join_team_with_code(text, text),
  private.my_team_memberships(), private.employee_punch(uuid, text) to authenticated;
revoke all on function private.kiosk_get_team(text), private.kiosk_punch(text, uuid, text, text) from public, anon, authenticated;
grant execute on function private.kiosk_get_team(text), private.kiosk_punch(text, uuid, text, text) to anon, authenticated;
grant usage on schema private to anon;

revoke all on function public.set_employee_pin(uuid, text), public.rotate_kiosk_token(uuid), public.join_team_with_code(text, text),
  public.my_team_memberships(), public.employee_punch(uuid, text), public.kiosk_get_team(text), public.kiosk_punch(text, uuid, text, text) from public, anon, authenticated;
grant execute on function public.set_employee_pin(uuid, text), public.rotate_kiosk_token(uuid), public.join_team_with_code(text, text),
  public.my_team_memberships(), public.employee_punch(uuid, text) to authenticated;
grant execute on function public.kiosk_get_team(text), public.kiosk_punch(text, uuid, text, text) to anon, authenticated;
