import { Composer } from '@/components/chat/chat'
import { typeIconOf } from '@/components/chat/linked-card-face'
import { outsideChatLinkedCards } from '@/components/chat/linked-object-preview'
import { DoneWhenCardLines } from '@/components/objects/done-when-lines'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { DecisionOptions } from '@/components/shared/decision-option-card'
import { MarkdownContent } from '@/components/shared/markdown-content'
import { QueryStateError } from '@/components/shared/query-state'
import { RelativeTime } from '@/components/shared/relative-time'
import { StatusBadge } from '@/components/shared/status-badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useActors } from '@/hooks/use-actors'
import { useCreateComment, useEntityEvents } from '@/hooks/use-events'
import {
	secondsSince,
	trackForyouCardAction,
	trackForyouCardMarkedRead,
	trackForyouCardShown,
} from '@/lib/analytics'
import {
	type ActorListItem,
	type EventResponse,
	type LatestMentionDecisionDraft,
	type UnreadItem,
	api,
} from '@/lib/api'
import { EMPTY_CHAT_SELECTION, chatSelectionReducer } from '@/lib/chat-selection'
import { cn } from '@/lib/cn'
import { defaultOnSilenceLine } from '@/lib/comment-decision'
import {
	type CardAction,
	type CardKind,
	cardActions,
	cardBody,
	cardHeadline,
	classifyCardKind,
	decisionOf,
	isSendingOption,
	sendsWithoutMessage,
} from '@/lib/foryou-card-kind'
import { bylineName, heldNote, isObjectlessCard } from '@/lib/foryou-feed'
import { markImpressed } from '@/lib/foryou-impressions'
import i18n from '@/lib/i18n'
import { useDraftPostLimit } from '@/lib/post-limit'
import { ANSWER_REASONS, type AnswerReason, isSkipOrHoldLabel } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import { Check, ChevronDown, ChevronUp, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DraftPreview } from './draft-preview'
import { type DraftAction, DraftStack } from './draft-stack'

export interface DecidedOption {
	id: string
	label: string
	/** The reply that recorded a Skip or Hold, once it is posted. A reason is stored against it. */
	answerEventId?: number
}

interface FeedCardProps {
	workspaceId: string
	item: UnreadItem
	/** Expanded (`isFull`) vs collapsed (`isRow`) — Cards view expands them all. */
	expanded: boolean
	/** Absent in Cards view, where a card cannot be collapsed (mockup `heroGo`). */
	onToggleExpanded?: () => void
	decided: DecidedOption | null
	onDecide: (option: DecidedOption) => void
	/** Send or skip one message of a stacked card; rejects when the reply was not sent. */
	onDraftAction?: (draft: LatestMentionDecisionDraft, action: DraftAction) => Promise<unknown>
	/** Every stacked message has been dealt with, so the card settles. */
	onDraftsDone?: () => void
	/** The reader answered in this sitting — the card flips to a receipt of what they sent. */
	replied: boolean
	/** What the reader sent, for the receipt. Empty if the card was rebuilt after the reply. */
	repliedText?: string | null
	/** Called once the reply is on the server, with the text that was sent. */
	onReplied: (text: string) => void
	onMarkRead: () => void
	/** The feed's own scroll container, so the docked footer's shadow observer roots on it, not the window. */
	scrollRootRef?: React.RefObject<HTMLDivElement | null>
}

/**
 * One card in the For You feed (Feed v4, lines 158–262). Three states:
 *
 * - **row** — one line: the ask, then status · who · how long it has been held,
 *   with the time on the right.
 * - **full** — the meta line (object, source, status, time), the ask as a
 *   headline, why it needs a person, the options side by side, and a composer.
 * - **done** — the green receipt with Undo, after an option has been taken.
 */
export function FeedCard({
	workspaceId,
	item,
	expanded,
	onToggleExpanded,
	decided,
	onDecide,
	replied,
	repliedText,
	onReplied,
	onMarkRead,
	onDraftAction,
	onDraftsDone,
	scrollRootRef,
}: FeedCardProps) {
	const { t } = useTranslation('objects')
	const objectId = item.entity_id
	// A card with no object (the morning budget card): nothing to open, no thread to reply in.
	const objectless = isObjectlessCard(item)
	const object = item.object
	const cardKind: CardKind = classifyCardKind(item)
	const decision = decisionOf(item)
	// A post cannot be approved while it is over its network's limit (edited on this card or not), or
	// while an Instagram post has no picture.
	const postLimit = useDraftPostLimit(decision?.draft ?? {})
	// The ask leads, not the object. `cardHeadline` falls back through the
	// comment's first line to the object title, so a card still reads sensibly
	// for a mention with no decision and for an item with no mention payload.
	const title = cardHeadline(item)
	// The headline is already the comment's opening line, so the body is only
	// what follows it — otherwise a one-line mention prints twice.
	const mentionBody = cardBody(item)
	const status = object?.status

	const { data: actors } = useActors(workspaceId)
	// Attribution follows the author of the comment that raised the card, NOT
	// the object's driver — the two can differ (e.g. an agent replies to a
	// human's task and the human is the driver, the agent is the sender).
	// Confusing them prints the reader's own name back at them on a card
	// authored by someone else.
	const senderId = item.latest_mention?.actor_id
	const sender = useMemo(
		() => (senderId ? actors?.find((actor) => actor.id === senderId) : undefined),
		[actors, senderId],
	)

	// A card counts as shown once it is at least half on screen, not when it renders:
	// the feed mounts every card, including the ones far below the fold. Dedup lives
	// in module scope (see `foryou-impressions.ts`), not a per-mount ref: a per-mount
	// guard re-fires on every navigation back to the feed, which is exactly what
	// inflated impressions/card 5-8x since Aug 25. The effect re-runs when the card
	// swaps shells (open, decided) because the observed node changes with it.
	const shellRef = useRef<HTMLDivElement>(null)
	// biome-ignore lint/correctness/useExhaustiveDependencies: expanded and decided swap the shell node the observer watches
	useEffect(() => {
		const node = shellRef.current
		if (!node) return
		const observer = new IntersectionObserver(
			(entries) => {
				const inView = entries.some(
					(entry) =>
						entry.isIntersecting &&
						(entry.intersectionRatio >= 0.5 ||
							entry.intersectionRect.height >= window.innerHeight / 2),
				)
				if (!inView) return
				observer.disconnect()
				if (!markImpressed(objectId)) return
				trackForyouCardShown({ card_kind: cardKind, card_id: objectId })
			},
			{ threshold: [0, 0.5] },
		)
		observer.observe(node)
		return () => observer.disconnect()
	}, [cardKind, objectId, expanded, decided])

	// Options are the ones the agent authored on the comment, recommendation
	// last so it lands under the filled bar. A plain mention has nothing to
	// decide and shows only the composer.
	const options: readonly CardAction[] = useMemo(() => cardActions(item), [item])

	// The answers dock to the bottom edge of the feed while the card is on screen
	// (see the options render below). A zero-height sentinel just after them sits
	// out of view exactly while the footer is docked, so the shadow that marks the
	// dock comes and goes off that sentinel. Rooted on the feed's scroller, not the
	// window, because the feed is its own scroll container and the footer docks to
	// it; when the card fits or has reached its end the sentinel is in view and the
	// bar is back in flow with no shadow.
	const dockSentinelRef = useRef<HTMLDivElement>(null)
	const [docked, setDocked] = useState(false)
	useEffect(() => {
		// Only an expanded card renders the answers (and the sentinel); a collapsed
		// row that expands later must attach the observer then, hence `expanded`.
		// Without a scroller ref (standalone renders) there is no dock to measure,
		// so skip the observer entirely rather than fall back to the window.
		if (!expanded || options.length === 0) return
		const root = scrollRootRef?.current
		if (!root) return
		const sentinel = dockSentinelRef.current
		if (!sentinel) return
		const observer = new IntersectionObserver(
			(entries) => {
				const entry = entries[0]
				if (entry) setDocked(!entry.isIntersecting)
			},
			{ root, threshold: 0 },
		)
		observer.observe(sentinel)
		return () => observer.disconnect()
	}, [expanded, options, scrollRootRef])

	// A decision that somehow arrived with no buttons still gives the reader a way to decide it.
	const openTheTask = !objectless && Boolean(decision) && options.length === 0
	// A card with no decision asks nothing to decide: it is a plain mention, so the link only opens
	// the item, as a secondary button next to the message box.
	const openTheItem = !objectless && !decision
	// A card that asks to send something must show the message. When the agent attached none, say
	// so and point at the task, so the card is never only a question and buttons.
	const messageMissing = !objectless && sendsWithoutMessage(item)
	const nounKind = object?.type === 'task' ? 'task' : 'item'
	// The message box names who a reply goes to, so it needs an author. Without one it would say
	// "the agent", which is not an answer.
	const showComposer = !objectless && Boolean(senderId)

	// The card is waiting on an agent once the reader has answered it.
	const waiting = !decided && replied
	const held = decided || waiting ? '' : heldNote(item.latest_activity_at)

	const ObjectIcon = typeIconOf(object?.type ?? '')

	const [pendingId, setPendingId] = useState<string | null>(null)
	// The acknowledgement beat below posts a real reply when it fires, so the
	// timer has to die with the card. A bulk dismiss ("Dismiss all", Alt+U)
	// unmounts mid-beat, and an uncancelled timer would comment on a thread the
	// reader just cleared.
	const decideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
	useEffect(
		() => () => {
			if (decideTimer.current) clearTimeout(decideTimer.current)
		},
		[],
	)
	const chooseOption = useCallback(
		(option: CardAction) => {
			if (pendingId) return
			trackForyouCardAction({
				card_kind: cardKind,
				card_id: objectId,
				action_id: option.id,
				seconds_to_action: secondsSince(item.latest_mention?.created_at ?? item.latest_activity_at),
				session_id: item.latest_mention?.session_id ?? item.curated?.session_id ?? null,
			})
			// A decision implies a read — emit alongside the action so the paired
			// funnel (shown → marked_read) can't miss the decision path.
			trackForyouCardMarkedRead({ card_kind: cardKind, card_id: objectId })
			setPendingId(option.id)
			// Short beat on the bar before the card flips to its receipt, the way
			// the mockup acknowledges the tap.
			decideTimer.current = setTimeout(() => {
				decideTimer.current = null
				setPendingId(null)
				onDecide({ id: option.id, label: option.label })
			}, 260)
		},
		[cardKind, objectId, onDecide, pendingId, item],
	)

	if (decided) {
		return (
			<CardShell expanded={false} shellRef={shellRef}>
				<Receipt
					testId="decision-receipt"
					label={decided.label}
					detail={
						// Only a send option reaches the agent as a send. Hold, Skip and the rest are recorded.
						isSendingOption(item, decided.label)
							? sentLine(sender?.name)
							: t('foryou.card.recorded')
					}
				/>
				{isSkipOrHoldLabel(decided.label) && decided.answerEventId !== undefined && (
					<ReasonChips workspaceId={workspaceId} answerEventId={decided.answerEventId} />
				)}
			</CardShell>
		)
	}

	// A typed reply settles the card the same way: the strip says who got it and shows the words.
	if (waiting) {
		return (
			<CardShell expanded={false} shellRef={shellRef}>
				<Receipt
					testId="reply-receipt"
					label={repliedText || t('foryou.card.replySent')}
					detail={sentLine(sender?.name)}
					multiline
					chat={
						senderId && !objectless
							? {
									workspaceId,
									agentId: senderId,
									agentName: sender?.name,
									object: {
										id: objectId,
										title: object?.title ?? null,
										type: object?.type ?? null,
									},
									text: repliedText ?? '',
								}
							: undefined
					}
				/>
			</CardShell>
		)
	}

	if (!expanded) {
		return (
			<CardShell expanded={false} shellRef={shellRef}>
				<div className="group/card flex items-center gap-3 px-4 py-[13px] transition-colors duration-150 hover:bg-muted/40">
					<button
						type="button"
						aria-expanded={false}
						onClick={onToggleExpanded}
						className="flex min-w-0 flex-1 flex-col items-start text-left"
					>
						<span className="w-full truncate text-[13.5px] font-semibold leading-[1.35] tracking-[-0.008em] text-foreground">
							{title}
						</span>
						<span className="mt-[3px] flex w-full items-center gap-2 overflow-hidden whitespace-nowrap text-[11px] text-muted-foreground">
							{status && <StatusBadge status={status} variant="word" />}
							<span className="min-w-0 truncate">{bylineName(sender?.name)}</span>
							{held && <span className="shrink-0 text-warning">{held}</span>}
						</span>
					</button>
					<MarkReadButton cardKind={cardKind} cardId={objectId} onMarkRead={onMarkRead} />
					<RelativeTime
						date={item.latest_activity_at}
						compact
						compactDayLimit={7}
						className="shrink-0 font-mono text-[10px] font-medium uppercase tabular-nums text-muted-foreground"
					/>
				</div>
			</CardShell>
		)
	}

	return (
		<CardShell expanded shellRef={shellRef}>
			<div className="group/card flex flex-col gap-3 px-[22px] pb-[18px] pt-5">
				{!objectless && (
					<Link
						to="/$workspaceId/objects/$objectId"
						params={{ workspaceId, objectId }}
						className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground hover:text-foreground hover:underline"
					>
						<ObjectIcon size={13} aria-hidden className="shrink-0" />
						{/* Keyed to the card's own width, not the window's: at 768 the sidebar takes
						    248px, so the card is narrower there than at 640. Narrow gets two lines;
						    a wide card keeps one ellipsised line. */}
						<span className="min-w-0 line-clamp-2 @lg:line-clamp-1">
							{object?.title?.trim() || t('foryou.card.open')}
						</span>
					</Link>
				)}
				{/* Who wrote it, then its controls. Stacked on a narrow card so the name stays whole
				    and the controls get their own line instead of crowding the byline. */}
				<div className="flex flex-col gap-y-1.5 @lg:flex-row @lg:flex-wrap @lg:items-center @lg:gap-x-2.5">
					<div className="flex min-w-0 items-center gap-2.5 @lg:flex-1">
						<ActorAvatar
							id={senderId ?? undefined}
							name={sender?.name ?? t('foryou.ask.agent')}
							type={sender?.type ?? 'agent'}
							size="sm"
						/>
						<span className="min-w-0 flex-1 truncate text-[12.5px] text-muted-foreground">
							{bylineName(sender?.name)}
						</span>
					</div>
					<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
						{!objectless && (
							<TimelineHistory workspaceId={workspaceId} objectId={objectId} item={item} />
						)}
						{status && <StatusBadge status={status} variant="word" className="text-[11px]" />}
						<RelativeTime
							date={item.latest_activity_at}
							compact
							compactDayLimit={7}
							className="shrink-0 font-mono text-[10px] font-medium uppercase tabular-nums text-muted-foreground"
						/>
						<MarkReadButton
							cardKind={cardKind}
							cardId={objectId}
							onMarkRead={onMarkRead}
							alwaysVisible
						/>
						{onToggleExpanded && (
							<button
								type="button"
								aria-label={t('foryou.card.collapse')}
								onClick={onToggleExpanded}
								className="grid size-[22px] shrink-0 self-center place-items-center rounded-sm text-muted-foreground hover:bg-secondary hover:text-foreground"
							>
								<ChevronUp size={11} aria-hidden />
							</button>
						)}
					</div>
				</div>

				{/* The headline is the object itself; in List view clicking it folds
				    the card back down, the way the mockup's hero does. */}
				<div
					className={cn(
						'text-[20px] font-bold leading-[1.28] tracking-[-0.02em] text-pretty text-foreground',
						onToggleExpanded && 'cursor-pointer',
					)}
					onClick={onToggleExpanded}
					onKeyDown={(event) => {
						if (!onToggleExpanded) return
						if (event.key !== 'Enter' && event.key !== ' ') return
						event.preventDefault()
						onToggleExpanded()
					}}
					role={onToggleExpanded ? 'button' : undefined}
					tabIndex={onToggleExpanded ? 0 : undefined}
				>
					{title}
				</div>
				{/* The body is the agent's own words. A decision splits into the
				    state of the world (summary) and the single call it cannot make
				    alone (ask), which carries more weight. Anything else renders
				    the comment as written. */}
				{decision ? (
					<div className="flex flex-col gap-3">
						<div className="flex flex-col gap-1.5">
							<p className="max-w-[62ch] text-[15px] leading-[1.5] text-pretty text-foreground">
								{decision.summary}
							</p>
						</div>
						{decision.done_when ? <DoneWhenCardLines block={decision.done_when} /> : null}
						{decision.draft ? (
							<DraftPreview workspaceId={workspaceId} draft={decision.draft} />
						) : null}
						{decision.drafts?.length && onDraftAction && onDraftsDone ? (
							<DraftStack
								workspaceId={workspaceId}
								drafts={decision.drafts}
								onAction={onDraftAction}
								onAllDone={onDraftsDone}
							/>
						) : null}
					</div>
				) : (
					mentionBody && (
						// The whole comment, not a preview: the reader answers here, so
						// nothing about the ask lives behind a second click.
						<div className="flex flex-col gap-1.5 rounded-xl bg-muted/60 px-4 py-3 text-[13px] leading-[1.55] text-pretty text-muted-foreground">
							<MarkdownContent
								content={mentionBody}
								size="sm"
								mentionActors={actors}
								linkedCards={outsideChatLinkedCards(workspaceId, 'chips')}
							/>
						</div>
					)
				)}

				{messageMissing && (
					<div
						data-testid="message-not-attached"
						className="flex flex-col items-start gap-3 text-[14px] leading-[1.5] text-foreground"
					>
						<p>{t(`foryou.card.messageMissing.${nounKind}`)}</p>
						<Button
							asChild
							variant="outline"
							className="h-11 w-full rounded-xl text-[14px] sm:w-auto"
						>
							<Link to="/$workspaceId/objects/$objectId" params={{ workspaceId, objectId }}>
								{t(`foryou.card.openThe.${nounKind}`)}
							</Link>
						</Button>
					</div>
				)}

				{options.length > 0 && (
					<>
						{/* The answers are the card's footer, pinned to the bottom edge of the
						    feed while the card is on screen and back in flow after the draft at
						    the card's end. Nothing is reordered and the draft stays whole. The
						    card frame is overflow-clip (not overflow-hidden) so sticky resolves
						    against the feed scroller instead of the card. -bottom-14 cancels the
						    scroller's own pb-14, so the bar sits flush with the feed's bottom
						    edge; bottom-0 leaves it floating 56px above it. The shadow that
						    marks the dock is invisible on a near-black card, so in dark mode the
						    docked bar also lifts to the popover surface and strengthens its top
						    rule; light mode keeps the shadow on its own. */}
						{/* biome-ignore lint/a11y/useSemanticElements: a docked bar of answer buttons is a group, not a form fieldset */}
						<div
							role="group"
							aria-label={t('foryou.card.answerGroup')}
							data-testid="foryou-decision-dock"
							data-docked={docked ? 'true' : 'false'}
							className="sticky -bottom-14 z-10 -mx-[22px] border-t border-border bg-card px-[22px] pb-[max(0.25rem,env(safe-area-inset-bottom))] pt-3 transition-[box-shadow,background-color,border-color] duration-150 ease-brand data-[docked=true]:shadow-md dark:data-[docked=true]:border-border-strong dark:data-[docked=true]:bg-popover"
						>
							<DecisionOptions
								variant="row"
								hideTagWhenAlone
								defaultLine={defaultOnSilenceLine(decision)}
								options={options}
								disabledIds={
									postLimit.over > 0 || postLimit.lacksPicture
										? options.filter((o) => isSendingOption(item, o.label)).map((o) => o.id)
										: undefined
								}
								pendingId={pendingId}
								onChoose={(option) => chooseOption(option)}
							/>
						</div>
						{/* Zero-height marker, out of view while the footer is docked. The
						    negative margin cancels the column's gap on both sides of it, so
						    adding it does not push the card's bottom away from the answers
						    whether or not a composer follows. */}
						<div ref={dockSentinelRef} aria-hidden className="h-0 -mb-3" />
					</>
				)}

				{openTheTask && (
					<Button
						asChild
						className="h-auto min-h-12 w-full rounded-xl px-4 py-3 text-[14px] font-bold"
					>
						<Link to="/$workspaceId/objects/$objectId" params={{ workspaceId, objectId }}>
							{t(`foryou.card.openToDecide.${nounKind}`)}
						</Link>
					</Button>
				)}

				{openTheItem && (
					<Button
						asChild
						variant="secondary"
						className="h-auto min-h-12 w-full rounded-xl px-4 py-3 text-[14px] font-bold"
					>
						<Link to="/$workspaceId/objects/$objectId" params={{ workspaceId, objectId }}>
							{t(`foryou.card.openThe.${nounKind}`)}
						</Link>
					</Button>
				)}

				{showComposer && (
					<CardReply
						workspaceId={workspaceId}
						objectId={objectId}
						parentEventId={item.latest_mention?.event_id}
						agentName={sender?.name}
						onSubmitted={onReplied}
					/>
				)}
			</div>
		</CardShell>
	)
}

// The card's message box: the chat composer, answering the comment that raised the card. It does
// what the comment box did here (post under the card's thread, then tell the card it was sent, so
// the card settles into its receipt) and nothing more.
function CardReply({
	workspaceId,
	objectId,
	parentEventId,
	agentName,
	onSubmitted,
}: {
	workspaceId: string
	objectId: string
	parentEventId?: number
	agentName?: string
	onSubmitted: (text: string) => void
}) {
	const { t } = useTranslation('objects')
	const createComment = useCreateComment(workspaceId, objectId)
	const [selection, dispatchSelection] = useReducer(chatSelectionReducer, EMPTY_CHAT_SELECTION)
	const [error, setError] = useState<string | null>(null)

	const send = useCallback(
		async (content: string) => {
			setError(null)
			try {
				await createComment.mutateAsync({
					entity_id: objectId,
					content,
					parent_event_id: parentEventId,
					...(selection.agents.length > 0 ? { mentions: selection.agents } : {}),
					...(selection.files.length > 0
						? { attachment_file_ids: selection.files.map((file) => file.fileId) }
						: {}),
				})
			} catch (err) {
				// The composer keeps the text when this rejects; say why under the box.
				setError(err instanceof Error ? err.message : t('foryou.card.sendFailed'))
				throw err
			}
			dispatchSelection({ type: 'clear_all' })
			onSubmitted(content)
		},
		[createComment, objectId, parentEventId, selection, onSubmitted, t],
	)

	return (
		<Composer
			workspaceId={workspaceId}
			onSend={send}
			disabled={false}
			pending={createComment.isPending}
			surface="pulse-bar"
			placeholder={t('foryou.card.messagePlaceholder', {
				name: agentName ?? t('foryou.card.theAgent'),
			})}
			textareaLabel={t('foryou.card.messagePlaceholder', {
				name: agentName ?? t('foryou.card.theAgent'),
			})}
			selection={selection}
			onDispatchSelection={dispatchSelection}
			onRemoveAgent={(id) => dispatchSelection({ type: 'remove_agent', id })}
			onRemoveObject={(id) => dispatchSelection({ type: 'remove_object', id })}
			onRemoveNotification={(id) => dispatchSelection({ type: 'remove_notification', id })}
			onRemoveFile={(fileId) => dispatchSelection({ type: 'remove_file', fileId })}
			externalError={error}
			onDismissExternalError={() => setError(null)}
		/>
	)
}

// The card's frame: its own border and radius, lifted a little more once it
// is open (mockup's `border` / `radius` / `shadow` switch).
function CardShell({
	expanded,
	shellRef,
	children,
}: {
	expanded: boolean
	shellRef: React.Ref<HTMLDivElement>
	children: React.ReactNode
}) {
	return (
		<div
			ref={shellRef}
			data-testid="foryou-feed-card"
			className={cn(
				// The card is its own container: the sidebar and page padding decide how much
				// room it really has, so the header keys off the card's width, not the window's.
				'@container overflow-clip rounded-[20px] border border-border bg-card',
				expanded ? 'shadow-sm' : 'shadow-xs',
			)}
		>
			{children}
		</div>
	)
}

function sentLine(who?: string): string {
	return who
		? i18n.t('objects:foryou.card.sentTo', { name: who })
		: i18n.t('objects:foryou.card.replySent')
}

// The green strip a settled card collapses to (mockup's `isDone`), minus the
// mockup's Undo — the reply is posted the moment the option is taken or the text
// is sent and the comment API has no delete, so there is nothing honest to take
// back. `label` is the option taken, or the words the reader typed (`multiline`).
/** One optional tap after a Skip or Hold: why. Never required, and given once. */
function ReasonChips({
	workspaceId,
	answerEventId,
}: {
	workspaceId: string
	answerEventId: number
}) {
	const { t } = useTranslation('objects')
	const [given, setGiven] = useState<AnswerReason | null>(null)
	const [failed, setFailed] = useState(false)
	const give = useCallback(
		(reason: AnswerReason) => {
			setFailed(false)
			setGiven(reason)
			api.events.answerReason(workspaceId, answerEventId, reason).catch(() => {
				setGiven(null)
				setFailed(true)
			})
		},
		[workspaceId, answerEventId],
	)
	if (given) {
		return (
			<div
				data-testid="decision-reason-given"
				className="bg-status-done-bg px-4 pb-3 text-[10.5px] text-status-done-text/70"
			>
				{t('foryou.card.noted', { reason: t(`foryou.reason.${given}`) })}
			</div>
		)
	}
	return (
		<div
			data-testid="decision-reason-chips"
			className="flex flex-wrap items-center gap-1.5 bg-status-done-bg px-4 pb-3"
		>
			<span className="text-[10.5px] text-status-done-text/70">
				{failed ? t('foryou.card.whyFailed') : t('foryou.card.whyOptional')}
			</span>
			{ANSWER_REASONS.map((reason) => (
				<button
					key={reason}
					type="button"
					onClick={() => give(reason)}
					className="rounded-full border border-status-done-text/20 px-2 py-0.5 text-[10.5px] font-medium text-status-done-text hover:bg-status-done-text/10"
				>
					{t(`foryou.reason.${reason}`)}
				</button>
			))}
		</div>
	)
}

function Receipt({
	testId,
	label,
	detail,
	multiline = false,
	chat,
}: {
	testId: string
	label: string
	/** The line under the label: what happened to the answer. */
	detail: string
	multiline?: boolean
	/** A reply receipt offers to carry on in a chat, with the typed message already in the box. */
	chat?: {
		workspaceId: string
		agentId: string
		agentName?: string
		object: { id: string; title: string | null; type: string | null }
		text: string
	}
}) {
	const { t } = useTranslation('objects')
	return (
		<div data-testid={testId} className="flex items-center gap-2.5 bg-status-done-bg px-4 py-3">
			<span className="grid size-[19px] shrink-0 place-items-center rounded-full bg-success text-background">
				<Check size={11} aria-hidden />
			</span>
			<div className="min-w-0 flex-1">
				<div
					className={cn(
						'text-[12.5px] font-bold leading-[1.35] text-status-done-text',
						multiline ? 'line-clamp-3 whitespace-pre-wrap break-words' : 'truncate',
					)}
				>
					{label}
				</div>
				<div className="mt-px truncate text-[10.5px] text-status-done-text/70">{detail}</div>
			</div>
			{chat && (
				<Button asChild variant="secondary" size="sm" className="shrink-0 rounded-full">
					<Link
						to="/$workspaceId/chats/new"
						params={{ workspaceId: chat.workspaceId }}
						search={{
							agentId: chat.agentId,
							agentName: chat.agentName,
							objectId: chat.object.id,
							objectTitle: chat.object.title ?? undefined,
							objectType: chat.object.type ?? undefined,
							text: chat.text || undefined,
						}}
					>
						{chat.agentName
							? t('foryou.card.openChatWith', { name: chat.agentName })
							: t('foryou.card.openChat')}
					</Link>
				</Button>
			)}
		</div>
	)
}

// Reading a card out of the feed without answering it. The fixture-driven
// mockup has no per-card dismiss (its cards only leave once decided), but a
// real feed needs one — kept quiet on pointer devices, always reachable on
// touch, per the responsiveness rules.
function MarkReadButton({
	cardKind,
	cardId,
	onMarkRead,
	alwaysVisible = false,
}: {
	cardKind: CardKind
	cardId: string
	onMarkRead: () => void
	/** The open card's header carries it as a plain × (v11); the row keeps it on hover. */
	alwaysVisible?: boolean
}) {
	const { t } = useTranslation('objects')
	return (
		<button
			type="button"
			aria-label={t('foryou.card.markRead')}
			title={t('foryou.card.markRead')}
			onClick={(event) => {
				event.stopPropagation()
				// Emit BEFORE `onMarkRead()` so an API failure in the mutation
				// doesn't lose the intent signal — the analytics contract asks for
				// the gesture, not the confirmed outcome.
				trackForyouCardMarkedRead({ card_kind: cardKind, card_id: cardId })
				onMarkRead()
			}}
			className={cn(
				'grid size-[22px] shrink-0 place-items-center rounded-sm text-muted-foreground hover:bg-secondary hover:text-foreground',
				!alwaysVisible &&
					'can-hover:opacity-0 can-hover:focus-visible:opacity-100 can-hover:group-hover/card:opacity-100',
			)}
		>
			{alwaysVisible ? <X size={13} aria-hidden /> : <Check size={12} aria-hidden />}
		</button>
	)
}

/**
 * "Show timeline history" — the thread behind the card, folded away by
 * default. The events query only runs once the reader opens it, so a feed of
 * expanded cards does not fan out one request per card.
 */
function TimelineHistory({
	workspaceId,
	objectId,
	item,
}: {
	workspaceId: string
	objectId: string
	item: UnreadItem
}) {
	const { t } = useTranslation('objects')
	// 0 = closed, 1 = the newest messages, 2 = the whole thread.
	const [stage, setStage] = useState<0 | 1 | 2>(0)
	const {
		data: events,
		isPending,
		isError,
		error,
		refetch,
	} = useEntityEvents(workspaceId, objectId, { enabled: stage > 0 })
	const { data: actors } = useActors(workspaceId)

	// `useEntityEvents` returns newest-first, which is the order the mockup's
	// history block reads in.
	const comments = useMemo(
		() => (events ?? []).filter((event) => event.action === 'commented'),
		[events],
	)
	const unreadWindow = Math.max(item.unread_count, 1)
	const shown = stage === 2 ? comments : comments.slice(0, unreadWindow)
	const remaining = comments.length - shown.length

	if (stage === 0) {
		return (
			<button
				type="button"
				onClick={() => setStage(1)}
				className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[10.5px] font-semibold text-muted-foreground hover:text-foreground"
			>
				<ChevronDown size={8} aria-hidden className="text-muted-foreground" />
				{t('foryou.card.showHistory')}
			</button>
		)
	}

	return (
		<div className="order-last w-full basis-full">
			<div className="flex flex-col gap-[9px] rounded-xl border border-muted bg-secondary/40 px-[13px] pb-2.5 pt-[11px]">
				<div className="flex items-center gap-2.5">
					<span className="eyebrow shrink-0">{t('foryou.card.onThisItem')}</span>
					<div className="h-px flex-1 bg-muted" />
					<button
						type="button"
						onClick={() => setStage(0)}
						className="shrink-0 text-[10.5px] font-semibold text-muted-foreground hover:text-foreground"
					>
						{t('foryou.card.hide')}
					</button>
				</div>
				{/* A failed fetch must not read as an empty thread — "nothing has been
				    said here" is a claim about the object, not about the request. */}
				{isError ? (
					<QueryStateError
						title={t('foryou.card.timelineFailed')}
						error={error instanceof Error ? error : new Error(t('foryou.brief.unknownError'))}
						onRetry={() => refetch()}
					/>
				) : (
					shown.length === 0 && (
						<p className="text-[11.5px] text-muted-foreground">
							{isPending ? t('shared:state.loading') : t('foryou.card.nothingSaid')}
						</p>
					)
				)}
				{shown.map((event) => (
					<TimelineMessage key={event.id} workspaceId={workspaceId} event={event} actors={actors} />
				))}
				{remaining > 0 && (
					<button
						type="button"
						onClick={() => setStage(2)}
						className="self-start whitespace-nowrap text-[10.5px] font-bold text-muted-foreground hover:text-foreground"
					>
						{t('foryou.card.earlier', { count: remaining })}
					</button>
				)}
			</div>
		</div>
	)
}

function TimelineMessage({
	workspaceId,
	event,
	actors,
}: {
	workspaceId: string
	event: EventResponse
	actors: ActorListItem[] | undefined
}) {
	const { t } = useTranslation('objects')
	const author = actors?.find((actor) => actor.id === event.actorId)
	const content = typeof event.data?.content === 'string' ? event.data.content : ''
	return (
		<div className="flex gap-2">
			<ActorAvatar
				id={event.actorId ?? undefined}
				name={author?.name ?? t('foryou.card.unknown')}
				type={author?.type ?? 'agent'}
				size="sm"
				className="mt-px size-[19px] shrink-0 text-[8px]"
			/>
			<div className="min-w-0 flex-1">
				<div className="flex items-baseline gap-[7px]">
					<span className="text-[11px] font-bold text-foreground">
						{author?.name ?? t('foryou.card.unknown')}
					</span>
					<RelativeTime
						date={event.createdAt}
						compact
						compactDayLimit={7}
						className="font-mono text-[9.5px] font-medium uppercase tabular-nums text-muted-foreground"
					/>
				</div>
				<div className="mt-px line-clamp-3 text-[12px] leading-[1.5] text-pretty text-muted-foreground">
					<MarkdownContent
						content={content}
						size="xs"
						mentionActors={actors}
						linkedCards={outsideChatLinkedCards(workspaceId, 'chips')}
					/>
				</div>
			</div>
		</div>
	)
}
