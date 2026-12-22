-- TimePuncher v1.5.0: screenshots and photos on shifts (Team Pro and Team Unlimited).
-- Idempotent and non-destructive. Safe to apply before the site is deployed.
--
-- How access works:
--   * Files live in the private bucket 'shift-proof' at <team_id>/<shift_id>/<image_id>.jpg.
--   * A file can only be uploaded or read while a matching row exists in team_shift_attachments.
--   * Rows are only created and removed through the RPCs below, which check the plan, the person and the shift.
--   * Removing a row (by hand, on expiry, or when a shift, team or account is deleted) hides the file at once
--     and queues it in team_shift_image_deletions. The Worker's cron job erases queued files through the
--     Storage API, because deleting storage.objects with SQL would leave the file behind.

BEGIN;

-- 1. Tables ----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.team_shift_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  shift_id uuid NOT NULL REFERENCES public.team_shifts(id) ON DELETE CASCADE,
  uploaded_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  path text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '90 days'
);
CREATE INDEX IF NOT EXISTS team_shift_attachments_shift_idx ON public.team_shift_attachments (shift_id);
CREATE INDEX IF NOT EXISTS team_shift_attachments_team_idx ON public.team_shift_attachments (team_id);
CREATE INDEX IF NOT EXISTS team_shift_attachments_uploader_idx ON public.team_shift_attachments (uploaded_by);
CREATE INDEX IF NOT EXISTS team_shift_attachments_expires_idx ON public.team_shift_attachments (expires_at);

CREATE TABLE IF NOT EXISTS public.team_shift_image_deletions (
  path text PRIMARY KEY,
  queued_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.team_shift_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_shift_image_deletions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.team_shift_attachments, public.team_shift_image_deletions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.team_shift_attachments TO authenticated;
GRANT SELECT, DELETE ON public.team_shift_attachments, public.team_shift_image_deletions TO service_role;

-- 2. Who is the signed-in person to this shift? ------------------------------
CREATE OR REPLACE FUNCTION private.shift_role(p_shift_id uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select case when t.owner_id = (select auth.uid()) then 'manager'
              when e.user_id = (select auth.uid()) then 'employee' end
  from public.team_shifts s
  join public.teams t on t.id = s.team_id
  join public.team_employees e on e.id = s.employee_id
  where s.id = p_shift_id and (select auth.uid()) is not null;
$function$;

DROP POLICY IF EXISTS team_shift_attachments_select ON public.team_shift_attachments;
CREATE POLICY team_shift_attachments_select ON public.team_shift_attachments
  FOR SELECT TO authenticated USING (private.shift_role(shift_id) IS NOT NULL);

-- 3. Add and remove ----------------------------------------------------------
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
  if v_plan not in ('pro', 'unlimited') then
    raise exception 'PAID_PLAN_REQUIRED: Screenshots on shifts are part of Team Pro and Team Unlimited.' using errcode = 'P0001';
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

CREATE OR REPLACE FUNCTION private.remove_shift_image(p_image_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := (select auth.uid());
  v_img public.team_shift_attachments%rowtype;
  v_role text;
begin
  if v_uid is null then raise exception 'NOT_SIGNED_IN: sign in required' using errcode = '42501'; end if;
  select * into v_img from public.team_shift_attachments a where a.id = p_image_id;
  v_role := private.shift_role(v_img.shift_id);
  if v_role is null then raise exception 'NOT_ALLOWED: this image was not found' using errcode = '42501'; end if;
  if v_role = 'employee' then
    if v_img.uploaded_by is distinct from v_uid then raise exception 'NOT_ALLOWED: you can only remove images you added' using errcode = '42501'; end if;
    if (select s.approved from public.team_shifts s where s.id = v_img.shift_id) then
      raise exception 'SHIFT_APPROVED: This shift was approved by your manager and can no longer be changed.' using errcode = '42501';
    end if;
  end if;
  delete from public.team_shift_attachments a where a.id = p_image_id;
  return jsonb_build_object('ok', true);
end; $function$;

CREATE OR REPLACE FUNCTION public.add_shift_image(p_shift_id uuid) RETURNS jsonb
 LANGUAGE sql SECURITY INVOKER SET search_path TO '' AS $function$ select private.add_shift_image(p_shift_id); $function$;
CREATE OR REPLACE FUNCTION public.remove_shift_image(p_image_id uuid) RETURNS jsonb
 LANGUAGE sql SECURITY INVOKER SET search_path TO '' AS $function$ select private.remove_shift_image(p_image_id); $function$;

-- 4. Queue every removed file for erasure --------------------------------------
CREATE OR REPLACE FUNCTION private.queue_shift_image_deletion()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  insert into public.team_shift_image_deletions (path) values (old.path) on conflict (path) do nothing;
  return old;
end; $function$;
DROP TRIGGER IF EXISTS team_shift_attachments_queue_deletion ON public.team_shift_attachments;
CREATE TRIGGER team_shift_attachments_queue_deletion
  AFTER DELETE ON public.team_shift_attachments
  FOR EACH ROW EXECUTE FUNCTION private.queue_shift_image_deletion();

-- 5. Private bucket and file access ---------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('shift-proof', 'shift-proof', false, 3145728, ARRAY['image/jpeg'])
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

CREATE OR REPLACE FUNCTION private.can_read_shift_image(p_path text)
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $function$
  select exists (select 1 from public.team_shift_attachments a
    where a.path = p_path and a.expires_at > now() and private.shift_role(a.shift_id) is not null);
$function$;
CREATE OR REPLACE FUNCTION private.can_upload_shift_image(p_path text)
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $function$
  select exists (select 1 from public.team_shift_attachments a
    where a.path = p_path and a.uploaded_by = (select auth.uid()) and a.created_at > now() - interval '1 hour');
$function$;

-- No update or delete policy: files cannot be replaced, and only the Worker can erase them.
DROP POLICY IF EXISTS shift_proof_read ON storage.objects;
CREATE POLICY shift_proof_read ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'shift-proof' AND private.can_read_shift_image(name));
DROP POLICY IF EXISTS shift_proof_upload ON storage.objects;
CREATE POLICY shift_proof_upload ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'shift-proof' AND private.can_upload_shift_image(name));

-- 6. Tell employees whether their team has images -----------------------------------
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
    'images_enabled', t.plan IN ('pro', 'unlimited'),
    'overtime_threshold_hours', t.overtime_threshold_hours,
    'overtime_multiplier', t.overtime_multiplier
  ) ORDER BY e.created_at), '[]'::jsonb)
  FROM public.team_employees e
  JOIN public.teams t ON t.id = e.team_id
  WHERE e.user_id = (SELECT auth.uid())
    AND (SELECT auth.uid()) IS NOT NULL;
$function$;

-- 7. Privileges --------------------------------------------------------------------
REVOKE ALL ON FUNCTION private.shift_role(uuid), private.add_shift_image(uuid), private.remove_shift_image(uuid),
  private.can_read_shift_image(text), private.can_upload_shift_image(text), private.queue_shift_image_deletion(),
  public.add_shift_image(uuid), public.remove_shift_image(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.shift_role(uuid), private.add_shift_image(uuid), private.remove_shift_image(uuid),
  private.can_read_shift_image(text), private.can_upload_shift_image(text),
  public.add_shift_image(uuid), public.remove_shift_image(uuid) TO authenticated;

COMMIT;
