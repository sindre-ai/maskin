-- Rollback for 0208_actors_api_keys_workspace_policies.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Puts the 0207 state back: actors, api_keys, slack_user_links and support_relay_pairs keep row security on and get the allow-all
-- runtime_unscoped policy again. No rows or columns change.
CREATE OR REPLACE PROCEDURE disable_actors_api_keys_policies()
LANGUAGE plpgsql AS $$
DECLARE
	tbl text;
BEGIN
	FOREACH tbl IN ARRAY ARRAY['actors', 'api_keys', 'slack_user_links', 'support_relay_pairs'] LOOP
		SET LOCAL lock_timeout = '5s';
		EXECUTE format('DROP POLICY IF EXISTS workspace_isolation ON public.%I', tbl);
		EXECUTE format('DROP POLICY IF EXISTS runtime_unscoped ON public.%I', tbl);
		EXECUTE format(
			'CREATE POLICY runtime_unscoped ON public.%I AS PERMISSIVE FOR ALL TO maskin_runtime USING (true) WITH CHECK (true)',
			tbl);
		COMMIT;
	END LOOP;
END $$;
--> statement-breakpoint
CALL disable_actors_api_keys_policies();
--> statement-breakpoint
DROP PROCEDURE disable_actors_api_keys_policies();
