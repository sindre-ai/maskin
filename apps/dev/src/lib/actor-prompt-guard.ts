import { Sentry } from './sentry'

export type PromptGuardWritePath =
	| 'patch_actor'
	| 'loop_version_pusher_locked_install'
	| 'loop_version_pusher_dedup'

export type PromptGuardCause = 'null_write' | 'empty_write'

export interface PromptGuardCtx {
	writePath: PromptGuardWritePath
	writerActorId?: string
	actorId: string
	workspaceId: string
}

export interface PromptGuardResult {
	ok: boolean
	cause?: PromptGuardCause
	previousLength: number
	attemptedLength: number
}

/**
 * Blocks a write that would replace a non-empty system prompt with null, undefined or an
 * empty (whitespace-only) one. Shrinking to a shorter non-empty prompt is allowed. A block raises
 * a Sentry issue directly: logger.warn only adds a breadcrumb and creates no issue. Never throws,
 * so a bug here falls back to today's behaviour.
 */
export function guardSystemPromptWrite(
	previous: string | null | undefined,
	attempted: string | null | undefined,
	ctx: PromptGuardCtx,
): PromptGuardResult {
	const previousLength = (previous ?? '').length
	const attemptedLength = (attempted ?? '').length
	const allowed = { ok: true, previousLength, attemptedLength }

	if ((previous ?? '').trim().length === 0) return allowed

	let cause: PromptGuardCause
	if (attempted === null || attempted === undefined) cause = 'null_write'
	else if (attempted.trim().length === 0) cause = 'empty_write'
	else return allowed

	try {
		Sentry.captureMessage('system_prompt_corruption_prevented', {
			level: 'warning',
			extra: {
				cause,
				writePath: ctx.writePath,
				writerActorId: ctx.writerActorId,
				actorId: ctx.actorId,
				workspaceId: ctx.workspaceId,
				previousLength,
				attemptedLength,
			},
		})
	} catch {
		// Reporting must never take out the caller.
	}

	return { ok: false, cause, previousLength, attemptedLength }
}
