-- Rollback for 0206. Drops every saved language choice; people fall back to Device.
ALTER TABLE "actors" DROP COLUMN IF EXISTS "language";
