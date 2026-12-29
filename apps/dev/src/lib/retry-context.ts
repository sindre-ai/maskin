/**
 * retry-context.ts — the one block that goes in front of a retried or restarted run.
 *
 * A run that failed, timed out or ended early used to start again from the same prompt, so it
 * learned nothing from the attempt before it. Every path that starts such a run (the 30 second
 * retry scheduler, the Developer restart sweep, the Restart button) builds its prompt here, so
 * the three cannot drift apart. This file decides what the retried run is told. When a retry
 * fires, and the snapshot restore (parentSessionId), stay with the callers.
 */

import { shortFailureReason } from './session-failure-reason'

/** What the previous attempt said it did and what is left. Every field is optional. */
export interface ProgressNote {
	done?: string | null
	left?: string | null
	branch?: string | null
	files?: string[] | null
}

export interface RetryContext {
	/** Why the attempt ended: the classified reason code, or a short word like "ended_early". */
	reasonCode: string
	/** One plain line about the failure, or null when there is nothing to say. */
	reasonLine: string | null
	note?: ProgressNote | null
}

const FIELD_MAX_CHARS = 1500
const MAX_FILES = 20
const HEADER = 'Before you start: the attempt before this one did not finish.'

/** The reason code and one line for a finished session, read from its stored result. */
export function failureOf(
	result:
		| {
				error?: string | null
				failure_reason?: { reason_code?: string | null; human_message?: string | null } | null
		  }
		| null
		| undefined,
	fallbackCode: string,
): Pick<RetryContext, 'reasonCode' | 'reasonLine'> {
	return {
		reasonCode: result?.failure_reason?.reason_code || fallbackCode,
		reasonLine: shortFailureReason(result),
	}
}

function clip(text: string): string {
	const flat = text.replace(/\s+/g, ' ').trim()
	return flat.length > FIELD_MAX_CHARS ? `${flat.slice(0, FIELD_MAX_CHARS - 1)}…` : flat
}

function noteLines(note: ProgressNote | null | undefined): string[] {
	if (!note) return []
	const lines: string[] = []
	if (note.done?.trim()) lines.push(`Done so far: ${clip(note.done)}`)
	if (note.left?.trim()) lines.push(`Still left: ${clip(note.left)}`)
	if (note.branch?.trim()) lines.push(`Branch: ${note.branch.trim()}`)
	const files = (note.files ?? []).map((f) => f.trim()).filter(Boolean)
	if (files.length > 0) {
		const shown = files.slice(0, MAX_FILES).join(', ')
		lines.push(`Files touched: ${shown}${files.length > MAX_FILES ? ', and more' : ''}`)
	}
	return lines
}

/**
 * The block itself. With a note it carries the failure and the note; with none it holds the
 * failure and the branch (when one is known) only, and says nothing was written down.
 */
export function buildRetryContextBlock(context: RetryContext): string {
	const failure = context.reasonLine
		? `What went wrong (${context.reasonCode}): ${context.reasonLine}`
		: `What went wrong: ${context.reasonCode}`
	const note = noteLines(context.note)
	const lines = [HEADER, failure]
	if (note.length > 0) {
		lines.push(...note)
	} else {
		lines.push('The earlier attempt left no progress note.')
	}
	lines.push(
		'Continue from there on the same branch. Do not start over, and do not repeat what is done.',
	)
	return lines.join('\n')
}

/** The original prompt with the block in front of it. Applying it twice does not stack blocks. */
export function withRetryContext(actionPrompt: string, context: RetryContext): string {
	const base = stripRetryContext(actionPrompt)
	return `${buildRetryContextBlock(context)}\n\n${base}`
}

const CONTINUE_HEADER =
	'Before you start: the attempt before this one made progress but did not finish.'

/**
 * The block for a run that starts because the judge said the last attempt should go on. It carries
 * the progress note and nothing about a failure, because nothing failed.
 */
export function buildContinueContextBlock(note: ProgressNote | null | undefined): string {
	const lines = [CONTINUE_HEADER]
	const noteText = noteLines(note)
	if (noteText.length > 0) {
		lines.push(...noteText)
	} else {
		lines.push('The earlier attempt left no progress note.')
	}
	lines.push('Carry on from there. Do not start over, and do not repeat what is done.')
	return lines.join('\n')
}

/** The original prompt with the continue block in front of it. Applying it twice does not stack blocks. */
export function withContinueContext(
	actionPrompt: string,
	note: ProgressNote | null | undefined,
): string {
	return `${buildContinueContextBlock(note)}\n\n${stripRetryContext(actionPrompt)}`
}

/**
 * A retry or a continue of an earlier retry or continue starts from a prompt that already carries
 * the last block. Drop it so the newest one replaces the old one instead of piling up.
 */
export function stripRetryContext(actionPrompt: string): string {
	if (!actionPrompt.startsWith(HEADER) && !actionPrompt.startsWith(CONTINUE_HEADER)) {
		return actionPrompt
	}
	const end = actionPrompt.indexOf('\n\n')
	return end === -1 ? '' : actionPrompt.slice(end + 2)
}
