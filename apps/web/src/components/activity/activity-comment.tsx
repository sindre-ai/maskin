import { outsideChatLinkedCards } from '@/components/chat/linked-object-preview'
import type { TagInputHandle } from '@/components/chat/tag-input'
import { ObjectReference } from '@/components/shared/object-reference'
import { useActor, useActors } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useFiles } from '@/hooks/use-files'
import type { ActorListItem, EventResponse, SessionResponse } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { hasDecision, legacyChipsOf } from '@/lib/comment-decision'
import { Link, useNavigate } from '@tanstack/react-router'
import { ChevronDown, Pencil, Reply } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ActorAvatar } from '../shared/actor-avatar'
import { AgentOutput } from '../shared/agent-output'
import { AiBadge } from '../shared/ai-badge'
import { AttachedFileCard } from '../shared/attached-file-card'
import { RelativeTime } from '../shared/relative-time'
import { ViaChip } from '../shared/via-chip'
import { ViewerTooltip } from '../shared/viewer-tooltip'
import { CommentDecisionBlock } from './comment-decision-block'
import { CommentEditBox } from './comment-edit-box'
import { CommentInput } from './comment-input'
import { CommentTaskList, hasTaskList } from './comment-task-list'
import { MentionSessionCard } from './mention-session-card'

const COMMENT_DISALLOWED_ELEMENTS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']

/** Object ids the composer attached to the comment via `metadata.refs`. */
function readReferencedObjectIds(event: EventResponse): string[] {
	const metadata = event.data?.metadata as Record<string, unknown> | undefined
	const refs = metadata?.refs
	if (!Array.isArray(refs)) return []
	return refs.filter((id): id is string => typeof id === 'string' && id.length > 0)
}

/** Actor ids the author tagged through the picker, stored on the comment as `mentions`. */
function readTaggedActorIds(mentions: unknown): string[] | undefined {
	if (!Array.isArray(mentions)) return undefined
	return mentions.filter((id): id is string => typeof id === 'string')
}

interface ActivityCommentProps {
	event: EventResponse
	replies?: EventResponse[]
	workspaceId: string
	objectId: string
	mentionSessions?: SessionResponse[]
	dividerBeforeReplyId?: number
	divider?: React.ReactNode
	isUnread?: boolean
	// When set, the reply affordance hands the target up to the caller (the For
	// You card, which owns one shared composer and shows a "Replying to <name>"
	// banner — mockup 446–448) instead of opening this comment's own inline
	// composer.
	onReplyTo?: (event: EventResponse, authorName: string) => void
	// Root messages with replies collapse behind a "N replies · <note>" toggle
	// (mockup 369). Off by default so the object-detail feed keeps showing the
	// whole thread inline.
	collapsibleReplies?: boolean
	// Reading of the row itself — see CommentVariant.
	variant?: CommentVariant
	// The comment a `?comment=` link points at. A collapsed thread opens when
	// the target is one of its replies, so the jump has a node to land on.
	focusEventId?: number
}

/**
 * `plain` is the feed reading — avatar, name, time, text on the page surface.
 * `bubble` is the object-detail timeline reading (mockup 1236–1243): a 30px
 * avatar ringed in the page colour so it sits over the timeline rail, and the
 * message body in a muted rounded card with the name and time inside it.
 */
export type CommentVariant = 'plain' | 'bubble'

interface CommentRowProps {
	event: EventResponse
	actors: ActorListItem[]
	workspaceId: string
	objectId: string
	onReply?: (authorName: string, trigger: HTMLElement) => void
	isUnread?: boolean
	isDecisionPoint?: boolean
	variant?: CommentVariant
	/** Rendered under the message text — inside the bubble when bubbled, so the
	 *  thread toggle reads as part of the message. */
	footer?: React.ReactNode
}

function CommentRow({
	event,
	actors,
	workspaceId,
	objectId,
	onReply,
	isUnread,
	isDecisionPoint,
	variant = 'plain',
	footer,
}: CommentRowProps) {
	const { t } = useTranslation('objects')
	const isBubble = variant === 'bubble'
	const canWrite = useCanWrite()
	const [editing, setEditing] = useState(false)
	const { data: actor } = useActor(event.actorId)
	const content = (event.data?.content as string) ?? ''
	const attachmentFileIds = (event.data?.attachmentFileIds as string[] | undefined) ?? []
	// Scope the lookup to exactly the ids this comment references. An unfiltered
	// useFiles(workspaceId) resolves against the 50 newest workspace files
	// (apps/dev/src/routes/files.ts), so every attachment older than that window
	// silently rendered as nothing at all.
	const { data: attachedFiles, isPending: attachmentsPending } = useFiles(workspaceId, {
		ids: attachmentFileIds,
	})
	const navigate = useNavigate()

	const openPerson = (actorId: string) =>
		navigate({ to: '/$workspaceId/people/$actorId', params: { workspaceId, actorId } })

	const handleMentionClick = (mentioned: ActorListItem) => {
		if (mentioned.type === 'agent') {
			navigate({
				to: '/$workspaceId/agents/$agentId',
				params: { workspaceId, agentId: mentioned.id },
			})
		} else {
			openPerson(mentioned.id)
		}
	}

	const isAgent = actor?.type === 'agent'
	// Only the author can change a comment's words, and a decision card's buttons are fixed.
	const canEdit =
		canWrite && !isDecisionPoint && !!content && event.actorId === getStoredActor()?.id
	const wasEdited = typeof event.data?.editedAt === 'string'
	const referencedObjectIds = readReferencedObjectIds(event)
	const legacyChips = legacyChipsOf(event)
	// Memoised on the stored list: a fresh array each render would rebuild the markdown
	// component map and remount everything in the message.
	const storedMentions = event.data?.mentions
	const taggedActorIds = useMemo(() => readTaggedActorIds(storedMentions), [storedMentions])

	const avatarClass = isBubble
		? 'size-[30px] border-[3px] border-background text-[11px]'
		: undefined

	const avatarEl = actor ? (
		isAgent ? (
			<Link
				to="/$workspaceId/agents/$agentId"
				params={{ workspaceId, agentId: actor.id }}
				aria-hidden="true"
				tabIndex={-1}
			>
				<ActorAvatar name={actor.name} type={actor.type} size="sm" className={avatarClass} />
			</Link>
		) : (
			<ActorAvatar
				name={actor.name}
				type={actor.type}
				size="sm"
				className={avatarClass}
				onClick={() => openPerson(actor.id)}
			/>
		)
	) : null

	const nameEl = !actor ? (
		<span className="text-sm font-medium text-foreground">
			{t('related.comments.unknownActor')}
		</span>
	) : isAgent ? (
		<span className="inline-flex items-baseline gap-1">
			<Link
				to="/$workspaceId/agents/$agentId"
				params={{ workspaceId, agentId: actor.id }}
				className={cn('text-sm font-medium text-primary hover:underline transition-colors')}
			>
				{actor.name}
			</Link>
			<AiBadge />
		</span>
	) : (
		<button
			type="button"
			onClick={() => openPerson(actor.id)}
			className={cn(
				'text-sm font-medium text-foreground cursor-pointer hover:underline transition-colors',
			)}
		>
			{actor.name}
		</button>
	)
	// A person's comment an outside tool wrote for them (agents speak for themselves).
	const viaEl = actor && !isAgent ? <ViaChip via={event.data?.via} className="ml-1" /> : null

	return (
		<>
			<div
				data-comment-id={event.id}
				className={cn(
					'relative flex items-start scroll-mt-16 rounded-md transition-colors',
					// Mockup 1281–1284: 24px avatar, 10px gutter, 2px of vertical air —
					// the timeline is read as a stream, so rows sit close together.
					// No right bleed: a -mx-1 row sticks out 4px past the column and the page
					// scrolls sideways on a phone.
					isBubble ? 'z-[1] gap-2.5 py-0.5' : '-ml-1 gap-2 pl-1 py-1 hover:bg-secondary/50',
					isDecisionPoint && !isBubble && 'pl-3',
				)}
			>
				{isDecisionPoint && !isBubble && (
					<span
						aria-hidden
						className="absolute left-1 top-2 bottom-2 w-0.5 rounded-full bg-primary"
					/>
				)}
				<div className="relative shrink-0">
					{avatarEl}
					{isUnread && (
						<span
							aria-label={t('related.comments.unread')}
							className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-primary ring-1 ring-background"
						/>
					)}
				</div>
				<div
					className={cn(
						'flex-1 min-w-0',
						isBubble && 'rounded-[11px] bg-muted/60 px-2.5 py-1.5 text-[12.5px] leading-[1.5]',
					)}
				>
					{/* Bubbled, the name and time run inline with the message so a
					    long history stays on one screen (mockup 1285). */}
					{isBubble ? (
						<>
							{nameEl}
							{viaEl}
							<RelativeTime
								date={event.createdAt}
								className="mx-1.5 font-mono text-[10px] tabular-nums text-border-strong"
							/>
							{isDecisionPoint && (
								<span className="mr-1.5 rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-medium leading-none text-accent-foreground">
									{t('related.comments.needsYou')}
								</span>
							)}
						</>
					) : (
						<div className="flex items-baseline gap-2">
							<div className="min-w-0 flex flex-1 items-baseline gap-1.5 flex-wrap">
								{nameEl}
								{viaEl}
								{isDecisionPoint && (
									<span className="text-[10px] font-medium leading-none px-1.5 py-0.5 rounded-full bg-accent text-accent-foreground">
										{t('related.comments.needsYou')}
									</span>
								)}
							</div>
							<RelativeTime
								date={event.createdAt}
								className="text-muted-foreground font-mono tabular-nums shrink-0 w-14 text-right text-xs"
							/>
						</div>
					)}
					{editing ? (
						<CommentEditBox
							workspaceId={workspaceId}
							objectId={objectId}
							eventId={event.id}
							initialContent={content}
							onDone={() => setEditing(false)}
						/>
					) : (
						<AgentOutput
							content={content}
							disallowedElements={COMMENT_DISALLOWED_ELEMENTS}
							mentionActors={actors}
							onMentionClick={handleMentionClick}
							taggedActorIds={taggedActorIds}
							selfActorId={getStoredActor()?.id}
							size="sm"
							className={cn(isBubble ? 'inline [&_p:first-child]:inline [&_p]:my-0' : 'mt-1')}
							renderVisuals
							linkedCards={outsideChatLinkedCards(workspaceId, 'full')}
						/>
					)}
					{wasEdited && !editing && (
						<span className="ml-1.5 text-[10.5px] text-muted-foreground">
							{t('related.comments.edited')}
						</span>
					)}

					{footer && <div>{footer}</div>}
					{/* Objects the author attached from the composer, as real
					    references (mockup `refList`). */}
					{referencedObjectIds.length > 0 && (
						<div className="mt-2 flex flex-wrap gap-1.5">
							{referencedObjectIds.map((refId) => (
								<ObjectReference
									key={refId}
									objectId={refId}
									workspaceId={workspaceId}
									variant="inline"
									className="text-xs"
								/>
							))}
						</div>
					)}
					{hasTaskList(event) && <CommentTaskList event={event} workspaceId={workspaceId} />}
					{/* Options from a comment written before `decision` replaced
					    `metadata.chips`. They never lived in the comment's own text, so
					    without this the reader sees a question with its choices missing.
					    Text, not buttons: the mechanism is gone and these are not a
					    decision — the reader answers in the composer below. */}
					{legacyChips.length > 0 && (
						<p className="text-muted-foreground mt-1.5 text-xs">
							{t('sweep.activity.optionsOffered', {
								ns: 'leftovers',
								options: legacyChips.join(' · '),
							})}
						</p>
					)}
					{attachmentFileIds.length > 0 && (
						<ul className="mt-1.5 space-y-1">
							{attachmentFileIds.map((fileId) => {
								const file = attachedFiles?.find((f) => f.id === fileId)
								// Still loading: render nothing rather than flash "unavailable".
								if (!file) {
									if (attachmentsPending) return null
									// Resolved and absent — the file was deleted or is not visible
									// to this actor. Say so instead of dropping the attachment.
									return (
										<li key={fileId} className="text-muted-foreground text-xs italic">
											{t('sweep.activity.attachmentUnavailable', { ns: 'leftovers' })}
										</li>
									)
								}
								return (
									<li key={fileId}>
										<AttachedFileCard workspaceId={workspaceId} file={file} />
									</li>
								)
							})}
						</ul>
					)}
				</div>
				{canEdit && !editing && (
					<button
						type="button"
						onClick={() => setEditing(true)}
						aria-label={t('related.comments.edit')}
						className="inline-flex self-end shrink-0 opacity-100 can-hover:opacity-0 can-hover:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity text-muted-foreground hover:text-foreground p-1 -my-1"
					>
						<Pencil size={13} />
					</button>
				)}
				{onReply && (
					<ViewerTooltip className="inline-flex self-end shrink-0">
						<button
							type="button"
							onClick={(e) =>
								onReply(actor?.name ?? t('related.comments.thisMessage'), e.currentTarget)
							}
							aria-label={t('related.comments.reply')}
							disabled={!canWrite}
							/* Always visible on touch (no hover capability); fades behind hover/focus on mouse devices. */
							className="opacity-100 can-hover:opacity-0 can-hover:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity text-muted-foreground hover:text-foreground shrink-0 p-1 -my-1 -ml-1 disabled:cursor-not-allowed disabled:opacity-50"
						>
							<Reply size={14} />
						</button>
					</ViewerTooltip>
				)}
			</div>
		</>
	)
}

export function ActivityComment({
	event,
	replies = [],
	workspaceId,
	objectId,
	mentionSessions = [],
	dividerBeforeReplyId,
	divider,
	isUnread,
	onReplyTo,
	collapsibleReplies,
	variant = 'plain',
	focusEventId,
}: ActivityCommentProps) {
	const { t } = useTranslation('objects')
	const { data: actors } = useActors(workspaceId)
	const [showReplyInput, setShowReplyInput] = useState(false)
	// The Reply button that opened the box, so closing it can hand focus back there.
	const replyTriggerRef = useRef<HTMLElement | null>(null)
	const replyInputRef = useRef<TagInputHandle>(null)
	const hasReplies = replies.length > 0
	const actorList = actors ?? []
	const isDecisionPoint = hasDecision(event)
	// Collapsed by default when the caller opts in — the toggle carries the
	// count and a note naming who spoke last, both read off the replies
	// themselves (mockup 369).
	const [repliesOpen, setRepliesOpen] = useState(false)
	const focusInReplies = focusEventId !== undefined && replies.some((r) => r.id === focusEventId)
	const collapsed = !!collapsibleReplies && hasReplies && !repliesOpen && !focusInReplies
	const lastReply = replies[replies.length - 1]
	const lastReplyAuthor = actorList.find((a) => a.id === lastReply?.actorId)?.name
	const threadNote = lastReplyAuthor
		? t('related.comments.lastFrom', { name: lastReplyAuthor })
		: null

	const handleReply = (authorName: string, trigger?: HTMLElement) => {
		if (onReplyTo) {
			onReplyTo(event, authorName)
			return
		}
		replyTriggerRef.current = trigger ?? null
		// Already open: the box does not remount, so move the caret into it directly.
		if (showReplyInput) replyInputRef.current?.focus()
		else setShowReplyInput(true)
	}

	const closeReplyInput = () => {
		setShowReplyInput(false)
		const trigger = replyTriggerRef.current
		if (trigger?.isConnected) trigger.focus()
	}

	const isBubble = variant === 'bubble'

	// Mockup 1288: the thread toggle is a pill inside the message, carrying just
	// the count. The plain reading keeps the "last from <name>" note, which the
	// feed has room for.
	const threadToggle = collapsed ? (
		<button
			type="button"
			onClick={() => setRepliesOpen(true)}
			aria-expanded={false}
			className={cn(
				'mt-1.5 inline-flex items-center gap-2 text-left',
				isBubble
					? 'rounded-full border border-border bg-background px-[11px] py-1 transition-colors hover:border-brand-subtle'
					: 'ml-7 gap-1.5',
			)}
		>
			<span
				className={cn(
					'text-[11px] font-semibold',
					isBubble ? 'text-brand' : 'text-muted-foreground hover:text-foreground',
				)}
			>
				{t('related.comments.replies', { count: replies.length })}
			</span>
			{threadNote && !isBubble && (
				<span className="text-[10.5px] text-muted-foreground">· {threadNote}</span>
			)}
			<ChevronDown size={11} className="text-muted-foreground" aria-hidden />
		</button>
	) : null

	// The ask's own options, under the message that raised them. The timeline
	// marks a decision comment as needing the reader, so it has to be answerable
	// here too — badging a call and then sending the reader elsewhere to make it
	// is the state this replaced.
	const decisionBlock = isDecisionPoint ? (
		<CommentDecisionBlock
			event={event}
			workspaceId={workspaceId}
			objectId={objectId}
			replies={replies}
		/>
	) : null
	const rowFooter =
		decisionBlock || (isBubble && threadToggle) ? (
			<>
				{decisionBlock}
				{isBubble ? threadToggle : null}
			</>
		) : undefined

	return (
		<div id={`comment-${event.id}`} className="group">
			<CommentRow
				event={event}
				actors={actorList}
				workspaceId={workspaceId}
				objectId={objectId}
				onReply={hasReplies && !onReplyTo ? undefined : handleReply}
				isUnread={isUnread}
				isDecisionPoint={isDecisionPoint}
				variant={variant}
				footer={rowFooter}
			/>

			{mentionSessions.length > 0 && (
				<div className={cn('mt-1 space-y-1', isBubble ? 'ml-[41px]' : 'ml-7')}>
					{mentionSessions.map((session) => (
						<MentionSessionCard key={session.id} session={session} workspaceId={workspaceId} />
					))}
				</div>
			)}

			{!isBubble && threadToggle}

			{hasReplies && !collapsed && (
				<div className={cn('space-y-1.5', variant === 'bubble' ? 'ml-[41px]' : 'ml-7')}>
					{replies.map((reply, idx) => (
						<div key={reply.id} id={`comment-${reply.id}`}>
							{divider && dividerBeforeReplyId === reply.id && divider}
							<CommentRow
								event={reply}
								actors={actorList}
								workspaceId={workspaceId}
								objectId={objectId}
								onReply={idx === replies.length - 1 ? handleReply : undefined}
								isDecisionPoint={hasDecision(reply)}
								variant={variant}
								footer={
									// The server stores every reply against the thread root, so an
									// answer to this ask is a later reply in the same thread. Replies
									// before it cannot have answered it.
									hasDecision(reply) ? (
										<CommentDecisionBlock
											event={reply}
											workspaceId={workspaceId}
											objectId={objectId}
											replies={replies.slice(idx + 1)}
										/>
									) : undefined
								}
							/>
						</div>
					))}
				</div>
			)}

			{showReplyInput && (
				<div className="ml-7 mt-2">
					<CommentInput
						workspaceId={workspaceId}
						objectId={objectId}
						parentEventId={event.id}
						focusRef={replyInputRef}
						autoFocus
						onCancel={closeReplyInput}
					/>
				</div>
			)}
		</div>
	)
}
