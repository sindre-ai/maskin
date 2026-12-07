-- Rollback for 0183_company_status_advertising_protected.sql. Takes the value out of every
-- workspace's company status list. A company that already carries the status keeps it stored, so
-- move those companies to another status first, and roll back the code first.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

UPDATE workspaces
SET settings = jsonb_set(
	settings,
	'{statuses,company}',
	(settings->'statuses'->'company') - 'advertising_protected',
	true
)
WHERE jsonb_typeof(settings->'statuses'->'company') = 'array'
	AND settings->'statuses'->'company' @> '"advertising_protected"'::jsonb;
