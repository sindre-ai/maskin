import { CommentInput } from '@/components/activity/comment-input'
import { type ReceiverAgent, RoundToRow, chatReceiverId } from '@/components/files/round-receiver'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { AttachedFileCard } from '@/components/shared/attached-file-card'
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
import { useActors } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useIsMobile } from '@/hooks/use-mobile'
import type { ActorListItem, FileCommentDto } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import type { FileCommentDraft } from '@/lib/file-comments-context'
import { summarizeOpenComments } from '@/lib/file-review-summary'
import i18n from '@/lib/i18n'
import { textCommentCardId } from '@/lib/text-comments-context'
import type { AttachingObject, ProvenanceResolution } from '@/lib/viewer-provenance'
import type { DesignMark, FileCommentAttachments } from '@maskin/shared'
import { Check, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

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
	// The agent the reviewer chose in the To row (or with @ in a comment). Null leaves the default
	// receiver in place.
	receiver?: ReceiverAgent | null
	onReceiverChange?: (agent: ReceiverAgent | null) => void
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
	// Shows a close button in the header. The route owns whether the panel is open.
	onClose?: () => void
}

// The wording of the review panel, for code that is not a component.
const tr = (key: string, options?: Record<string, unknown>): string =>
	i18n.t(key, { ns: 'filereview', ...options })

const FILTER_KEYS: Record<ReviewFilter, string> = {
	open: 'review.filter.open',
	resolved: 'review.filter.resolved',
	all: 'review.filter.all',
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
		receiver = null,
		onReceiverChange,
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
		onClose,
	} = props

	const { t, i18n: translator } = useTranslation('filereview')
	const language = translator.language
	const { data: actors } = useActors(workspaceId, { enabled: true })
	const actorsById = useMemo(() => {
		const map = new Map<string, ActorListItem>()
		for (const a of actors ?? []) map.set(a.id, a)
		return map
	}, [actors])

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
	// The page names are written in the language on screen, so a switch rebuilds them.
	// biome-ignore lint/correctness/useExhaustiveDependencies: language is read through tr()
	const groups = useMemo(() => {
		const byPage = groupByPage(pinned, currentDesignPageId, missingDesignPageIds)
		return textGroup ? [textGroup, ...byPage] : byPage
	}, [pinned, textGroup, currentDesignPageId, missingDesignPageIds, language])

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
			aria-label={t('review.panelLabel')}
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
				onClose={onClose}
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
								workspaceId={workspaceId}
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
								workspaceId={workspaceId}
								chatId={chatReceiverId(provenance.receivers)}
								onPickReceiver={onReceiverChange}
								drafts={draftsForFile}
								activeId={activeCommentId}
								orphanedIds={orphanedIds}
								missingElementIds={missingDesignElementIds}
								onActivate={onActivateComment}
								onUpdateDraftBody={onUpdateDraftBody}
								onRemoveDraft={onRemoveDraft}
								onPostDraft={onPostDraft}
							/>
						)}
					</>
				)}
			</div>
			{/* Text comments are not handed to an agent in this bet, so the document
			    editor has no Send round foot (its Sent state would imply they are). */}
			{!textMode && (
				<PanelFoot
					workspaceId={workspaceId}
					receiver={receiver}
					onReceiverChange={onReceiverChange}
					unsentCount={draftsForFile.length + comments.filter((c) => c.roundId === null).length}
					provenance={provenance}
					sendState={sendState}
					onSendRound={onSendRound}
					onSelectTarget={onSelectTarget}
					actorsById={actorsById}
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
	onClose,
}: {
	filter: ReviewFilter
	onFilterChange: (next: ReviewFilter) => void
	open: number
	resolved: number
	total: number
	summary: string
	roundFilter: string | null
	onClearRoundFilter: () => void
	onClose?: () => void
}) {
	const { t } = useTranslation('filereview')
	const counts: Record<ReviewFilter, number> = { open, resolved, all: total }
	return (
		<div className="flex flex-col gap-2 border-b p-3">
			<div className="flex items-start justify-between gap-2">
				<div className="flex flex-col gap-0.5">
					<span className="eyebrow">{t('review.eyebrow')}</span>
					<span className="text-sm font-semibold text-foreground" data-testid="panel-summary">
						{summary}
					</span>
				</div>
				{onClose && (
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className="-mr-1 -mt-1 h-8 w-8 shrink-0 max-md:h-11 max-md:w-11"
						aria-label={t('review.close')}
						data-testid="review-panel-close"
						onClick={onClose}
					>
						<X className="h-4 w-4" aria-hidden="true" />
					</Button>
				)}
			</div>
			<div className="flex items-center gap-1" role="tablist" aria-label={t('review.filterLabel')}>
				{(Object.keys(FILTER_KEYS) as ReviewFilter[]).map((key) => (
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
						{t(FILTER_KEYS[key])} <span className="tabular-nums opacity-70">{counts[key]}</span>
					</button>
				))}
			</div>
			{roundFilter && (
				<div className="flex items-center gap-2 rounded-md bg-muted px-2 py-1 text-xs">
					<span className="text-muted-foreground">{t('review.roundFilterActive')}</span>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="ml-auto h-6 px-2 text-xs max-md:h-11"
						onClick={onClearRoundFilter}
					>
						{t('review.clear')}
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
		textGroup: { key: '__text', pageLabel: tr('review.group.inText'), comments: inText },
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
			pageLabel: tr('review.group.page', { page: Number(key) + 1 }),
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
			pageLabel: designNames.get(key) ?? tr('review.group.pageFallback'),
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
			pageLabel: tr('review.group.pageNotFound'),
			comments: missing,
		})
	if (byPage.has('__nopage')) {
		groups.push({
			key: '__nopage',
			pageLabel: tr('review.group.noPage'),
			// biome-ignore lint/style/noNonNullAssertion: guarded by the has() check
			comments: byPage.get('__nopage')!,
		})
	}
	return groups
}

function PageGroup({
	workspaceId,
	group,
	actorsById,
	onResolve,
	onReopen,
	activeId,
	orphanedIds,
	missingElementIds,
	onActivate,
}: {
	workspaceId: string
	group: PageGroupData
	actorsById: Map<string, ActorListItem>
	onResolve: (c: FileCommentDto) => void
	onReopen: (c: FileCommentDto) => void
	activeId: string | null
	orphanedIds?: ReadonlySet<string>
	missingElementIds?: ReadonlySet<string>
	onActivate?: (id: string, options?: { focus?: boolean }) => void
}) {
	const { t } = useTranslation('filereview')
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
							{t('review.currentPage')}
						</span>
					)}
				</div>
				<span className="tabular-nums">{group.comments.length}</span>
			</div>
			<ul className="flex flex-col gap-0">
				{roots.map((root) => (
					<li key={root.id} className="border-b last:border-b-0">
						<CommentCard
							workspaceId={workspaceId}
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
									workspaceId={workspaceId}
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
	workspaceId,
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
	workspaceId: string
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
	const { t } = useTranslation('filereview')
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
					name={author?.name ?? t('review.unknown')}
					type={author?.type ?? 'human'}
					size="sm"
				/>
				<span className="font-medium text-foreground">{author?.name ?? t('review.unknown')}</span>
				<RelativeTime
					date={comment.createdAt}
					className="text-[11px] text-muted-foreground"
					compact
				/>
				{comment.roundId ? (
					<span
						className="ml-auto rounded-sm bg-secondary px-1.5 py-0.5 text-[9px] font-medium uppercase text-secondary-foreground"
						data-testid="comment-sent-badge"
						title={t('review.sentTo', { name: resolvedActor?.name ?? t('review.driver') })}
					>
						{t('review.sent')}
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
					label={designMark.elementText || comment.selector || t('review.elementFallback')}
					missing={elementMissing ?? false}
					onGo={() => onActivate?.(comment.id)}
				/>
			)}
			<p className="whitespace-pre-wrap text-foreground/90">{comment.body}</p>
			<CommentAttachments workspaceId={workspaceId} attachments={comment.attachments ?? null} />
			<footer className="flex items-center gap-2">
				{isResolved ? (
					<>
						<span className="text-[10px] uppercase tracking-wide text-muted-foreground">
							{resolvedActor?.name
								? t('review.resolvedBy', { name: resolvedActor.name })
								: t('review.resolved')}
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
								{t('review.reopen')}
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
							<Check size={12} /> {t('review.resolve')}
						</Button>
					</ViewerTooltip>
				)}
			</footer>
		</article>
	)
}

// The screenshots and files a reviewer attached to a comment, drawn as the rest of the app draws
// them, and the items it points at as chips.
function CommentAttachments({
	workspaceId,
	attachments,
}: {
	workspaceId: string
	attachments: FileCommentAttachments | null
}) {
	if (!attachments || (attachments.files.length === 0 && attachments.refs.length === 0)) return null
	return (
		<div className="flex flex-col gap-1.5" data-testid="comment-attachments">
			{attachments.files.map((f) => (
				<AttachedFileCard
					key={f.fileId}
					workspaceId={workspaceId}
					file={{
						id: f.fileId,
						name: f.name,
						sizeBytes: f.sizeBytes ?? 0,
						mimeType: f.mimeType ?? undefined,
					}}
				/>
			))}
			{attachments.refs.length > 0 && (
				<ul className="flex flex-wrap gap-1.5">
					{attachments.refs.map((r) => (
						<li
							key={r.id}
							className="max-w-full truncate rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground"
						>
							{r.title}
						</li>
					))}
				</ul>
			)}
		</div>
	)
}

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
	const { t } = useTranslation('filereview')
	if (orphaned) {
		return (
			<>
				<p className={cn(QUOTE_CLASS, 'line-through')} data-testid="comment-quote-orphaned">
					{quote}
				</p>
				<p className="text-[11px] text-warning">{t('review.orphanedNote')}</p>
			</>
		)
	}
	return (
		<button
			type="button"
			aria-label={t('review.goToText')}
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
	const { t } = useTranslation('filereview')
	return (
		<>
			<button
				type="button"
				aria-label={t('review.showInMockup')}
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
					{t('review.elementNotFound')}
				</p>
			)}
		</>
	)
}

function DraftGroup({
	workspaceId,
	chatId,
	onPickReceiver,
	drafts,
	activeId,
	orphanedIds,
	missingElementIds,
	onActivate,
	onUpdateDraftBody,
	onRemoveDraft,
	onPostDraft,
}: {
	workspaceId: string
	chatId: string | null
	onPickReceiver?: (agent: ReceiverAgent) => void
	drafts: FileCommentDraft[]
	activeId: string | null
	orphanedIds?: ReadonlySet<string>
	missingElementIds?: ReadonlySet<string>
	onActivate?: (id: string, options?: { focus?: boolean }) => void
	onUpdateDraftBody: (tempId: string, body: string) => void
	onRemoveDraft: (tempId: string) => void
	onPostDraft: (draft: FileCommentDraft) => void
}) {
	const { t } = useTranslation('filereview')
	return (
		<div className="border-b bg-warning/5 last:border-b-0" data-viewer-state="draft-in-progress">
			<div className="sticky top-0 z-10 flex items-center justify-between border-b bg-warning/10 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-warning">
				<span>{t('review.drafts')}</span>
				<span
					className="tabular-nums"
					aria-label={t('review.unsentDrafts', { count: drafts.length })}
				>
					{drafts.length}
				</span>
			</div>
			<ul className="flex flex-col gap-0">
				{drafts.map((draft) => (
					<li key={draft.tempId} className="border-b last:border-b-0 px-3 py-2">
						<DraftCard
							workspaceId={workspaceId}
							chatId={chatId}
							onPickReceiver={onPickReceiver}
							draft={draft}
							active={activeId === draft.tempId}
							orphaned={orphanedIds?.has(draft.tempId) ?? false}
							elementMissing={missingElementIds?.has(draft.tempId) ?? false}
							onActivate={onActivate}
							onUpdateDraftBody={onUpdateDraftBody}
							onRemoveDraft={onRemoveDraft}
							onPostDraft={onPostDraft}
						/>
					</li>
				))}
			</ul>
		</div>
	)
}

const DESIGN_CHANGE_KEY = {
	edit: 'review.change.edit',
	remove: 'review.change.remove',
	duplicate: 'review.change.duplicate',
} as const

function DesignChangeSummary({
	mark,
	selector,
}: {
	mark: DesignMark
	selector: string | null
}) {
	const { t } = useTranslation('filereview')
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
				<p className="text-[11px] text-muted-foreground">{t('review.removeGapNote')}</p>
			)}
		</div>
	)
}

function DraftCard({
	workspaceId,
	chatId,
	onPickReceiver,
	draft,
	active,
	orphaned,
	elementMissing,
	onActivate,
	onUpdateDraftBody,
	onRemoveDraft,
	onPostDraft,
}: {
	workspaceId: string
	chatId: string | null
	onPickReceiver?: (agent: ReceiverAgent) => void
	draft: FileCommentDraft
	active: boolean
	orphaned: boolean
	elementMissing: boolean
	onActivate?: (id: string, options?: { focus?: boolean }) => void
	onUpdateDraftBody: (tempId: string, body: string) => void
	onRemoveDraft: (tempId: string) => void
	onPostDraft: (draft: FileCommentDraft) => void
}) {
	const { t } = useTranslation('filereview')
	const isMobile = useIsMobile()
	const cardRef = useRef<HTMLElement | null>(null)
	// A new draft opens at the end of a list that can be long: bring it into view.
	useEffect(() => {
		cardRef.current?.scrollIntoView?.({ block: 'nearest' })
	}, [])
	const { data: actors } = useActors(workspaceId, { enabled: true })
	// The agents already seen in the box, so only a newly picked one moves the To row.
	const seenMentions = useRef<string[]>([])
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
						{t(DESIGN_CHANGE_KEY[mark.kind])}
					</span>
					<span className="min-w-0 truncate">
						{mark.pageName || mark.pageId || t('review.group.noPage')}
					</span>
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
						{t('review.discard')}
					</Button>
				</div>
			</article>
		)
	}
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: a click on the card supplements the quote button, which is the keyboard way to the same highlight
		<article
			ref={cardRef}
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
					{t('review.draft')}
				</span>
				{!textAnchor && draft.designMark && (
					<span className="min-w-0 truncate">
						{draft.designMark.pageName || draft.designMark.pageId || t('review.group.noPage')}
					</span>
				)}
				{!textAnchor && !draft.designMark && (
					<span>
						{draft.page !== null
							? t('review.draftPin', {
									page: draft.page + 1,
									x: Math.round(draft.positionDoc.x * 100),
									y: Math.round(draft.positionDoc.y * 100),
								})
							: t('review.draftPinUnpaged', {
									x: Math.round(draft.positionDoc.x * 100),
									y: Math.round(draft.positionDoc.y * 100),
								})}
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
			{/* The normal comment box. Adding puts the comment in the list below; nothing leaves the
			    file until Send round. Esc drops the draft. */}
			<CommentInput
				workspaceId={workspaceId}
				objectId={draft.fileId}
				variant="stacked"
				autoFocus
				placeholder={
					textAnchor
						? t('review.draftPlaceholder.text')
						: isMobile
							? t('review.draftPlaceholder.mobile')
							: t('review.draftPlaceholder.desktop')
				}
				hint={isMobile ? t('review.draftHint.mobile') : t('review.draftHint.desktop')}
				submitLabel={t('review.addComment')}
				touchTargets
				initialText={draft.body}
				onTextChange={(text) => onUpdateDraftBody(draft.tempId, text)}
				onMentionIds={(ids) => {
					// Picking an agent in the box also sets the To row, like the Change picker does.
					const added = ids.filter((id) => !seenMentions.current.includes(id))
					seenMentions.current = ids
					const picked = added
						.map((id) => actors?.find((a) => a.id === id && a.type === 'agent'))
						.filter((a): a is NonNullable<typeof a> => !!a)
						.at(-1)
					if (picked) onPickReceiver?.({ id: picked.id, name: picked.name, type: picked.type })
				}}
				onCancel={() => onRemoveDraft(draft.tempId)}
				onAdd={(added) =>
					onPostDraft({
						...draft,
						body: added.text,
						attachments:
							added.files.length > 0 || added.refs.length > 0
								? {
										files: added.files.map((f) => ({ fileId: f.fileId })),
										refs: added.refs.map((r) => ({ id: r.id })),
									}
								: null,
					})
				}
			/>
			<div className="flex items-center gap-1">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="h-7 px-2 text-xs max-md:h-11"
					onClick={() => onRemoveDraft(draft.tempId)}
				>
					{t('review.discard')}
				</Button>
			</div>
		</article>
	)
}

function PanelFoot({
	workspaceId,
	receiver,
	onReceiverChange,
	unsentCount,
	provenance,
	sendState,
	onSendRound,
	onSelectTarget,
	actorsById,
}: {
	workspaceId: string
	receiver: ReceiverAgent | null
	onReceiverChange?: (agent: ReceiverAgent | null) => void
	unsentCount: number
	provenance: ProvenanceResolution
	sendState: ReviewPanelProps['sendState']
	onSendRound: (targetObjectId: string) => void
	onSelectTarget?: (targetId: string | null) => void
	actorsById: Map<string, ActorListItem>
}) {
	const { t } = useTranslation('filereview')
	// The Send button's enabled/disabled rule follows the spec's provenance
	// contract: 'enabled' fires immediately; 'picker-required' means the many-
	// variant user hasn't picked a target yet; 'disabled' covers 0-attach,
	// archived and orphaned.
	const target = provenance.defaultTarget
	const disabledReason = deriveDisabledReason(provenance, target, unsentCount)
	const isSending = sendState.phase === 'sending'
	const isSent = sendState.phase === 'sent'
	const canWrite = useCanWrite()
	// The round goes to a person or agent, so the foot names them. The title is the fallback for an
	// item with no driver.
	const defaultReceiverName = target
		? (target.receiverName ??
			(target.driverId ? actorsById.get(target.driverId)?.name : undefined) ??
			target.title)
		: null
	// An agent picked in the To row is the receiver, and needs no bet, task, flow or chat behind it.
	const receiverLabel = receiver?.name ?? defaultReceiverName
	const hasReceiver = receiver !== null || target !== null
	const receivers = provenance.receivers ?? []

	if (isSent) {
		return (
			<div
				className="flex flex-col gap-1 border-t p-3 text-xs"
				data-testid="panel-foot-sent"
				data-viewer-state="post-send"
			>
				<div className="flex items-center gap-2 font-medium text-foreground">
					<span>
						{t('review.foot.sent', { name: sendState.lockedDriverName ?? t('review.driver') })}
					</span>
					{sendState.lockedDriverType === 'agent' && (
						<span className="ml-auto rounded-sm bg-secondary px-1.5 py-0.5 text-[9px] font-medium uppercase text-secondary-foreground">
							{t('review.foot.awaiting')}
						</span>
					)}
				</div>
				<p className="text-[11px] text-muted-foreground">{t('review.foot.locked')}</p>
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
					? t('review.foot.statusEmpty')
					: t('review.foot.ready', { count: unsentCount })}
			</div>
			{receivers.length > 1 && onSelectTarget && (
				<div className="flex items-center gap-2 text-xs text-muted-foreground">
					<span className="shrink-0">{t('review.foot.sendTo')}</span>
					<Select value={target?.id ?? ''} onValueChange={(id) => onSelectTarget(id)}>
						<SelectTrigger
							className="min-w-0 flex-1 max-md:h-11"
							aria-label={t('review.foot.sendToLabel')}
							data-testid="panel-send-to"
						>
							<SelectValue placeholder={t('review.foot.sendToPlaceholder')} />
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
			{onReceiverChange && (
				<RoundToRow
					workspaceId={workspaceId}
					defaultReceiver={
						target
							? {
									id: target.driverId,
									name: defaultReceiverName,
									type: target.driverType,
								}
							: null
					}
					defaultReceiverName={defaultReceiverName}
					chatId={chatReceiverId(provenance.receivers)}
					picked={receiver}
					onPick={onReceiverChange}
					disabled={isSending || !canWrite}
				/>
			)}
			<div className="flex items-center gap-2">
				<div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
					{hasReceiver ? (
						<Trans
							ns="filereview"
							i18nKey="review.foot.sendRoundTo"
							values={{ name: receiverLabel }}
							components={{ b: <b className="font-semibold text-foreground" /> }}
						/>
					) : (
						t('review.foot.sendRound')
					)}
				</div>
				<ViewerTooltip className="flex flex-col">
					<Button
						type="button"
						size="sm"
						className="text-xs max-md:h-11"
						disabled={
							(receiver === null && (disabledReason !== null || !target)) ||
							unsentCount === 0 ||
							isSending ||
							!canWrite
						}
						onClick={() => {
							const id = target?.id ?? receiver?.id
							if (id) onSendRound(id)
						}}
						title={receiver ? undefined : (disabledReason ?? undefined)}
						aria-label={
							hasReceiver
								? t('review.foot.sendRoundToLabel', { name: receiverLabel })
								: t('review.foot.sendRound')
						}
						data-testid="panel-send-round"
					>
						{isSending ? t('review.foot.sending') : t('review.foot.send')}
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
				title: tr('review.empty.round.none.title'),
				description: tr('review.empty.round.none.description'),
			}
		}
		if (filter === 'open') {
			return {
				title: tr('review.empty.round.open.title'),
				description: tr('review.empty.round.open.description'),
			}
		}
		if (filter === 'resolved') {
			return {
				title: tr('review.empty.round.resolved.title'),
				description: tr('review.empty.resolved.description'),
			}
		}
	}
	if (totalCommentCount === 0) {
		return {
			title: tr('review.empty.none.title'),
			description: textMode ? tr('review.empty.none.text') : tr('review.empty.none.stage'),
		}
	}
	if (filter === 'resolved') {
		return {
			title: tr('review.empty.resolved.title'),
			description: tr('review.empty.resolved.description'),
		}
	}
	if (filter === 'open') {
		return {
			title: tr('review.empty.open.title'),
			description: tr('review.empty.open.description'),
		}
	}
	return {
		title: tr('review.empty.filtered.title'),
		description: tr('review.empty.filtered.description'),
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
		if (provenance.variant === 'zero') return tr('review.disabled.zero')
		if (provenance.variant === 'archived') return tr('review.disabled.archived')
		if (provenance.variant === 'orphaned') return tr('review.disabled.orphaned')
	}
	if (provenance.send === 'picker-required') return tr('review.disabled.picker')
	if (unsentCount === 0) return tr('review.disabled.nothing')
	if (!target) return tr('review.disabled.noTarget')
	return null
}

// Convenience for the route: gets a display name from the actors cache without
// forcing every caller to import both the hook and the map builder.
export function useCurrentActorName(): string | null {
	const actor = getStoredActor()
	return actor?.name ?? null
}
