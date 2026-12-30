import type { Database } from '@maskin/db'
import type { TriggerHandlerName } from '@maskin/shared'
import { posthogSignupSync, publishDuePosts } from './code-handlers'
import { linkFlowPool } from './link-flow-pool'
import { stalledWork } from './stalled-work'
import type { TriggerHandler, TriggerHandlerResult, TriggerRow } from './types'

export type { HandlerMatch, TriggerHandler, TriggerHandlerResult } from './types'

/**
 * The fixed list of handlers a trigger can run. Adding one is a pull request: a name in
 * TRIGGER_HANDLER_NAMES (@maskin/shared), its settings schema there, and its code here. The
 * Record type makes a name without code a compile error.
 */
// biome-ignore lint/suspicious/noExplicitAny: each handler carries its own settings type
export const TRIGGER_HANDLERS: Record<TriggerHandlerName, TriggerHandler<any>> = {
	link_flow_pool: linkFlowPool,
	posthog_signup_sync: posthogSignupSync,
	publish_due_posts: publishDuePosts,
	stalled_work: stalledWork,
}

export type TriggerCronAction =
	| { kind: 'session' }
	| {
			kind: 'handler' | 'handler_then_session'
			handler: TriggerHandler<unknown>
			settings: unknown
	  }

/**
 * Reads what a cron tick should do from the trigger config. A config that names a handler which is
 * not in the list, or settings the handler rejects, is an error and not a fallback to a session:
 * the session is the cost this exists to avoid, so a broken handler trigger must stop, not spend.
 */
export function parseCronAction(config: Record<string, unknown>): TriggerCronAction {
	const kind = config.action_kind
	if (kind === undefined || kind === 'session') return { kind: 'session' }
	if (kind !== 'handler' && kind !== 'handler_then_session') {
		throw new Error(`Unknown action_kind '${String(kind)}'`)
	}
	const name = config.handler
	if (typeof name !== 'string' || !Object.hasOwn(TRIGGER_HANDLERS, name)) {
		throw new Error(`Unknown handler '${String(name)}'`)
	}
	const handler = TRIGGER_HANDLERS[name as TriggerHandlerName]
	const parsed = handler.settings.safeParse(config.handler_settings ?? {})
	if (!parsed.success) {
		throw new Error(`Invalid settings for handler '${name}': ${parsed.error.message}`)
	}
	return { kind, handler, settings: parsed.data }
}

/** What one handler run left behind. The runner writes it as an event on the trigger. */
export interface HandlerRun {
	status: 'ok' | 'error'
	startedAt: Date
	endedAt: Date
	result?: TriggerHandlerResult
	error?: string
}

export async function runHandler(
	ctx: { db: Database; trigger: TriggerRow },
	action: Exclude<TriggerCronAction, { kind: 'session' }>,
): Promise<HandlerRun> {
	const startedAt = new Date()
	try {
		const result = await action.handler.run(ctx, action.settings)
		return { status: 'ok', startedAt, endedAt: new Date(), result }
	} catch (err) {
		return {
			status: 'error',
			startedAt,
			endedAt: new Date(),
			error: err instanceof Error ? err.message : String(err),
		}
	}
}
