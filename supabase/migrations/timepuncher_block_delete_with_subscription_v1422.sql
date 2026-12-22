-- TimePuncher v1.4.22: never delete a team that still has a live Stripe subscription.
-- Deleting an account cascades to public.teams, which removes the only link to the subscription and
-- leaves the customer being charged with no way to manage it. The Worker (/api/account/delete) cancels
-- the subscription and marks the team 'canceled' first; this trigger is the safety net for every other
-- path (older cached pages, direct API calls, deleting a user in the Supabase dashboard).
-- Idempotent and non-destructive. Safe to apply before the site is deployed.

BEGIN;

CREATE OR REPLACE FUNCTION private.teams_block_delete_with_subscription()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
begin
  if old.stripe_subscription_id is not null
     and coalesce(old.subscription_status, '') not in ('canceled', 'incomplete_expired') then
    raise exception 'ACTIVE_SUBSCRIPTION: This team still has a paid plan. Reload the page and try again, or cancel the plan from Manage billing first.'
      using errcode = 'P0001';
  end if;
  return old;
end; $function$;

REVOKE ALL ON FUNCTION private.teams_block_delete_with_subscription() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS teams_block_delete_with_subscription ON public.teams;
CREATE TRIGGER teams_block_delete_with_subscription
  BEFORE DELETE ON public.teams
  FOR EACH ROW EXECUTE FUNCTION private.teams_block_delete_with_subscription();

COMMIT;
