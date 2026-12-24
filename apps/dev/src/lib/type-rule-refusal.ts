import { type TypeRuleRefusal, createApiError } from '@maskin/shared'
import { resolveTypeRuleCreatedVia, trackTypeRuleRefused } from './analytics/type-rule-events'
import { typeKeyForEvent } from './type-rules'

/** The 400 body for a field limit or link refusal: every broken rule listed, one entry each. */
export function typeRuleRefusalBody(refusals: TypeRuleRefusal[]) {
	return createApiError(
		'BAD_REQUEST',
		refusals.map((r) => r.message).join('; '),
		refusals.map((r) => ({ field: r.rule, message: r.message })),
		'Nothing was written.',
	)
}

/**
 * Fires type_rule_refused for each refusal. Built-in types go out by key, custom ones as the word
 * custom. Fire and forget.
 */
export function reportTypeRuleRefusals(
	refusals: TypeRuleRefusal[],
	ctx: {
		workspaceId: string
		actorId: string
		actorType: string | undefined
		header: (name: string) => string | undefined
	},
): void {
	const createdVia = resolveTypeRuleCreatedVia(ctx.header('x-client-source'))
	for (const r of refusals) {
		void trackTypeRuleRefused({
			workspaceId: ctx.workspaceId,
			actorId: ctx.actorId,
			objectType: typeKeyForEvent(r.type),
			rules: [r.rule],
			actorType: ctx.actorType ?? 'human',
			createdVia,
		})
	}
}
