-- Task "Record each decision when a card is answered": brings every existing workspace in line
-- with the decisions extension (extensions/decisions/shared.ts), which new workspaces get from
-- applyModuleDefaults. Adds 'decisions' to enabled_modules and registers the decision type's
-- display name, statuses and fields. A workspace that already has any of these keeps its own value.
-- Idempotent: reruns are no-ops. Undo: 0206_decision_type_down.sql.

UPDATE workspaces
SET settings = jsonb_set(
	jsonb_set(
		jsonb_set(
			jsonb_set(
				settings,
				'{enabled_modules}',
				COALESCE(settings->'enabled_modules', '["work"]'::jsonb)
					|| CASE
						WHEN COALESCE(settings->'enabled_modules', '["work"]'::jsonb) ? 'decisions' THEN '[]'::jsonb
						ELSE '["decisions"]'::jsonb
					END,
				true
			),
			'{display_names}',
			COALESCE(settings->'display_names', '{}'::jsonb)
				|| CASE WHEN settings->'display_names' ? 'decision' THEN '{}'::jsonb ELSE '{"decision": "Decision"}'::jsonb END,
			true
		),
		'{statuses}',
		COALESCE(settings->'statuses', '{}'::jsonb)
			|| CASE WHEN settings->'statuses' ? 'decision' THEN '{}'::jsonb ELSE '{"decision": ["decided", "review due", "checked", "reversed"]}'::jsonb END,
		true
	),
	'{field_definitions}',
	COALESCE(settings->'field_definitions', '{}'::jsonb)
		|| CASE WHEN settings->'field_definitions' ? 'decision' THEN '{}'::jsonb ELSE '{"decision": [
			{"name": "what", "type": "text"},
			{"name": "decider", "type": "text"},
			{"name": "assumptions", "type": "text"},
			{"name": "reversal_criteria", "type": "text"},
			{"name": "review_date", "type": "date"},
			{"name": "outcome", "type": "enum", "values": ["good", "bad", "mixed"]},
			{"name": "allowed_by", "type": "text"},
			{"name": "source", "type": "enum", "values": ["card_answer", "agent_reported", "protokol"]},
			{"name": "answered_via", "type": "enum", "values": ["tap", "typed", "default"]},
			{"name": "card_id", "type": "text"},
			{"name": "colour", "type": "enum", "values": ["green", "amber", "red"]},
			{"name": "factors", "type": "text"}
		]}'::jsonb END,
	true
)
WHERE jsonb_typeof(settings) = 'object'
	AND (settings->'enabled_modules' IS NULL OR jsonb_typeof(settings->'enabled_modules') = 'array')
	AND (settings->'display_names' IS NULL OR jsonb_typeof(settings->'display_names') = 'object')
	AND (settings->'statuses' IS NULL OR jsonb_typeof(settings->'statuses') = 'object')
	AND (settings->'field_definitions' IS NULL OR jsonb_typeof(settings->'field_definitions') = 'object');
