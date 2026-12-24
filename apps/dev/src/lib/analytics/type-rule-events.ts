import { logger } from '../logger'
import { capturePosthogEvent } from './posthog'

export type TypeRuleCreatedVia = 'ui' | 'mcp' | 'api'

/** ui and mcp when the client says so, api for every other caller. */
export function resolveTypeRuleCreatedVia(clientSource: string | undefined): TypeRuleCreatedVia {
	if (clientSource === 'ui') return 'ui'
	if (clientSource === 'mcp') return 'mcp'
	return 'api'
}

interface TypeRuleRefusedProps {
	workspaceId: string
	actorId: string
	/** The type key for a built-in type, the word custom for any other. */
	objectType: string
	/** The distinct rules the refused write broke: required_field, enum_value, required_to_validate. */
	rules: string[]
	actorType: string
	createdVia: TypeRuleCreatedVia
}

/**
 * One type_rule_refused per distinct rule a refused write broke. Names and categories only: never
 * a field value, a title or the error text. Best-effort: never throws, so callers fire it without
 * awaiting.
 */
export async function trackTypeRuleRefused(p: TypeRuleRefusedProps): Promise<void> {
	try {
		for (const rule of new Set(p.rules)) {
			await capturePosthogEvent('type_rule_refused', p.actorId, {
				workspace_id: p.workspaceId,
				actor_id: p.actorId,
				object_type: p.objectType,
				rule,
				actor_type: p.actorType,
				created_via: p.createdVia,
			})
		}
	} catch (err) {
		logger.warn('Failed to emit type_rule_refused', { error: String(err) })
	}
}

interface CustomTypeCreatedProps {
	workspaceId: string
	actorId: string
	actorType: string
	createdVia: TypeRuleCreatedVia
}

/** Fired when an admin saves a new custom type. Built-in types never fire it. */
export async function trackCustomTypeCreated(p: CustomTypeCreatedProps): Promise<void> {
	try {
		await capturePosthogEvent('custom_type_created', p.actorId, {
			workspace_id: p.workspaceId,
			actor_id: p.actorId,
			object_type: 'custom',
			actor_type: p.actorType,
			created_via: p.createdVia,
		})
	} catch (err) {
		logger.warn('Failed to emit custom_type_created', { error: String(err) })
	}
}
