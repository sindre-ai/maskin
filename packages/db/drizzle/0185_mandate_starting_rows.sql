-- The starting rows of the send gate (bet "Mandates, autonomy and trace for every actor", task 1).
--
-- Every starting row is Ask, for the kinds a send or a calendar change can reach a person outside the
-- workspace through. They are seeded for ONE workspace only (the Maskin workspace, as the CTO decided
-- on 12 Dec 2026); every other workspace keeps no rows, which keeps today's level. Nothing here is
-- looser than today: a row only tightens. Sebastian confirms or edits the rows after deploy, and
-- until he does every one stays Ask.
--
-- Data only, no schema change. Safe to run twice (a row that is there is left alone), and a database
-- without that workspace (a test or a new install) gets nothing. A row a person already set for the
-- same scope is never replaced.
-- Down: drizzle/down/0185_mandate_starting_rows_down.sql.
INSERT INTO "mandates" ("workspace_id", "agent_id", "kind", "audience", "initiator", "tier", "source")
SELECT w."id", NULL, k."kind", NULL, NULL, 'ask', 'starting'
FROM "workspaces" w
CROSS JOIN (VALUES
	('email'),
	('agent_email'),
	('linkedin_message'),
	('linkedin_connection_request'),
	('linkedin_inmail'),
	('linkedin_post'),
	('linkedin_comment'),
	('linkedin_comment_reply'),
	('linkedin_post_edit'),
	('slack_message'),
	('tool:google-calendar')
) AS k("kind")
WHERE w."id" = 'e2877e32-2c11-489e-96c8-a76200908ed4'::uuid
AND NOT EXISTS (
	SELECT 1 FROM "mandates" m
	WHERE m."workspace_id" = w."id"
	AND m."agent_id" IS NULL
	AND m."kind" = k."kind"
	AND m."audience" IS NULL
	AND m."initiator" IS NULL
);
