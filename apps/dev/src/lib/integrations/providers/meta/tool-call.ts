import { trackIntegrationToolCalled } from '../../../analytics/integration-events'
import type { MetaApiError } from './graph'

/**
 * Every Meta tool runs through runMetaTool, so every call fires integration_tool_called once with
 * provider meta, a tool name that shows surface and action (instagram_publish, whatsapp_send,
 * page_role_assign) and one of three outcomes (tech spec, success event):
 *   success          the call did what was asked
 *   refused_by_guard our own rule refused it before Meta was asked (window, media, rate cap, no approval)
 *   error_from_meta  Meta was asked and answered with an error
 * The event carries counts and categories only: never message text, arguments or error text.
 * The access gate's own refusal (a level too low) fires its own 'denied' event in tool-gate.ts.
 */
export const META_PROVIDER = 'meta'

export interface MetaToolContext {
	workspaceId: string
	actorId: string
	sessionId?: string | null
	integrationId: string | null
	trackToolCalled?: typeof trackIntegrationToolCalled
}

export type MetaToolResult = {
	isError?: true
	content: { type: 'text'; text: string }[]
}

const text = (payload: unknown, isError = false): MetaToolResult => ({
	...(isError ? { isError: true as const } : {}),
	content: [{ type: 'text', text: JSON.stringify(payload) }],
})

/** What a tool body returns. */
export type MetaToolOutcome =
	| { kind: 'ok'; payload: unknown }
	| { kind: 'refused'; code: string; message: string }
	| { kind: 'meta_error'; error: MetaApiError }

export const ok = (payload: unknown): MetaToolOutcome => ({ kind: 'ok', payload })
export const refused = (code: string, message: string): MetaToolOutcome => ({
	kind: 'refused',
	code,
	message,
})
export const metaError = (error: MetaApiError): MetaToolOutcome => ({ kind: 'meta_error', error })

export async function runMetaTool(
	ctx: MetaToolContext,
	tool: string,
	body: () => Promise<MetaToolOutcome>,
): Promise<MetaToolResult> {
	let outcome: MetaToolOutcome
	try {
		outcome = await body()
	} catch {
		// A bug in a tool body must not leave the call uncounted, and must not leak its text.
		outcome = refused(
			'INTERNAL_ERROR',
			'The Meta tool failed before it could finish. Nothing was sent.',
		)
	}
	const event =
		outcome.kind === 'ok'
			? { outcome: 'success' as const, errorCode: null }
			: outcome.kind === 'refused'
				? { outcome: 'refused_by_guard' as const, errorCode: outcome.code }
				: { outcome: 'error_from_meta' as const, errorCode: outcome.error.code }
	await (ctx.trackToolCalled ?? trackIntegrationToolCalled)({
		provider: META_PROVIDER,
		tool,
		outcome: event.outcome,
		errorCode: event.errorCode,
		actorId: ctx.actorId,
		sessionId: ctx.sessionId ?? null,
		workspaceId: ctx.workspaceId,
		integrationId: ctx.integrationId,
	})
	if (outcome.kind === 'ok') return text(outcome.payload)
	if (outcome.kind === 'refused') {
		return text(
			{ error: { code: outcome.code, message: outcome.message, refused_by: 'maskin' } },
			true,
		)
	}
	return text(
		{
			error: {
				code: outcome.error.code,
				subcode: outcome.error.subcode,
				kind: outcome.error.kind,
				message: outcome.error.message,
				refused_by: 'meta',
			},
		},
		true,
	)
}
