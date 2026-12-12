-- Company status "advertising_protected" (task "Add company status advertising protected").
-- A plain status with no automation behind it: it is an open status, not a closing one, and no
-- trigger, filter or flow reads it yet. The product default lives in extensions/crm/shared.ts;
-- this migration appends the value to every existing workspace whose company list is stored, so
-- PATCH /api/objects/:id and update_objects accept it (they check the workspace list).
--
-- Only touches workspaces that already store statuses.company as an array, and only where the
-- value is missing. A workspace with no stored company list falls back to the product default.
-- Idempotent: the WHERE clause needs the value to be absent, so a rerun changes nothing.
-- Not a hot table (see MIGRATIONS.md). Down: drizzle/down/0183_company_status_advertising_protected_down.sql.

UPDATE workspaces
SET settings = jsonb_set(
	settings,
	'{statuses,company}',
	(settings->'statuses'->'company') || '"advertising_protected"'::jsonb,
	true
)
WHERE jsonb_typeof(settings->'statuses') = 'object'
	AND jsonb_typeof(settings->'statuses'->'company') = 'array'
	AND NOT (settings->'statuses'->'company' @> '"advertising_protected"'::jsonb);
