import { MentionTextarea, ToRow } from '@/components/files/round-to-row'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { EmptyState } from '@/components/shared/empty-state'
import { RelativeTime } from '@/components/shared/relative-time'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useActors } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import type { ActorListItem, FileCommentDto } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import type { FileCommentDraft } from '@/lib/file-comments-context'
import { summarizeOpenComments } from '@/lib/file-review-summary'
import { textCommentCardId } from '@/lib/text-comments-context'
import {
	type AttachingObject,
	type PickedAgent,
	type ProvenanceResolution,
	planRound,
	receiverOf,
} from '@/lib/viewer-provenance'
import type { DesignMark } from '@maskin/shared'
import { Check } from 'lucide-react'
import { useMemo, useState } from 'react'

// The review panel — 344px fixed-width right rail, per spec §Solution sketch.
// Owns:
// - Filter (Open / Resolved / All) driven by resolvedAt.
// - Grouping by `page` (spec: "Comments grouped under the page they sit on").
// - Threading via `parentId`. Panel-only per no-gos (no inline-on-stage reply).
// - Per-comment resolve via a PATCH mutation the parent hook exposes.
// - Draft cards for as-yet-unsent client drafts (from FileCommentsProvider).
// - Send-round foot, with a locked "Sent · driver-name" state after send.
//   Send is final: no reversal affordance, no timer, no cancel button. Sebk
//   locked this 2026-09-07; the send-flow grep test pins the invariant to
//   the tree so a later slip can't reintroduce it.

export type ReviewFilter = 'open' | 'resolved' | 'all'

export type ReviewPanelLayout = 'inline' | 'sheet'

export interface ReviewPanelProps {
	fileId: string
	workspaceId: string
	comments: FileCommentDto[]
	drafts: FileCommentDraft[]
	filter: ReviewFilter
	onFilterChange: (next: ReviewFilter) => void
	provenance: ProvenanceResolution
	// The route builds this so the panel doesn't have to re-resolve provenance
	// or re-fetch actors — the `useAttachingObjects` hook already ran upstream.
	sendState: {
		phase: 'idle' | 'sending' | 'sent'
		// After a successful send the panel foot names the driver in the lock.
		lockedDriverName: string | null
		lockedDriverType: 'human' | 'agent' | null
		// Set when a send failed before the round went out. The changes stay in the list.
		error?: string | null
	}
	// Design mode: id of the mockup page on screen, so its group comes first. Absent otherwise.
	currentDesignPageId?: string | null
	// Design mode: ids of mockup pages that no longer exist (their items group under "Page not
	// found"), and ids of items whose element is gone from the page they were made on.
	missingDesignPageIds?: ReadonlySet<string>
	missingDesignElementIds?: ReadonlySet<string>
	// Callbacks
	onSendRound: (targetObjectId: string) => void
	// Picks where the round goes when the file has more than one place for it.
	onSelectTarget?: (targetId: string | null) => void
	// The agent the reviewer picked in the To row (or with @ in a comment), instead of the default
	// receiver. Null until they pick one.
	toPick?: PickedAgent | null
	onPickTo?: (agent: PickedAgent) => void
	onUpdateDraftBody: (tempId: string, body: string) => void
	onRemoveDraft: (tempId: string) => void
	onPostDraft: (draft: FileCommentDraft) => void
	onResolveComment: (comment: FileCommentDto) => void
	onReopenComment: (comment: FileCommentDto) => void
	// When set, the panel filters to comments carrying this roundId (spec:
	// "?round=<id>&panel=open opens the viewer with the review panel filtered
	// to that round").
	roundFilter: string | null
	onClearRoundFilter: () => void
	// Slice 4: the route swaps this between 'inline' (lg+ desktop rail) and
	// 'sheet' (below lg — panel lives inside a Radix Sheet as either a right
	// drawer at md-lg or a bottom sheet at base). The panel drops its fixed
	// 344px width and left border in sheet mode so the sheet primitive owns
	// framing.
	layout?: ReviewPanelLayout
	// Comments on selected text. `textMode` is true when the file opens in the
	// document editor, where comments are made by selecting text; it only
	// changes the empty-state line. The active id is the comment whose card is
	// open, the orphaned ids are the ones whose quote no longer matches the text.
	textMode?: boolean
	activeCommentId?: string | null
	orphanedIds?: ReadonlySet<string>
	onActivateComment?: (id: string, options?: { focus?: boolean }) => void
}

const FILTER_LABELS: Record<ReviewFilter, string> = {
	open: 'Open',
	resolved: 'Resolved',
	all: 'All',
}

export function ReviewPanel(props: ReviewPanelProps) {
	const {
		fileId,
		workspaceId,
		comments,
		drafts,
		filter,
		onFilterChange,
		provenance,
		sendState,
		currentDesignPageId,
		missingDesignPageIds,
		missingDesignElementIds,
		onSendRound,
		onSelectTarget,
		toPick = null,
		onPickTo,
		onUpdateDraftBody,
		onRemoveDraft,
		onPostDraft,
		onResolveComment,
		onReopenComment,
		roundFilter,
		onClearRoundFilter,
		layout = 'inline',
		textMode = false,
		activeCommentId = null,
		orphanedIds,
		onActivateComment,
	} = props

	const { data: actors } = useActors(workspaceId, { enabled: true })
	const actorsById = useMemo(() => {
		const map = new Map<string, ActorListItem>()
		for (const a of actors ?? []) map.set(a.id, a)
		return map
	}, [actors])

	// The people the file already involves, for the picker's "In this conversation" group: the
	// drivers of the items and flows it can go to, and the agent that wrote it.
	const participantIds = useMemo(() => {
		const ids = new Set<string>()
		for (const r of provenance.receivers ?? []) if (r.driverId) ids.add(r.driverId)
		if (provenance.defaultTarget?.driverId) ids.add(provenance.defaultTarget.driverId)
		return [...ids]
	}, [provenance])
	const selfActorId = getStoredActor()?.id ?? null
	const mention = useMemo<DraftMention | undefined>(
		() =>
			textMode || !onPickTo
				? undefined
				: { workspaceId, selfActorId, participantIds, onPickAgent: onPickTo },
		[textMode, onPickTo, workspaceId, selfActorId, participantIds],
	)

	const { open, resolved } = useMemo(() => {
		let openCount = 0
		let resolvedCount = 0
		for (const c of comments) {
			if (c.resolvedAt) resolvedCount++
			else openCount++
		}
		return { open: openCount, resolved: resolvedCount }
	}, [comments])

	// Comments inside the active round (all comments when no round filter is
	// set). The empty-state copy reads from this so it describes what the user
	// is actually looking at.
	const roundComments = useMemo(
		() => (roundFilter ? comments.filter((c) => c.roundId === roundFilter) : comments),
		[comments, roundFilter],
	)

	const filtered = useMemo(() => {
		let subset = roundComments
		if (filter === 'open') subset = subset.filter((c) => !c.resolvedAt)
		else if (filter === 'resolved') subset = subset.filter((c) => c.resolvedAt)
		return subset
	}, [roundComments, filter])

	// Comments on selected text sit together under "In text", ahead of the
	// pinned ones. Replies stay with the comment they answer.
	const { textGroup, pinned } = useMemo(() => splitTextComments(filtered), [filtered])

	// Group by page — comments carrying `page: null` (unpaged files, or legacy
	// pins that lost their page during migration) get their own "No page" bucket
	// pinned at the end.
	const groups = useMemo(() => {
		const byPage = groupByPage(pinned, currentDesignPageId, missingDesignPageIds)
		return textGroup ? [textGroup, ...byPage] : byPage
	}, [pinned, textGroup, currentDesignPageId, missingDesignPageIds])

	const emptyCopy = emptyStateCopy(filter, roundComments.length, roundFilter !== null, textMode)

	const draftsForFile = useMemo(() => drafts.filter((d) => d.fileId === fileId), [drafts, fileId])

	// Slice 4 viewer states, wired as data-attrs on the outermost node so
	// rendered tests can assert them without depending on inner content.
	// - archived-parent: attaching object is archived (provenance variant 5 or 6).
	// - draft-in-progress: at least one unsent draft on this file.
	// - post-send: send-round has completed and the foot is locked.
	// Priority for `data-viewer-state`: post-send > archived-parent > draft-in-progress > default.
	const viewerState: 'post-send' | 'archived-parent' | 'draft-in-progress' | 'default' =
		sendState.phase === 'sent'
			? 'post-send'
			: provenance.variant === 'archived' || provenance.variant === 'orphaned'
				? 'archived-parent'
				: draftsForFile.length > 0
					? 'draft-in-progress'
					: 'default'

	// Filter-empty state, used to differentiate "you have no comments at all"
	// (default empty) from "the resolved filter is on but nothing is resolved"
	// (Slice 4's resolved-only-zero state — spec §Viewer states).
	const filterEmpty: 'resolved-only-zero' | 'open-only-zero' | 'default' =
		filtered.length === 0 && draftsForFile.length === 0 && comments.length > 0
			? filter === 'resolved'
				? 'resolved-only-zero'
				: filter === 'open'
					? 'open-only-zero'
					: 'default'
			: 'default'

	return (
		<aside
			data-review-panel
			data-viewer-state={viewerState}
			data-filter-state={filterEmpty}
			data-layout={layout}
			// Layout switch (Slice 4):
			// - `inline` (lg+ desktop): fixed 344px right rail with a left border.
			//   This is the shape the spec calls out at >1200px + the 900-1200
			//   band that keeps the rail but drops the thumbnail column.
			// - `sheet` (below lg): the panel is embedded inside a Radix Sheet
			//   in the route — the sheet primitive owns framing (border, radius,
			//   drop shadow) so the aside itself goes edge-to-edge with no left
			//   border and drops the fixed width in favour of the sheet's own
			//   sizing (344px right-drawer at 600-900, full-width bottom-sheet
			//   at ≤600).
			className={cn(
				'flex h-full flex-col bg-card',
				layout === 'inline' ? 'w-[344px] flex-shrink-0 border-l' : 'min-h-0 w-full',
			)}
			aria-label="Review panel"
		>
			<PanelHeader
				filter={filter}
				onFilterChange={onFilterChange}
				open={open}
				resolved={resolved}
				total={comments.length}
				summary={summarizeOpenComments(comments)}
				roundFilter={roundFilter}
				onClearRoundFilter={onClearRoundFilter}
			/>
			<div className="min-h-0 flex-1 overflow-y-auto">
				{filtered.length === 0 && draftsForFile.length === 0 ? (
					<div className="p-6" data-testid="review-panel-empty">
						<EmptyState title={emptyCopy.title} description={emptyCopy.description} />
					</div>
				) : (
					<>
						{groups.map((group) => (
							<PageGroup
								key={group.key}
								group={group}
								actorsById={actorsById}
								onResolve={onResolveComment}
								onReopen={onReopenComment}
								activeId={activeCommentId}
								orphanedIds={orphanedIds}
								missingElementIds={missingDesignElementIds}
								onActivate={onActivateComment}
							/>
						))}
						{draftsForFile.length > 0 && (
							<DraftGroup
								drafts={draftsForFile}
								activeId={activeCommentId}
								orphanedIds={orphanedIds}
								missingElementIds={missingDesignElementIds}
								onActivate={onActivateComment}
								onUpdateDraftBody={onUpdateDraftBody}
								onRemoveDraft={onRemoveDraft}
								onPostDraft={onPostDraft}
								mention={mention}
							/>
						)}
					</>
				)}
			</div>
			{/* Text comments are not handed to an agent in this bet, so the document
			    editor has no Send round foot (its Sent state would imply they are). */}
			{!textMode && (
				<PanelFoot
					unsentCount={draftsForFile.length + comments.filter((c) => c.roundId === null).length}
					provenance={provenance}
					sendState={sendState}
					onSendRound={onSendRound}
					onSelectTarget={onSelectTarget}
					actorsById={actorsById}
					workspaceId={workspaceId}
					toPick={toPick}
					onPickTo={onPickTo}
					participantIds={participantIds}
				/>
			)}
		</aside>
	)
}

function PanelHeader({
	filter,
	onFilterChange,
	open,
	resolved,
	total,
	summary,
	roundFilter,
	onClearRoundFilter,
}: {
	filter: ReviewFilter
	onFilterChange: (next: ReviewFilter) => void
	open: number
	resolved: number
	total: number
	summary: string
	roundFilter: string | null
	onClearRoundFilter: () => void
}) {
	const counts: Record<ReviewFilter, number> = { open, resolved, all: total }
	return (
		<div className="flex flex-col gap-2 border-b p-3">
			<div className="flex flex-col gap-0.5">
				<span className="eyebrow">Review</span>
				<span className="text-sm font-semibold text-foreground" data-testid="panel-summary">
					{summary}
				</span>
			</div>
			<div className="flex items-center gap-1" role="tablist" aria-label="Review filter">
				{(Object.keys(FILTER_LABELS) as ReviewFilter[]).map((key) => (
					<button
						type="button"
						role="tab"
						aria-selected={filter === key}
						key={key}
						onClick={() => onFilterChange(key)}
						className={cn(
							'flex-1 rounded-md px-2 py-1 text-xs font-medium transition-colors',
							filter === key
								? 'bg-primary text-primary-foreground'
								: 'text-muted-foreground hover:bg-muted',
						)}
					>
						{FILTER_LABELS[key]} <span className="tabular-nums opacity-70">{counts[key]}</span>
					</button>
				))}
			</div>
			{roundFilter && (
				<div className="flex items-center gap-2 rounded-md bg-muted px-2 py-1 text-xs">
					<span className="text-muted-foreground">Round filter active</span>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="ml-auto h-6 px-2 text-xs max-md:h-11"
						onClick={onClearRoundFilter}
					>
						Clear
					</Button>
				</div>
			)}
		</div>
	)
}

interface PageGroupData {
	key: string
	pageLabel: string
	comments: FileCommentDto[]
	// The mockup page on screen.
	current?: boolean
}

// The text group is the one group that is not a page: comments anchored to a
// passage, with their replies. Null when there are none.
function splitTextComments(comments: FileCommentDto[]): {
	textGroup: PageGroupData | null
	pinned: FileCommentDto[]
} {
	const textRoots = new Set(comments.filter((c) => c.textAnchor && !c.parentId).map((c) => c.id))
	const inText = comments.filter(
		(c) => textRoots.has(c.id) || (c.parentId && textRoots.has(c.parentId)),
	)
	if (inText.length === 0) return { textGroup: null, pinned: comments }
	const inTextIds = new Set(inText.map((c) => c.id))
	return {
		textGroup: { key: '__text', pageLabel: 'In text', comments: inText },
		pinned: comments.filter((c) => !inTextIds.has(c.id)),
	}
}

// Items whose mockup page was renamed or removed stay visible in one group of their own.
const PAGE_MISSING_KEY = '__pagemissing'

function groupByPage(
	comments: FileCommentDto[],
	currentDesignPageId?: string | null,
	missingDesignPageIds?: ReadonlySet<string>,
): PageGroupData[] {
	const byPage = new Map<string, FileCommentDto[]>()
	// Marks made in design mode group under the mockup page they were made on, headed by the
	// page's own name. Their keys start with "design:" so they never mix with numeric pages.
	const designNames = new Map<string, string>()
	for (const c of comments) {
		const mark = c.designMark
		if (
			mark?.pageId &&
			missingDesignPageIds?.has(mark.pageId) &&
			mark.pageId !== currentDesignPageId
		) {
			const arr = byPage.get(PAGE_MISSING_KEY)
			if (arr) arr.push(c)
			else byPage.set(PAGE_MISSING_KEY, [c])
			continue
		}
		if (mark?.pageId) {
			const key = `design:${mark.pageId}`
			designNames.set(key, mark.pageName || mark.pageId)
			const arr = byPage.get(key)
			if (arr) arr.push(c)
			else byPage.set(key, [c])
			continue
		}
		const key = c.page === null ? '__nopage' : String(c.page)
		const arr = byPage.get(key)
		if (arr) arr.push(c)
		else byPage.set(key, [c])
	}
	const groups: PageGroupData[] = []
	// Numeric pages first, ascending, then the no-page bucket.
	for (const [key, list] of byPage.entries()) {
		if (key === '__nopage' || key === PAGE_MISSING_KEY || key.startsWith('design:')) continue
		groups.push({
			key,
			pageLabel: `Page ${Number(key) + 1}`,
			comments: list,
		})
	}
	groups.sort((a, b) => Number(a.key) - Number(b.key))
	// Mockup pages next, the page on screen first.
	const design: PageGroupData[] = []
	for (const [key, list] of byPage.entries()) {
		if (!key.startsWith('design:')) continue
		design.push({
			key,
			pageLabel: designNames.get(key) ?? 'Page',
			comments: list,
			current: currentDesignPageId != null && key === `design:${currentDesignPageId}`,
		})
	}
	design.sort(
		(a, b) =>
			Number(b.key === `design:${currentDesignPageId}`) -
			Number(a.key === `design:${currentDesignPageId}`),
	)
	groups.unshift(...design)
	const missing = byPage.get(PAGE_MISSING_KEY)
	if (missing)
		groups.splice(design.length, 0, {
			key: PAGE_MISSING_KEY,
			pageLabel: 'Page not found',
			comments: missing,
		})
	if (byPage.has('__nopage')) {
		groups.push({
			key: '__nopage',
			pageLabel: 'No page',
			// biome-ignore lint/style/noNonNullAssertion: guarded by the has() check
			comments: byPage.get('__nopage')!,
		})
	}
	return groups
}

function PageGroup({
	group,
	actorsById,
	onResolve,
	onReopen,
	activeId,
	orphanedIds,
	missingElementIds,
	onActivate,
}: {
	group: PageGroupData
	actorsById: Map<string, ActorListItem>
	onResolve: (c: FileCommentDto) => void
	onReopen: (c: FileCommentDto) => void
	activeId: string | null
	orphanedIds?: ReadonlySet<string>
	missingElementIds?: ReadonlySet<string>
	onActivate?: (id: string, options?: { focus?: boolean }) => void
}) {
	// Thread rendering: any comment with `parentId === null` is a root; its
	// replies are children (recursively). We flatten only one level here — the
	// panel-only threading in the spec allows nested threads but the UI in
	// this slice is a single reply depth, matching the mockups.
	const roots = group.comments.filter((c) => c.parentId === null)
	const repliesByParent = new Map<string, FileCommentDto[]>()
	for (const c of group.comments) {
		if (!c.parentId) continue
		const arr = repliesByParent.get(c.parentId)
		if (arr) arr.push(c)
		else repliesByParent.set(c.parentId, [c])
	}
	return (
		<div className="border-b last:border-b-0">
			<div className="sticky top-0 z-10 flex items-center justify-between border-b bg-card px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
				<div className="flex min-w-0 items-center gap-2">
					<span className="truncate">{group.pageLabel}</span>
					{group.current && (
						<span
							className="rounded-sm bg-secondary px-1.5 py-0.5 text-[9px] font-medium text-secondary-foreground"
							data-testid="current-page-label"
						>
							Current page
						</span>
					)}
				</div>
				<span className="tabular-nums">{group.comments.length}</span>
			</div>
			<ul className="flex flex-col gap-0">
				{roots.map((root) => (
					<li key={root.id} className="border-b last:border-b-0">
						<CommentCard
							comment={root}
							actorsById={actorsById}
							onResolve={onResolve}
							onReopen={onReopen}
							active={activeId === root.id}
							orphaned={orphanedIds?.has(root.id) ?? false}
							elementMissing={missingElementIds?.has(root.id) ?? false}
							onActivate={onActivate}
						/>
						{(repliesByParent.get(root.id) ?? []).map((reply) => (
							<div key={reply.id} className="pl-8">
								<CommentCard
									comment={reply}
									actorsById={actorsById}
									isReply
									onResolve={onResolve}
									onReopen={onReopen}
								/>
							</div>
						))}
					</li>
				))}
			</ul>
		</div>
	)
}

function CommentCard({
	comment,
	actorsById,
	isReply,
	onResolve,
	onReopen,
	active,
	orphaned,
	elementMissing,
	onActivate,
}: {
	comment: FileCommentDto
	actorsById: Map<string, ActorListItem>
	isReply?: boolean
	onResolve: (c: FileCommentDto) => void
	onReopen: (c: FileCommentDto) => void
	active?: boolean
	orphaned?: boolean
	elementMissing?: boolean
	onActivate?: (id: string, options?: { focus?: boolean }) => void
}) {
	const author = actorsById.get(comment.authorId)
	const resolvedActor = comment.resolvedBy ? actorsById.get(comment.resolvedBy) : null
	const isResolved = Boolean(comment.resolvedAt)
	const canWrite = useCanWrite()

	const textAnchor = comment.textAnchor ?? null
	// A mark made in design mode: its card is the way back to the page and element it was made on.
	const designMark =
		!textAnchor && !isReply && comment.selector ? (comment.designMark ?? null) : null

	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: a click on the card supplements the quote button, which is the keyboard way to the same highlight
		<article
			id={textCommentCardId(comment.id)}
			data-comment-card
			data-comment-id={comment.id}
			data-resolved={isResolved || undefined}
			data-reply={isReply || undefined}
			data-active={active || undefined}
			data-orphaned={orphaned || undefined}
			className={cn(
				'group flex flex-col gap-1.5 px-3 py-2 text-xs',
				isResolved && 'text-muted-foreground',
				active && 'bg-brand-subtle',
			)}
			onClick={
				((textAnchor && !orphaned) || designMark) && onActivate
					? (event) => {
							if ((event.target as HTMLElement).closest('button, a')) return
							onActivate(comment.id)
						}
					: undefined
			}
		>
			<header className="flex items-center gap-2">
				<ActorAvatar
					id={author?.id}
					name={author?.name ?? 'Unknown'}
					type={author?.type ?? 'human'}
					size="sm"
				/>
				<span className="font-medium text-foreground">{author?.name ?? 'Unknown'}</span>
				<RelativeTime
					date={comment.createdAt}
					className="text-[11px] text-muted-foreground"
					compact
				/>
				{comment.roundId ? (
					<span
						className="ml-auto rounded-sm bg-secondary px-1.5 py-0.5 text-[9px] font-medium uppercase text-secondary-foreground"
						data-testid="comment-sent-badge"
						title={`Sent to ${resolvedActor?.name ?? 'driver'}`}
					>
						Sent
					</span>
				) : null}
			</header>
			{textAnchor && (
				<CommentQuote
					quote={textAnchor.quote}
					orphaned={orphaned ?? false}
					onGo={() => onActivate?.(comment.id, { focus: true })}
				/>
			)}
			{designMark && (
				<DesignTarget
					label={designMark.elementText || comment.selector || 'Element'}
					missing={elementMissing ?? false}
					onGo={() => onActivate?.(comment.id)}
				/>
			)}
			<p className="whitespace-pre-wrap text-foreground/90">{comment.body}</p>
			<footer className="flex items-center gap-2">
				{isResolved ? (
					<>
						<span className="text-[10px] uppercase tracking-wide text-muted-foreground">
							Resolved {resolvedActor?.name ? `· ${resolvedActor.name}` : ''}
						</span>
						<ViewerTooltip className="ml-auto inline-flex">
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="ml-auto h-6 px-2 text-[11px] max-md:h-11"
								disabled={!canWrite}
								onClick={() => onReopen(comment)}
							>
								Reopen
							</Button>
						</ViewerTooltip>
					</>
				) : (
					<ViewerTooltip className="ml-auto inline-flex">
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className="ml-auto h-6 px-2 text-[11px] max-md:h-11"
							disabled={!canWrite}
							onClick={() => onResolve(comment)}
						>
							<Check size={12} /> Resolve
						</Button>
					</ViewerTooltip>
				)}
			</footer>
		</article>
	)
}

// A draft on selected text reuses the compose box's own line; the pin draft's
// line speaks of what the driver sees, which a text comment does not promise.
const TEXT_DRAFT_PLACEHOLDER = 'Add a comment…'

export const ORPHANED_NOTE = 'The commented text was edited. The comment is kept here.'

const QUOTE_CLASS =
	'line-clamp-2 w-full rounded-md bg-secondary px-2 py-1 text-left text-[11px] text-muted-foreground'

// The quoted passage on a card. A live quote is the way to its highlight in the
// document; a quote whose text was edited away stays, struck through, with a
// note, and has nowhere to go.
function CommentQuote({
	quote,
	orphaned,
	onGo,
}: {
	quote: string
	orphaned: boolean
	onGo: () => void
}) {
	if (orphaned) {
		return (
			<>
				<p className={cn(QUOTE_CLASS, 'line-through')} data-testid="comment-quote-orphaned">
					{quote}
				</p>
				<p className="text-[11px] text-warning">{ORPHANED_NOTE}</p>
			</>
		)
	}
	return (
		<button
			type="button"
			aria-label="Go to commented text"
			title={quote}
			onClick={onGo}
			className={cn(
				QUOTE_CLASS,
				'transition-colors hover:bg-secondary/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
			)}
		>
			{quote}
		</button>
	)
}

// The element an item was made on. Pressing it shows that page in the mockup and outlines the
// element; when the element is no longer there the card says so and stays.
function DesignTarget({
	label,
	missing,
	onGo,
}: {
	label: string
	missing: boolean
	onGo: () => void
}) {
	return (
		<>
			<button
				type="button"
				aria-label="Show in mockup"
				title={label}
				onClick={onGo}
				className={cn(
					QUOTE_CLASS,
					'transition-colors hover:bg-secondary/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11',
				)}
			>
				{label}
			</button>
			{missing && (
				<p className="text-[11px] text-warning" data-testid="element-not-found">
					Element not found on this page
				</p>
			)}
		</>
	)
}

// What the comment box needs to open the agent picker on @.
interface DraftMention {
	workspaceId: string
	selfActorId: string | null
	participantIds: string[]
	onPickAgent: (agent: PickedAgent) => void
}

function DraftGroup({
	drafts,
	activeId,
	orphanedIds,
	missingElementIds,
	onActivate,
	onUpdateDraftBody,
	onRemoveDraft,
	onPostDraft,
	mention,
}: {
	drafts: FileCommentDraft[]
	activeId: string | null
	orphanedIds?: ReadonlySet<string>
	missingElementIds?: ReadonlySet<string>
	onActivate?: (id: string, options?: { focus?: boolean }) => void
	onUpdateDraftBody: (tempId: string, body: string) => void
	onRemoveDraft: (tempId: string) => void
	onPostDraft: (draft: FileCommentDraft) => void
	mention?: DraftMention
}) {
	return (
		<div className="border-b bg-warning/5 last:border-b-0" data-viewer-state="draft-in-progress">
			<div className="sticky top-0 z-10 flex items-center justify-between border-b bg-warning/10 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-warning">
				<span>Drafts</span>
				<span
					className="tabular-nums"
					aria-label={`${drafts.length} unsent draft${drafts.length === 1 ? '' : 's'}`}
				>
					{drafts.length}
				</span>
			</div>
			<ul className="flex flex-col gap-0">
				{drafts.map((draft) => (
					<li key={draft.tempId} className="border-b last:border-b-0 px-3 py-2">
						<DraftCard
							draft={draft}
							active={activeId === draft.tempId}
							orphaned={orphanedIds?.has(draft.tempId) ?? false}
							elementMissing={missingElementIds?.has(draft.tempId) ?? false}
							onActivate={onActivate}
							onUpdateDraftBody={onUpdateDraftBody}
							onRemoveDraft={onRemoveDraft}
							onPostDraft={onPostDraft}
							mention={mention}
						/>
					</li>
				))}
			</ul>
		</div>
	)
}

const DESIGN_CHANGE_LABEL = {
	edit: 'Text change',
	remove: 'Delete',
	duplicate: 'Duplicate',
} as const

function DesignChangeSummary({
	mark,
	selector,
}: {
	mark: DesignMark
	selector: string | null
}) {
	return (
		<div className="flex flex-col gap-0.5 text-xs">
			{mark.kind === 'edit' ? (
				<p className="break-words">
					<span className="text-muted-foreground line-through">
						{mark.oldText ?? mark.elementText}
					</span>{' '}
					<span className="font-medium text-foreground">{mark.newText}</span>
				</p>
			) : (
				<p className="break-words text-foreground">{mark.elementText || selector}</p>
			)}
			{mark.kind === 'remove' && (
				<p className="text-[11px] text-muted-foreground">Agent will also close the leftover gap.</p>
			)}
		</div>
	)
}

function DraftCard({
	draft,
	active,
	orphaned,
	elementMissing,
	onActivate,
	onUpdateDraftBody,
	onRemoveDraft,
	onPostDraft,
	mention,
}: {
	draft: FileCommentDraft
	active: boolean
	orphaned: boolean
	elementMissing: boolean
	onActivate?: (id: string, options?: { focus?: boolean }) => void
	onUpdateDraftBody: (tempId: string, body: string) => void
	onRemoveDraft: (tempId: string) => void
	onPostDraft: (draft: FileCommentDraft) => void
	mention?: DraftMention
}) {
	const [localBody, setLocalBody] = useState(draft.body)
	const canWrite = useCanWrite()
	const textAnchor = draft.textAnchor
	const mark = draft.designMark
	// A text edit, removal or duplicate made in the mockup: nothing to type, only to keep or drop.
	if (mark && mark.kind !== 'comment') {
		return (
			<article
				data-comment-draft
				data-comment-id={draft.tempId}
				data-design-change={mark.kind}
				className="flex flex-col gap-1.5"
			>
				<header className="flex items-center gap-2 text-[11px] text-muted-foreground">
					<span className="rounded-sm bg-warning/20 px-1.5 py-0.5 text-[9px] font-medium uppercase text-warning">
						{DESIGN_CHANGE_LABEL[mark.kind]}
					</span>
					<span className="min-w-0 truncate">{mark.pageName || mark.pageId || 'No page'}</span>
				</header>
				<DesignChangeSummary mark={mark} selector={draft.selector} />
				<div className="flex items-center gap-1">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="h-7 px-2 text-xs max-md:h-11"
						onClick={() => onRemoveDraft(draft.tempId)}
					>
						Discard
					</Button>
				</div>
			</article>
		)
	}
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: a click on the card supplements the quote button, which is the keyboard way to the same highlight
		<article
			id={textCommentCardId(draft.tempId)}
			data-comment-draft
			data-comment-id={draft.tempId}
			data-active={active || undefined}
			className={cn('flex flex-col gap-2', active && '-mx-3 bg-brand-subtle px-3 py-2')}
			onClick={
				textAnchor && !orphaned && onActivate
					? (event) => {
							if ((event.target as HTMLElement).closest('button, a, textarea')) return
							onActivate(draft.tempId)
						}
					: undefined
			}
		>
			<header className="flex items-center gap-2 text-[11px] text-muted-foreground">
				<span className="rounded-sm bg-warning/20 px-1.5 py-0.5 text-[9px] font-medium uppercase text-warning">
					Draft
				</span>
				{!textAnchor && draft.designMark && (
					<span className="min-w-0 truncate">
						{draft.designMark.pageName || draft.designMark.pageId || 'No page'}
					</span>
				)}
				{!textAnchor && !draft.designMark && (
					<span>
						{draft.page !== null ? `Page ${draft.page + 1}` : 'Unpaged'} · pin (
						{Math.round(draft.positionDoc.x * 100)}%, {Math.round(draft.positionDoc.y * 100)}%)
					</span>
				)}
			</header>
			{textAnchor && (
				<CommentQuote
					quote={textAnchor.quote}
					orphaned={orphaned}
					onGo={() => onActivate?.(draft.tempId, { focus: true })}
				/>
			)}
			{!textAnchor && draft.designMark && draft.selector && (
				<DesignTarget
					label={draft.designMark.elementText || draft.selector}
					missing={elementMissing}
					onGo={() => onActivate?.(draft.tempId)}
				/>
			)}
			{mention ? (
				<MentionTextarea
					value={localBody}
					onValueChange={(body) => {
						setLocalBody(body)
						onUpdateDraftBody(draft.tempId, body)
					}}
					workspaceId={mention.workspaceId}
					selfActorId={mention.selfActorId}
					conversationParticipantIds={mention.participantIds}
					onPickAgent={mention.onPickAgent}
					placeholder={textAnchor ? TEXT_DRAFT_PLACEHOLDER : 'What should the driver see?'}
					className="min-h-[80px] text-xs"
				/>
			) : (
				<Textarea
					value={localBody}
					onChange={(e) => {
						setLocalBody(e.target.value)
						onUpdateDraftBody(draft.tempId, e.target.value)
					}}
					placeholder={textAnchor ? TEXT_DRAFT_PLACEHOLDER : 'What should the driver see?'}
					className="min-h-[80px] text-xs"
				/>
			)}
			<div className="flex items-center gap-1">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="h-7 px-2 text-xs max-md:h-11"
					onClick={() => onRemoveDraft(draft.tempId)}
				>
					Discard
				</Button>
				<ViewerTooltip className="ml-auto inline-flex">
					<Button
						type="button"
						variant="secondary"
						size="sm"
						className="ml-auto h-7 px-2 text-xs max-md:h-11"
						disabled={localBody.trim().length === 0 || !canWrite}
						onClick={() => onPostDraft({ ...draft, body: localBody })}
					>
						Save draft
					</Button>
				</ViewerTooltip>
			</div>
		</article>
	)
}

function PanelFoot({
	unsentCount,
	provenance,
	sendState,
	onSendRound,
	onSelectTarget,
	actorsById,
	workspaceId,
	toPick,
	onPickTo,
	participantIds,
}: {
	unsentCount: number
	provenance: ProvenanceResolution
	sendState: ReviewPanelProps['sendState']
	onSendRound: (targetObjectId: string) => void
	onSelectTarget?: (targetId: string | null) => void
	actorsById: Map<string, ActorListItem>
	workspaceId: string
	toPick: PickedAgent | null
	onPickTo?: (agent: PickedAgent) => void
	participantIds: string[]
}) {
	// The Send button's enabled/disabled rule follows the spec's provenance
	// contract: 'enabled' fires immediately; 'picker-required' means the many-
	// variant user hasn't picked a target yet; 'disabled' covers 0-attach,
	// archived and orphaned.
	const target = provenance.defaultTarget
	// An agent picked in the To row always has somewhere to go, so a file with no bet, task, flow
	// or chat is not a reason to refuse. Without a pick the file's own receivers decide, as before.
	const plan = planRound(target, toPick)
	const disabledReason = toPick
		? unsentCount === 0
			? 'Nothing to send yet'
			: null
		: deriveDisabledReason(provenance, target, unsentCount)
	const isSending = sendState.phase === 'sending'
	const isSent = sendState.phase === 'sent'
	const canWrite = useCanWrite()
	// The round goes to a person or agent, so the foot names them. The title is the fallback for an
	// item with no driver.
	const receiverLabel = toPick
		? toPick.name
		: target
			? (target.receiverName ??
				(target.driverId ? actorsById.get(target.driverId)?.name : undefined) ??
				target.title)
			: null
	// The To row's chip: the pick, else the receiver found from the file.
	const toReceiver = (() => {
		const found = receiverOf(target, toPick)
		if (!found) return null
		return {
			id: found.id,
			name: found.name ?? (found.id ? actorsById.get(found.id)?.name : undefined) ?? receiverLabel,
		}
	})()
	const selfActorId = getStoredActor()?.id ?? null
	const receivers = provenance.receivers ?? []

	if (isSent) {
		return (
			<div
				className="flex flex-col gap-1 border-t p-3 text-xs"
				data-testid="panel-foot-sent"
				data-viewer-state="post-send"
			>
				<div className="flex items-center gap-2 font-medium text-foreground">
					<span>Sent · {sendState.lockedDriverName ?? 'driver'}</span>
					{sendState.lockedDriverType === 'agent' && (
						<span className="ml-auto rounded-sm bg-secondary px-1.5 py-0.5 text-[9px] font-medium uppercase text-secondary-foreground">
							🔒 Awaiting agent response
						</span>
					)}
				</div>
				<p className="text-[11px] text-muted-foreground">
					Round locked for this session. Start a new draft to open a fresh round.
				</p>
			</div>
		)
	}

	return (
		<div className="flex flex-col gap-2 border-t p-3">
			{sendState.error && (
				<p
					role="alert"
					className="rounded-sm bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
					data-testid="panel-foot-error"
				>
					{sendState.error}
				</p>
			)}
			<div className="text-[11px] text-muted-foreground" data-testid="panel-foot-status">
				{unsentCount === 0
					? 'Add comments on the stage, then send the round.'
					: `${unsentCount} comment${unsentCount === 1 ? '' : 's'} ready to send.`}
			</div>
			{onPickTo && (
				<ToRow
					workspaceId={workspaceId}
					selfActorId={selfActorId}
					receiver={toReceiver}
					conversationParticipantIds={participantIds}
					onPick={onPickTo}
					disabled={!canWrite || isSending}
				/>
			)}
			{receivers.length > 1 && onSelectTarget && (
				<div className="flex items-center gap-2 text-xs text-muted-foreground">
					<span className="shrink-0">Send to</span>
					<Select value={target?.id ?? ''} onValueChange={(id) => onSelectTarget(id)}>
						<SelectTrigger
							className="min-w-0 flex-1 max-md:h-11"
							aria-label="Where to send the round"
							data-testid="panel-send-to"
						>
							<SelectValue placeholder="Pick where to send it" />
						</SelectTrigger>
						<SelectContent>
							{receivers.map((r) => (
								<SelectItem key={r.id} value={r.id}>
									{r.title}
									{r.kind === 'flow' ? ' · Flow' : r.kind === 'chat' ? ' · Chat' : ''}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			)}
			<div className="flex items-center gap-2">
				<div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
					{receiverLabel ? (
						<>
							Send round to <b className="font-semibold text-foreground">{receiverLabel}</b>
						</>
					) : (
						'Send round'
					)}
				</div>
				<ViewerTooltip className="flex flex-col">
					<Button
						type="button"
						size="sm"
						className="text-xs max-md:h-11"
						disabled={
							disabledReason !== null || unsentCount === 0 || !plan || isSending || !canWrite
						}
						onClick={() => plan && onSendRound(target?.id ?? plan.targetObjectId)}
						title={disabledReason ?? undefined}
						aria-label={receiverLabel ? `Send round to ${receiverLabel}` : 'Send round'}
						data-testid="panel-send-round"
					>
						{isSending ? 'Sending…' : 'Send'}
					</Button>
				</ViewerTooltip>
			</div>
		</div>
	)
}

// Slice 4 spec §Remaining viewer states: the review panel's empty affordance
// differentiates by filter so a user who set filter=Resolved on a file with
// only open comments sees "no resolved comments yet" instead of the generic
// "no review comments yet" — the latter would misread as "there is nothing
// here at all", which is not true.
function emptyStateCopy(
	filter: ReviewFilter,
	totalCommentCount: number,
	roundScoped: boolean,
	textMode: boolean,
): { title: string; description: string } {
	// With a round filter active, the counts below are for that round only, so
	// the copy names the round instead of claiming something about the file.
	if (roundScoped) {
		if (totalCommentCount === 0) {
			return {
				title: 'No comments in this round',
				description: 'Clear the round filter to see the rest of the file.',
			}
		}
		if (filter === 'open') {
			return {
				title: 'No open comments in this round',
				description: 'Every comment in this round has been resolved.',
			}
		}
		if (filter === 'resolved') {
			return {
				title: 'No resolved comments in this round',
				description: 'Resolved comments show up here once you check them off.',
			}
		}
	}
	if (totalCommentCount === 0) {
		return {
			title: 'No review comments yet',
			description: textMode
				? 'Select text in the document to comment on it.'
				: 'Click on the stage to place a pin and start a round.',
		}
	}
	if (filter === 'resolved') {
		return {
			title: 'No resolved comments yet',
			description: 'Resolved comments show up here once you check them off.',
		}
	}
	if (filter === 'open') {
		return {
			title: 'No open comments',
			description: 'Every comment on this file has been resolved.',
		}
	}
	return {
		title: 'No comments match',
		description: 'Change the filter to see comments in other states.',
	}
}

function deriveDisabledReason(
	provenance: ProvenanceResolution,
	target: AttachingObject | null,
	unsentCount: number,
): string | null {
	// A flow or chat can make a file with no attached item sendable, so the variant only explains
	// a refusal when Send really is off.
	if (provenance.send === 'disabled') {
		if (provenance.variant === 'zero') return "This file isn't linked to a bet, task, flow or chat"
		if (provenance.variant === 'archived') return 'The attached item is archived'
		if (provenance.variant === 'orphaned') return 'The attached item was archived mid-review'
	}
	if (provenance.send === 'picker-required') return 'Pick a target item first'
	if (unsentCount === 0) return 'Nothing to send yet'
	if (!target) return 'No target item'
	return null
}

// Convenience for the route: gets a display name from the actors cache without
// forcing every caller to import both the hook and the map builder.
export function useCurrentActorName(): string | null {
	const actor = getStoredActor()
	return actor?.name ?? null
}
