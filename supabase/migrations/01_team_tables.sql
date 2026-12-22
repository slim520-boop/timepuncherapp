-- TimePuncher small-team time clock
create schema if not exists private;

-- ============ TABLES ============
create table public.teams (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  plan text not null default 'free' check (plan in ('free','pro')),
  max_employees integer not null default 5 check (max_employees > 0),
  overtime_threshold_hours numeric(5,2) not null default 40 check (overtime_threshold_hours > 0 and overtime_threshold_hours <= 168),
  overtime_multiplier numeric(4,2) not null default 1.5 check (overtime_multiplier >= 1 and overtime_multiplier <= 5),
  kiosk_token text not null unique default encode(extensions.gen_random_bytes(16), 'hex'),
  invite_code text not null unique default upper(substr(encode(extensions.gen_random_bytes(6), 'hex'), 1, 8)),
  created_at timestamptz not null default now()
);
create index teams_owner_id_idx on public.teams (owner_id);

create table public.team_employees (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  display_name text not null check (char_length(btrim(display_name)) between 1 and 80),
  hourly_rate numeric(10,2) not null default 0 check (hourly_rate >= 0),
  pin_hash text,
  pin_set boolean not null default false,
  pin_failed_count integer not null default 0,
  pin_locked_until timestamptz,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index team_employees_team_id_idx on public.team_employees (team_id);
create index team_employees_user_id_idx on public.team_employees (user_id);
create unique index team_employees_team_user_key on public.team_employees (team_id, user_id) where user_id is not null;

create table public.team_shifts (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams(id) on delete cascade,
  employee_id uuid not null references public.team_employees(id) on delete cascade,
  clock_in timestamptz not null default now(),
  clock_out timestamptz,
  break_started_at timestamptz,
  break_minutes integer not null default 0 check (break_minutes >= 0),
  approved boolean not null default false,
  note text check (note is null or char_length(note) <= 500),
  source text not null default 'web' check (source in ('web','kiosk','manager')),
  created_at timestamptz not null default now(),
  constraint team_shifts_clock_order check (clock_out is null or clock_out >= clock_in)
);
create index team_shifts_team_id_clock_in_idx on public.team_shifts (team_id, clock_in);
create index team_shifts_employee_id_idx on public.team_shifts (employee_id);
create unique index team_shifts_one_open_per_employee_idx on public.team_shifts (employee_id) where clock_out is null;

alter table public.teams enable row level security;
alter table public.team_employees enable row level security;
alter table public.team_shifts enable row level security;

-- ============ HELPERS (private) ============
create or replace function private.owns_team(p_team_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.teams t where t.id = p_team_id and t.owner_id = (select auth.uid()));
$$;

create or replace function private.my_employee_ids()
returns setof uuid language sql stable security definer set search_path = '' as $$
  select e.id from public.team_employees e where e.user_id = (select auth.uid());
$$;

-- ============ TRIGGERS ============
-- Free plan cap (server-side)
create or replace function private.team_employees_enforce_limit()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_plan text;
  v_max integer;
  v_count integer;
begin
  if new.active and (tg_op = 'INSERT' or old.active = false or old.team_id <> new.team_id) then
    select t.plan, t.max_employees into v_plan, v_max from public.teams t where t.id = new.team_id for update;
    if v_plan = 'free' then
      select count(*) into v_count from public.team_employees e
        where e.team_id = new.team_id and e.active and e.id <> new.id;
      if v_count >= v_max then
        raise exception 'FREE_PLAN_EMPLOYEE_LIMIT: Free teams are limited to 5 active employees. Upgrade to Pro for unlimited employees.'
          using errcode = 'P0001';
      end if;
    end if;
  end if;
  return new;
end; $$;

create trigger team_employees_enforce_limit
  before insert or update of active, team_id on public.team_employees
  for each row execute function private.team_employees_enforce_limit();

-- Employees may edit their own shifts but never approve them, move them, or change source.
create or replace function private.team_shifts_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_owner uuid;
  v_emp_team uuid;
begin
  select e.team_id into v_emp_team from public.team_employees e where e.id = new.employee_id;
  if v_emp_team is distinct from new.team_id then
    raise exception 'SHIFT_TEAM_MISMATCH: employee does not belong to this team' using errcode = 'P0001';
  end if;
  if v_uid is null then
    return new; -- trusted server-side context (kiosk RPC runs checks itself)
  end if;
  select t.owner_id into v_owner from public.teams t where t.id = new.team_id;
  if v_owner = v_uid then
    return new;
  end if;
  -- linked employee
  if tg_op = 'INSERT' then
    if new.approved then
      raise exception 'NOT_ALLOWED: employees cannot approve shifts' using errcode = '42501';
    end if;
    new.source := 'web';
  else
    if new.approved is distinct from old.approved then
      raise exception 'NOT_ALLOWED: employees cannot change shift approval' using errcode = '42501';
    end if;
    if old.approved then
      raise exception 'SHIFT_APPROVED: this shift was approved by your manager and can no longer be edited' using errcode = '42501';
    end if;
    if new.employee_id <> old.employee_id or new.team_id <> old.team_id or new.source <> old.source then
      raise exception 'NOT_ALLOWED: employees cannot reassign shifts' using errcode = '42501';
    end if;
  end if;
  return new;
end; $$;

create trigger team_shifts_guard
  before insert or update on public.team_shifts
  for each row execute function private.team_shifts_guard();

-- ============ RLS ============
create policy teams_owner_select on public.teams for select to authenticated
  using (owner_id = (select auth.uid()));
create policy teams_owner_insert on public.teams for insert to authenticated
  with check (owner_id = (select auth.uid()) and plan = 'free' and max_employees = 5);
create policy teams_owner_update on public.teams for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy teams_owner_delete on public.teams for delete to authenticated
  using (owner_id = (select auth.uid()));

create policy team_employees_manager_select on public.team_employees for select to authenticated
  using ((select private.owns_team(team_id)));
create policy team_employees_self_select on public.team_employees for select to authenticated
  using (user_id = (select auth.uid()));
create policy team_employees_manager_insert on public.team_employees for insert to authenticated
  with check ((select private.owns_team(team_id)));
create policy team_employees_manager_update on public.team_employees for update to authenticated
  using ((select private.owns_team(team_id)))
  with check ((select private.owns_team(team_id)));
create policy team_employees_manager_delete on public.team_employees for delete to authenticated
  using ((select private.owns_team(team_id)));

create policy team_shifts_manager_all on public.team_shifts for select to authenticated
  using ((select private.owns_team(team_id)));
create policy team_shifts_manager_insert on public.team_shifts for insert to authenticated
  with check ((select private.owns_team(team_id)));
create policy team_shifts_manager_update on public.team_shifts for update to authenticated
  using ((select private.owns_team(team_id)))
  with check ((select private.owns_team(team_id)));
create policy team_shifts_manager_delete on public.team_shifts for delete to authenticated
  using ((select private.owns_team(team_id)));
create policy team_shifts_self_select on public.team_shifts for select to authenticated
  using (employee_id in (select private.my_employee_ids()));
create policy team_shifts_self_insert on public.team_shifts for insert to authenticated
  with check (employee_id in (select private.my_employee_ids()));
create policy team_shifts_self_update on public.team_shifts for update to authenticated
  using (employee_id in (select private.my_employee_ids()))
  with check (employee_id in (select private.my_employee_ids()));

-- ============ GRANTS (column-level: pin_hash and lockout columns never readable) ============
revoke all on public.teams, public.team_employees, public.team_shifts from anon, authenticated;

grant select, delete on public.teams to authenticated;
grant insert (owner_id, name, overtime_threshold_hours, overtime_multiplier) on public.teams to authenticated;
grant update (name, overtime_threshold_hours, overtime_multiplier) on public.teams to authenticated;

grant select (id, team_id, user_id, display_name, hourly_rate, pin_set, active, created_at) on public.team_employees to authenticated;
grant insert (team_id, display_name, hourly_rate, active) on public.team_employees to authenticated;
grant update (display_name, hourly_rate, active) on public.team_employees to authenticated;
grant delete on public.team_employees to authenticated;

grant select, insert, update, delete on public.team_shifts to authenticated;
