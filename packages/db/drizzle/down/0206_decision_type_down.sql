-- Rollback for 0206. Removes the decision type from every workspace's settings and takes
-- 'decisions' out of enabled_modules. Decision objects already written stay in the objects table.
UPDATE workspaces
SET settings = jsonb_set(
	jsonb_set(
		jsonb_set(
			jsonb_set(settings, '{enabled_modules}', COALESCE(settings->'enabled_modules', '[]'::jsonb) - 'decisions', true),
			'{display_names}', COALESCE(settings->'display_names', '{}'::jsonb) - 'decision', true
		),
		'{statuses}', COALESCE(settings->'statuses', '{}'::jsonb) - 'decision', true
	),
	'{field_definitions}', COALESCE(settings->'field_definitions', '{}'::jsonb) - 'decision', true
)
WHERE jsonb_typeof(settings) = 'object'
	AND (settings->'enabled_modules' IS NULL OR jsonb_typeof(settings->'enabled_modules') = 'array')
	AND (settings->'display_names' IS NULL OR jsonb_typeof(settings->'display_names') = 'object')
	AND (settings->'statuses' IS NULL OR jsonb_typeof(settings->'statuses') = 'object')
	AND (settings->'field_definitions' IS NULL OR jsonb_typeof(settings->'field_definitions') = 'object');
