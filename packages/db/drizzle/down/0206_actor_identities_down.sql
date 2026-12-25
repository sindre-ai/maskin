-- Reverts 0206_actor_identities.sql. Sign-in identities are lost; password accounts are unaffected
-- and people link a provider again at their next sign-in with it.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

DROP INDEX IF EXISTS "actors_email_lower_idx";
DROP TABLE IF EXISTS "actor_identities";
