-- TimePuncher v1.7.6: shift image fixes from the PR #5 review.
-- Idempotent, removes no data when applied, and safe to apply before the site is deployed.
--   1. An upload is checked again when the file arrives, not only when the place was reserved.
--   2. A failed upload can always be tidied up by the person who started it, even if the shift was just approved.
--   3. Places reserved for uploads that never arrived stop counting after an hour.
--   4. Expired images no longer count toward the limit of 5.
--   5. The Worker can clear removed files in large batches.

BEGIN;

-- 1. Upload check: still the same person, on a paid team, on a shift they may still change ------------------
CREATE OR REPLACE FUNCTION private.can_upload_shift_image(p_path text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (select 1 from public.team_shift_attachments a
    join public.team_shifts s on s.id = a.shift_id
    join public.teams t on t.id = s.team_id
    join public.team_employees e on e.id = s.employee_id
    where a.path = p_path and a.uploaded_by = (select auth.uid())
      and a.created_at > now() - interval '1 hour' and a.expires_at > now()
      and t.plan in ('pro', 'unlimited', 'ai')
      and case private.shift_role(a.shift_id)
            when 'manager' then true
            when 'employee' then e.active and not s.approved
            else false end);
$function$;

-- 2, 3 and 4. Reserving and removing a place ------------------------------------------------------------------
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
  -- Uploads are only accepted for an hour, so an older place without a file will never get one.
  delete from public.team_shift_attachments a
    where a.shift_id = p_shift_id and a.created_at <= now() - interval '1 hour'
      and not exists (select 1 from storage.objects o where o.bucket_id = 'shift-proof' and o.name = a.path);
  if (select count(*) from public.team_shift_attachments a where a.shift_id = p_shift_id and a.expires_at > now()) >= 5 then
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
    -- An approved shift keeps its images, but a place whose file never arrived is not an image yet.
    if (select s.approved from public.team_shifts s where s.id = v_img.shift_id)
       and exists (select 1 from storage.objects o where o.bucket_id = 'shift-proof' and o.name = v_img.path) then
      raise exception 'SHIFT_APPROVED: This shift was approved by your manager and can no longer be changed.' using errcode = '42501';
    end if;
  end if;
  delete from public.team_shift_attachments a where a.id = p_image_id;
  return jsonb_build_object('ok', true);
end; $function$;

-- 5. For the Worker's cron job only ----------------------------------------------------------------------------
-- Drops expired images and places whose upload never arrived. The delete trigger queues their files for erasure.
CREATE OR REPLACE FUNCTION public.clean_shift_image_rows()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
declare v_count integer;
begin
  delete from public.team_shift_attachments a
    where a.expires_at <= now()
       or (a.created_at <= now() - interval '1 hour'
           and not exists (select 1 from storage.objects o where o.bucket_id = 'shift-proof' and o.name = a.path));
  get diagnostics v_count = row_count;
  return v_count;
end; $function$;

-- Takes erased files off the queue. The paths go in the request body, so a batch is not limited by the URL length.
CREATE OR REPLACE FUNCTION public.finish_shift_image_deletions(p_paths text[])
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
declare v_count integer;
begin
  delete from public.team_shift_image_deletions d where d.path = any (p_paths);
  get diagnostics v_count = row_count;
  return v_count;
end; $function$;

REVOKE ALL ON FUNCTION private.can_upload_shift_image(text), private.add_shift_image(uuid), private.remove_shift_image(uuid),
  public.clean_shift_image_rows(), public.finish_shift_image_deletions(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.can_upload_shift_image(text), private.add_shift_image(uuid), private.remove_shift_image(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.clean_shift_image_rows(), public.finish_shift_image_deletions(text[]) TO service_role;

COMMIT;
