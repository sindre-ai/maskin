-- Rollback for 0218_agent_caps.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the resolver reads the table. With no table the resolver uses the
-- default caps, which is what every agent has with no row, so dropping loosens nothing that ran
-- before except caps a person picked for one agent.
-- The file is recorded in "_migrations"; delete its row too if you want to re-apply it.
DROP TABLE IF EXISTS "agent_caps";
-- DELETE FROM "_migrations" WHERE name = '0218_agent_caps.sql';
