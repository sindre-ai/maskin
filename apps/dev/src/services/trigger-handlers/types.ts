import type { Database } from '@maskin/db'
import type { triggers } from '@maskin/db/schema'
import type { TriggerHandlerName } from '@maskin/shared'
import type { z } from 'zod'

export type TriggerRow = typeof triggers.$inferSelect

/** What a handler gets: the database and the trigger row that fired it. */
export interface TriggerHandlerContext {
	db: Database
	trigger: TriggerRow
}

/** One object a handler found for a session to look at. */
export interface HandlerMatch {
	id: string
	title: string | null
}

export interface TriggerHandlerResult {
	/** Counts and ids worth keeping. Written to the run event, so keep it small. */
	summary: Record<string, unknown>
	/**
	 * The short list for 'handler_then_session'. A session starts with it, and none starts when the
	 * list is empty or absent. Ignored for 'handler'.
	 */
	matches?: HandlerMatch[]
	/**
	 * The text the session gets in place of the match list, for a handler that already wrote the
	 * short list as instructions. A session starts when this is set, or when there are matches.
	 */
	sessionPrompt?: string
}

/**
 * A named piece of reviewed server code a cron trigger can run. Handlers are added by pull
 * request only: the name list lives in @maskin/shared (TRIGGER_HANDLER_NAMES) and the code in the
 * registry next to this file. Nothing a user writes is ever run.
 */
export interface TriggerHandler<S> {
	name: TriggerHandlerName
	/** Validates the trigger's handler_settings before the handler runs. */
	settings: z.ZodType<S, z.ZodTypeDef, unknown>
	run(ctx: TriggerHandlerContext, settings: S): Promise<TriggerHandlerResult>
}
