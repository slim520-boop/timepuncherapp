-- Fix for timepuncher_security_v1417: the public.* manager RPCs are SECURITY INVOKER wrappers,
-- so the signed-in manager (authenticated) must be allowed to execute the private implementations,
-- exactly like the existing private.rotate_kiosk_token / private.set_employee_pin.
-- Each private function still checks auth.uid() and team ownership itself.
GRANT EXECUTE ON FUNCTION private.get_team_pin_security(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION private.unlock_employee_pin(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION private.unlock_team_pin(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION private.rotate_invite_code(uuid) TO authenticated;
