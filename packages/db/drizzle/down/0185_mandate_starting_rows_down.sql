-- Rollback for 0185_mandate_starting_rows.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Removes only the rows this migration seeded and a person has not touched since (source is still
-- 'starting'). Rows a person set or edited, and rows the system lowered, stay. The send gate then
-- answers from the send setting and the group level alone for those kinds, which is what it did
-- before the rows.
-- The file is recorded in "_migrations"; delete its row too if you want to re-apply it.
DELETE FROM "mandates"
WHERE "workspace_id" = 'e2877e32-2c11-489e-96c8-a76200908ed4'::uuid
AND "source" = 'starting'
AND "agent_id" IS NULL
AND "audience" IS NULL
AND "initiator" IS NULL;
-- DELETE FROM "_migrations" WHERE name = '0185_mandate_starting_rows.sql';
