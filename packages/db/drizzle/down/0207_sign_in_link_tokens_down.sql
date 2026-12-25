-- Reverts 0207_sign_in_link_tokens.sql. Unspent sign-in links are dropped (they are 15 minute
-- links); password reset tokens are untouched.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

DROP INDEX IF EXISTS "password_reset_tokens_link_email_idx";
ALTER TABLE "password_reset_tokens" DROP CONSTRAINT IF EXISTS "password_reset_tokens_target";
ALTER TABLE "password_reset_tokens" DROP CONSTRAINT IF EXISTS "password_reset_tokens_purpose_enum";
DELETE FROM "password_reset_tokens" WHERE "purpose" = 'link';
ALTER TABLE "password_reset_tokens" ALTER COLUMN "actor_id" SET NOT NULL;
ALTER TABLE "password_reset_tokens" DROP COLUMN IF EXISTS "email";
ALTER TABLE "password_reset_tokens" DROP COLUMN IF EXISTS "purpose";
