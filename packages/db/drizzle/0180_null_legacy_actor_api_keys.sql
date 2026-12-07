-- Contract step, part one: empty the legacy plaintext actors.api_key column.
--
-- Since 0112 every sign-in check reads api_keys (SHA-256 hash), and nothing writes actors.api_key.
-- 0112 backfilled a hash for every ank_ value, so no key stops working when the old values go.
-- A 1 Dec 2026 read-only check of production found 666 of 942 actors rows still holding a value.
--
-- Only values are removed. The column stays so this change can be reverted by redeploying the
-- previous release; a later migration drops it. A removed value cannot be restored from the hash,
-- which is the point. The down migration is therefore not provided, as for 0179.
--
-- actors is not on the hot-tables list (packages/db/MIGRATIONS.md) and holds a few thousand rows,
-- so one statement is enough. The unique index allows any number of NULLs.
--
-- Emits one NOTICE with counts only, never a key or part of one. "without a hash" counts rows whose
-- value has no matching api_keys row, so the deploy log shows whether any value was unbacked.
--
-- Verify after deploy (expect 0):
--   SELECT count(*) FROM actors WHERE api_key IS NOT NULL;
DO $$
DECLARE
	n_before integer;
	n_without_hash integer;
	n_nulled integer;
BEGIN
	SELECT count(*) INTO n_before FROM actors WHERE api_key IS NOT NULL;

	SELECT count(*) INTO n_without_hash
	FROM actors a
	WHERE a.api_key IS NOT NULL
		AND NOT EXISTS (
			SELECT 1 FROM api_keys k
			WHERE k.key_hash = encode(sha256(convert_to(a.api_key, 'UTF8')), 'hex')
		);

	UPDATE actors SET api_key = NULL WHERE api_key IS NOT NULL;
	GET DIAGNOSTICS n_nulled = ROW_COUNT;

	RAISE NOTICE 'Legacy api_key purge: % rows held a value, % of them without a matching hash, % emptied',
		n_before, n_without_hash, n_nulled;
END $$;
