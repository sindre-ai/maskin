import { SessionDetailPanel } from '@/components/agents/session-detail-panel'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { RelativeTime } from '@/components/shared/relative-time'
import { useActors } from '@/hooks/use-actors'
import { useSession } from '@/hooks/use-sessions'
import type { ObjectResponse, RelationshipResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { Link } from '@tanstack/react-router'
import { ChevronDown, Lock } from 'lucide-react'
import { type KeyboardEvent as ReactKeyboardEvent, useMemo, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

/**
 * `<Origin>` — the system-written lineage block. Renders NOTHING when the
 * object has no `produced_by` ancestor. Compact by default, expands in
 * place to a Chat | Session card on click. When the session has no parent
 * conversation (agent-started session without a chat) the Chat cell is
 * hidden and the Session cell stretches full-width.
 *
 * Placement: object-detail shell, between `ObjectDetailIdentity` and
 * `ObjectAskBanner` (per CPO 2026-09-22, top-of-page not right-rail).
 *
 * Absence contract (spec §Rabbit holes): no session = no block, never
 * an "unknown" placeholder.
 */
export function Origin({
	object,
	relationships,
	workspaceId,
	variant = 'block',
	expanded: controlledExpanded,
	onToggle,
}: {
	object: Pick<ObjectResponse, 'id'>
	relationships: RelationshipResponse[]
	workspaceId: string
	/** `text` is the quiet "Spawned by <name>, <age> ago" line the page draws on its meta row. The
	 *  host owns the open state (`expanded`, `onToggle`) and draws the panel with `OriginPanel`. */
	variant?: 'block' | 'text'
	expanded?: boolean
	onToggle?: () => void
}) {
	const { lineage, agent } = useOriginLineage(object, relationships, workspaceId)
	const [ownExpanded, setOwnExpanded] = useState(false)
	const expanded = controlledExpanded ?? ownExpanded
	const toggle = onToggle ?? (() => setOwnExpanded((prev) => !prev))

	if (!lineage) return null

	if (variant === 'text') {
		return (
			<OriginText lineage={lineage} agentName={agent?.name} expanded={expanded} onToggle={toggle} />
		)
	}

	return (
		<OriginBlock
			lineage={lineage}
			agentName={agent?.name}
			agentType={agent?.type}
			workspaceId={workspaceId}
			expanded={expanded}
			onToggle={toggle}
		/>
	)
}

/** The expanded Chat | Session card for the `text` variant, drawn below the meta row. */
export function OriginPanel({
	object,
	relationships,
	workspaceId,
	expanded,
	onToggle,
}: {
	object: Pick<ObjectResponse, 'id'>
	relationships: RelationshipResponse[]
	workspaceId: string
	expanded: boolean
	onToggle: () => void
}) {
	const { lineage, agent } = useOriginLineage(object, relationships, workspaceId)
	if (!lineage || !expanded) return null
	return (
		<OriginBlock
			lineage={lineage}
			agentName={agent?.name}
			agentType={agent?.type}
			workspaceId={workspaceId}
			expanded
			onToggle={onToggle}
		/>
	)
}

function useOriginLineage(
	object: Pick<ObjectResponse, 'id'>,
	relationships: RelationshipResponse[],
	workspaceId: string,
) {
	const lineage = useMemo(
		() => resolveLineage(relationships, object.id),
		[relationships, object.id],
	)
	const { data: actors } = useActors(workspaceId, { enabled: !!lineage })
	const agent = actors?.find((a) => a.id === lineage?.sessionActorId)
	return { lineage, agent }
}

interface Lineage {
	sessionId: string
	sessionTitle: string | null
	sessionActorId: string | null
	spawnedAt: string | null
	conversation: { id: string; title: string | null; messageId: number | null } | null
}

/**
 * Given the object's graph relationships, resolve the produced_by edge
 * (session → object) and, if present, the spawned edge upstream
 * (conversation → session) that the graph endpoint hydrates one hop
 * further for provenance. Returns `null` when there is no lineage —
 * that is the signal `<Origin>` should not render at all.
 */
export function resolveLineage(
	relationships: RelationshipResponse[],
	objectId: string,
): Lineage | null {
	// The produced_by edge is the anchor: session → object, target=objectId.
	// If multiple sessions have produced this object (rare — an object
	// mutated across sessions), pick the oldest, since Origin means "where
	// this originated" not "who last touched it".
	const producedBy = relationships
		.filter(
			(r) => r.type === 'produced_by' && r.sourceType === 'session' && r.targetId === objectId,
		)
		.sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))[0]

	if (!producedBy) return null

	const sessionId = producedBy.sourceId

	// The spawned edge (conversation → session) is the upstream hop. It
	// does NOT touch this object; the graph endpoint returns it in the
	// same array as a courtesy so Origin can render its Chat cell in one
	// round-trip.
	const spawned = relationships.find(
		(r) => r.type === 'spawned' && r.targetType === 'session' && r.targetId === sessionId,
	)

	const conversation = spawned
		? {
				id: spawned.sourceId,
				title: spawned.sourceTitle ?? null,
				messageId: coerceMessageId(spawned.metadata),
			}
		: null

	return {
		sessionId,
		sessionTitle: producedBy.sourceTitle ?? null,
		sessionActorId: producedBy.createdBy ?? null,
		spawnedAt: producedBy.createdAt,
		conversation,
	}
}

function coerceMessageId(metadata: Record<string, unknown> | null | undefined): number | null {
	if (!metadata) return null
	const raw = metadata.messageId
	if (typeof raw === 'number' && Number.isFinite(raw)) return raw
	if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw)
	return null
}

function OriginText({
	lineage,
	agentName,
	expanded,
	onToggle,
}: {
	lineage: Lineage
	agentName?: string
	expanded: boolean
	onToggle: () => void
}) {
	const { t } = useTranslation('objects')
	return (
		<button
			type="button"
			aria-expanded={expanded}
			aria-label={t('detail.origin.show')}
			onClick={onToggle}
			data-origin-text
			className={cn(
				'inline-flex h-7 min-w-0 items-center gap-1 rounded-md px-1.5 text-[12px] text-muted-foreground',
				'transition-colors duration-180 ease-standard hover:bg-secondary hover:text-foreground',
				'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
			)}
		>
			<span className="truncate">
				{lineage.spawnedAt ? (
					<Trans
						i18nKey="detail.origin.spawnedByAt"
						ns="objects"
						values={{ agent: agentName ?? t('detail.origin.anAgent') }}
						components={{ when: <RelativeTime date={lineage.spawnedAt} className="inline" /> }}
					/>
				) : (
					t('detail.origin.spawnedBy', { agent: agentName ?? t('detail.origin.anAgent') })
				)}
			</span>
			<ChevronDown
				size={12}
				aria-hidden
				className={cn(
					'shrink-0 transition-transform duration-180 ease-standard',
					expanded && 'rotate-180',
				)}
			/>
		</button>
	)
}

function OriginBlock({
	lineage,
	agentName,
	agentType,
	workspaceId,
	expanded,
	onToggle,
}: {
	lineage: Lineage
	agentName?: string
	agentType?: string
	workspaceId: string
	expanded: boolean
	onToggle: () => void
}) {
	const { t } = useTranslation('objects')
	// Keyboard contract from the design spec §7: Enter/Space toggles the
	// compact form; Esc collapses when expanded. Handled here so both the
	// compact button and the expanded surface honour the same shortcut.
	const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
		if (event.key === 'Escape' && expanded) {
			event.preventDefault()
			onToggle()
		}
	}

	if (!expanded) {
		return (
			<button
				type="button"
				aria-expanded="false"
				aria-label={t('detail.origin.compactLabel')}
				onClick={onToggle}
				onKeyDown={handleKeyDown}
				data-origin
				data-origin-state="compact"
				className={cn(
					'mt-3.5 flex w-full flex-wrap items-center gap-2 rounded-[11px]',
					'border border-border-subtle bg-surface-sunken px-[11px] py-[9px]',
					'text-left transition-colors duration-180 ease-standard',
					'hover:bg-muted hover:border-border',
					'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
				)}
			>
				<CompactRow lineage={lineage} agentName={agentName} agentType={agentType} />
			</button>
		)
	}

	return (
		<section
			aria-label={t('detail.origin.expandedLabel')}
			data-origin
			data-origin-state="expanded"
			onKeyDown={handleKeyDown}
			className={cn(
				'mt-3.5 flex flex-col gap-3 rounded-[11px] border border-border bg-card p-3',
				'shadow-xs transition-colors duration-180 ease-standard',
			)}
		>
			<button
				type="button"
				aria-expanded="true"
				aria-label={t('detail.origin.collapseLabel')}
				onClick={onToggle}
				className="-mx-1 -mt-1 flex w-[calc(100%+0.5rem)] flex-wrap items-center gap-2 rounded-md px-1 py-1 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
			>
				<CompactRow lineage={lineage} agentName={agentName} agentType={agentType} expanded />
			</button>
			<ExpandedCells lineage={lineage} workspaceId={workspaceId} />
		</section>
	)
}

function CompactRow({
	lineage,
	agentName,
	agentType,
	expanded = false,
}: {
	lineage: Lineage
	agentName?: string
	agentType?: string
	expanded?: boolean
}) {
	const { t } = useTranslation('objects')
	// Mobile wrap: eyebrow on its own line at ≤640px, agent chip + time on
	// the next. Design spec §5 (mobile).
	return (
		<>
			<span className="eyebrow shrink-0 basis-full sm:basis-auto">{t('detail.origin.origin')}</span>
			<span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-[11.5px] leading-[1.45] text-muted-foreground">
				{agentName && (
					<ActorAvatar
						id={lineage.sessionActorId ?? undefined}
						name={agentName}
						type={agentType ?? 'agent'}
						size="sm"
						className="size-5 shrink-0 text-[8.5px]"
					/>
				)}
				{agentName && <span className="shrink-0 font-semibold text-foreground">{agentName}</span>}
				{lineage.conversation?.title ? (
					<>
						<span className="shrink-0">{t('detail.origin.in')}</span>
						<span className="min-w-0 max-w-full truncate font-medium text-brand-subtle-foreground">
							{lineage.conversation.title}
						</span>
					</>
				) : null}
				{lineage.spawnedAt && (
					<span className="shrink-0">
						<Trans
							i18nKey="detail.origin.spawned"
							ns="objects"
							components={{ when: <RelativeTime date={lineage.spawnedAt} className="inline" /> }}
						/>
					</span>
				)}
			</span>
			<ChevronDown
				size={14}
				aria-hidden
				className={cn(
					'shrink-0 text-muted-foreground transition-transform duration-180 ease-standard',
					expanded && 'rotate-180',
				)}
			/>
		</>
	)
}

function ExpandedCells({ lineage, workspaceId }: { lineage: Lineage; workspaceId: string }) {
	const { t } = useTranslation('objects')
	const hasChat = lineage.conversation !== null
	const [sessionOpen, setSessionOpen] = useState(false)
	// Session lives as a Sheet (SessionDetailPanel), not a route, so the
	// Session cell is a button that opens the sheet in place. The session
	// row itself is fetched lazily on first open — no network cost until
	// the user cares.
	const { data: session } = useSession(sessionOpen ? lineage.sessionId : null, workspaceId)

	return (
		<div className="flex flex-col gap-3">
			<div className={cn('grid gap-3', hasChat ? 'sm:grid-cols-2' : 'sm:grid-cols-1')}>
				{hasChat && lineage.conversation && (
					<OriginCell heading={t('detail.origin.chat')}>
						<Link
							to="/$workspaceId/chats/$conversationId"
							params={{ workspaceId, conversationId: lineage.conversation.id }}
							className="block truncate text-[12.5px] font-medium text-foreground hover:text-brand"
						>
							{lineage.conversation.title ?? t('detail.origin.untitledChat')}
						</Link>
					</OriginCell>
				)}
				<OriginCell heading={t('detail.origin.session')}>
					<button
						type="button"
						onClick={() => setSessionOpen(true)}
						className="block w-full truncate text-left text-[12.5px] font-medium text-foreground hover:text-brand focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 rounded"
					>
						{lineage.sessionTitle ?? t('detail.origin.untitledSession')}
					</button>
				</OriginCell>
			</div>
			{hasChat && lineage.conversation && (
				<Link
					to="/$workspaceId/chats/$conversationId"
					params={{ workspaceId, conversationId: lineage.conversation.id }}
					search={
						lineage.conversation.messageId != null
							? { msg: lineage.conversation.messageId }
							: undefined
					}
					className={cn(
						'inline-flex items-center gap-1.5 self-start text-[11.5px] font-medium text-brand',
						'hover:text-brand-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 rounded',
					)}
				>
					{t('detail.origin.openChat')}
				</Link>
			)}
			<p className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
				<Lock size={10} aria-hidden />
				{t('detail.origin.system')}
			</p>
			<SessionDetailPanel
				session={session ?? null}
				workspaceId={workspaceId}
				open={sessionOpen}
				onOpenChange={setSessionOpen}
			/>
		</div>
	)
}

function OriginCell({ heading, children }: { heading: string; children: React.ReactNode }) {
	return (
		<div className="min-w-0 rounded-md border border-border/60 bg-background/60 px-3 py-2">
			<div className="eyebrow mb-1">{heading}</div>
			{children}
		</div>
	)
}
