-- Reverts 0208_actor_passkeys.sql. Passkeys are lost; password accounts are unaffected and people
-- add a passkey again in settings.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

DROP TABLE IF EXISTS "actor_passkeys";
