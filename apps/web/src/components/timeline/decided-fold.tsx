import { ActivityComment } from '@/components/activity/activity-comment'
import { RelativeTime } from '@/components/shared/relative-time'
import { useActors } from '@/hooks/use-actors'
import type { EventResponse } from '@/lib/api'
import { decisionOfEvent } from '@/lib/comment-decision'
import { parseCardAnswer } from '@maskin/shared'
import { Check, ChevronDown } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

const FOLD_STORAGE_PREFIX = 'timeline-decided-fold:'

/**
 * The reply that answered a decision card. A reply the server marked as the answer to this card
 * (`data.answer`, a tap or a typed reply) wins; older replies are matched by their text naming
 * one of the card's options.
 */
export function findDecisionAnswer(
	event: EventResponse,
	replies: EventResponse[],
): EventResponse | null {
	const decision = decisionOfEvent(event)
	if (!decision) return null
	const recorded = replies.find((reply) => {
		const answer = parseCardAnswer(reply.data?.answer)
		return answer?.card_event_id === event.id && (answer.via === 'tap' || answer.via === 'typed')
	})
	if (recorded) return recorded
	const labels = new Set(decision.options.map((option) => option.label.toLowerCase()))
	return (
		replies.find((reply) => {
			const content = reply.data?.content
			return typeof content === 'string' && labels.has(content.trim().toLowerCase())
		}) ?? null
	)
}

/** What the quiet row says about a decided card: the answer, who gave it and when. */
export interface DecidedSummary {
	/** The option chosen, the first line of a typed answer, or "No answer" for a lapsed card. */
	answerText: string
	/** The person who answered. Null when nobody did (a lapse, or a default carried out). */
	actorId: string | null
	/** ISO time of the answer, or of the lapse. */
	at: string | null
}

function firstLine(text: string): string {
	return (
		text
			.split('\n')
			.find((line) => line.trim() !== '')
			?.trim() ?? ''
	)
}

/**
 * How a decision card ended, or null while it is still open. Reads the server's answer record
 * (`data.answer`) on the reply, or on the card itself for a lapse or a default; a reply from before
 * the record existed falls back to its text.
 */
export function decidedSummary(
	event: EventResponse,
	replies: EventResponse[],
): DecidedSummary | null {
	const reply = findDecisionAnswer(event, replies)
	if (reply) {
		const recorded = parseCardAnswer(reply.data?.answer)
		const content = typeof reply.data?.content === 'string' ? reply.data.content : ''
		const answerText =
			recorded?.via === 'typed' ? firstLine(content) : (recorded?.option_label ?? content.trim())
		return {
			answerText,
			actorId: reply.actorId ?? null,
			at: recorded?.answered_at ?? reply.createdAt ?? null,
		}
	}
	const onCard = parseCardAnswer(event.data?.answer)
	if (onCard?.via === 'lapsed') {
		return { answerText: 'No answer', actorId: null, at: onCard.answered_at }
	}
	if (onCard?.via === 'default' && onCard.option_label) {
		return { answerText: `${onCard.option_label} (default)`, actorId: null, at: onCard.answered_at }
	}
	return null
}

/**
 * `true` when the decision on `event` ended more than one hour ago (answered, lapsed or carried out
 * by default). Recently-resolved decisions (< 1h) stay expanded so the reader still sees the
 * card and its answer inline; anything older folds by default.
 */
export function isDecidedFoldEligible(
	event: EventResponse,
	replies: EventResponse[],
	now: number = Date.now(),
): boolean {
	const summary = decidedSummary(event, replies)
	if (!summary?.at) return false
	const answeredAt = Date.parse(summary.at)
	if (Number.isNaN(answeredAt)) return false
	return now - answeredAt >= 60 * 60 * 1000
}

function readStoredFold(key: string): boolean {
	if (typeof window === 'undefined') return true
	try {
		const stored = window.localStorage.getItem(key)
		if (stored === 'open') return false
		return true
	} catch {
		return true
	}
}

function writeStoredFold(key: string, folded: boolean) {
	if (typeof window === 'undefined') return
	try {
		if (folded) window.localStorage.removeItem(key)
		else window.localStorage.setItem(key, 'open')
	} catch {
		// localStorage disabled — the fold state simply doesn't persist.
	}
}

/**
 * The collapsed row for a resolved decision (mockup 1234–1249, D9). Renders as a grey
 * `✓ Decided · {title} {answer} · {who} · {time}` row with a `Show N comments` control; clicking
 * unfolds the row to the full `ActivityComment` (the same renderer the timeline
 * uses for every other comment). Fold state is persisted in `localStorage`,
 * per-decision, as a display preference — client-only is fine here.
 */
export function DecidedFold({
	event,
	replies,
	workspaceId,
	objectId,
	isUnread,
	focusEventId,
}: {
	event: EventResponse
	replies: EventResponse[]
	workspaceId: string
	objectId: string
	isUnread: boolean
	/** The comment a `?comment=` link points at; a fold holding it opens. */
	focusEventId?: number
}) {
	const decision = decisionOfEvent(event)
	const summary = decidedSummary(event, replies)
	const { data: actors } = useActors(workspaceId)
	const storageKey = `${FOLD_STORAGE_PREFIX}${event.id}`
	const holdsFocus =
		focusEventId !== undefined &&
		(event.id === focusEventId || replies.some((r) => r.id === focusEventId))
	const [folded, setFolded] = useState(() => readStoredFold(storageKey) && !holdsFocus)

	useEffect(() => {
		writeStoredFold(storageKey, folded)
	}, [folded, storageKey])

	const toggle = useCallback(() => setFolded((prev) => !prev), [])

	if (!decision || !summary) return null

	if (!folded) {
		return (
			<div className="relative">
				<button
					type="button"
					onClick={toggle}
					aria-expanded="true"
					className="absolute -top-1 right-0 z-[1] inline-flex h-6 items-center gap-1 rounded-full px-2 text-[10.5px] font-semibold text-muted-foreground transition-colors hover:text-foreground"
				>
					<ChevronDown size={12} aria-hidden="true" className="rotate-180 transition-transform" />
					<span>Fold</span>
				</button>
				<ActivityComment
					event={event}
					replies={replies}
					workspaceId={workspaceId}
					objectId={objectId}
					isUnread={isUnread}
					variant="bubble"
					collapsibleReplies
					focusEventId={focusEventId}
				/>
			</div>
		)
	}

	const { answerText } = summary
	const who = summary.actorId ? actors?.find((a) => a.id === summary.actorId)?.name : undefined
	// The decision comment plus every reply under it.
	const commentCount = 1 + replies.length

	return (
		<button
			type="button"
			onClick={toggle}
			aria-expanded="false"
			aria-label={`Expand decided: ${decision.title}`}
			className="group flex min-h-10 w-full items-center gap-2 rounded-md bg-muted px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/70"
		>
			<Check size={12} aria-hidden="true" className="shrink-0" />
			<span className="shrink-0 font-semibold text-foreground">Decided</span>
			<span className="min-w-0 flex-1 truncate">
				{'· '}
				{answerText ? `${decision.title} ${answerText}` : decision.title}
				{who ? ` · ${who}` : ''}
				{' · '}
				<RelativeTime date={summary.at} />
			</span>
			<span className="shrink-0 font-semibold group-hover:text-foreground">
				Show {commentCount} {commentCount === 1 ? 'comment' : 'comments'}
			</span>
		</button>
	)
}
