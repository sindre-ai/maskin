-- A person's saved interface language: 'da', 'en' or NULL for Device (follow the browser or
-- phone language). Read by web, iPhone and agents.
--
-- Nullable with no default, so this is a metadata-only ALTER (expand step): every reader and
-- writer of the previous code is unaffected, and NULL keeps meaning "no choice made". The
-- allowed values are checked at the API boundary, so a new language needs no migration.
-- actors is not on the hot-table list in MIGRATIONS.md.
ALTER TABLE "actors" ADD COLUMN IF NOT EXISTS "language" text;
