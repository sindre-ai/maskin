import { DraftReadOnlyBox } from '@/components/shared/draft-text-editor'
import { ObjectPreviewMeta } from '@/components/shared/object-preview-meta'
import { Button } from '@/components/ui/button'
import { useSendMessage } from '@/hooks/use-conversation'
import { api } from '@/lib/api'
import { cn } from '@/lib/cn'
import {
	type BatchDraft,
	type BatchResult,
	approveDraftBatch,
	batchApprovedMessage,
} from '@/lib/draft-batch'
import { queryKeys } from '@/lib/query-keys'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, Check } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

/** A tap this soon after "Read all drafts to approve" opened the text is the same double tap, not a yes. */
const REVEAL_SETTLE_MS = 500

interface DraftBatchCardProps {
	workspaceId: string
	conversationId: string
	/** The agent whose message holds the card; it is mentioned in the one note that tells it, so it wakes. */
	agentId: string
	/** Up to ten drafts, in the order the message links them. */
	objectIds: readonly string[]
}

/**
 * One card for several drafts in a chat: each with who it goes to, its subject and its text, and
 * one button for all of them. Any text cut at 12 lines must be opened first (the first tap opens
 * every cut draft and sends nothing); the next tap approves each draft at the fingerprint it
 * showed, so a draft edited since is left out and named while the others go through. The agent is
 * told once, with a hidden message that mentions it, which drafts were approved.
 */
export function DraftBatchCard({
	workspaceId,
	conversationId,
	agentId,
	objectIds,
}: DraftBatchCardProps) {
	const { t } = useTranslation('chats')
	const queryClient = useQueryClient()
	const objects = useQueries({
		queries: objectIds.map((id) => ({
			queryKey: queryKeys.objects.detail(id),
			queryFn: () => api.objects.get(id),
		})),
	})
	const sendMessage = useSendMessage(conversationId, workspaceId)
	const [overflowing, setOverflowing] = useState<ReadonlySet<string>>(new Set())
	const [revealedKey, setRevealedKey] = useState<string | null>(null)
	const revealedAt = useRef(0)
	const [pending, setPending] = useState(false)
	const [result, setResult] = useState<BatchResult | null>(null)
	const [error, setError] = useState(false)

	const rows = objects.flatMap((q) => {
		const object = q.data
		return object?.preview && object.workspaceId === workspaceId
			? [{ object, preview: object.preview }]
			: []
	})
	// Waiting for a yes: not sent, not approved, and nothing missing.
	const waiting: BatchDraft[] = rows
		.filter(({ preview }) => {
			const state = preview.delivery?.state
			return state !== 'sent' && state !== 'approved' && preview.missing.length === 0
		})
		.map(({ object, preview }) => ({
			objectId: object.id,
			type: object.type,
			title: object.title ?? '',
			preview,
		}))
	// The fingerprints on screen: opening the text is remembered for exactly these, so a draft
	// that changes underneath the reader is cut again.
	const key = waiting.map((d) => `${d.objectId}:${d.preview.content_hash}`).join(',')
	const gated = waiting.some((d) => overflowing.has(d.objectId)) && revealedKey !== key

	const setOverflow = (id: string, on: boolean) =>
		setOverflowing((prev) => {
			if (prev.has(id) === on) return prev
			const next = new Set(prev)
			if (on) next.add(id)
			else next.delete(id)
			return next
		})

	const approveAll = async () => {
		if (pending || waiting.length === 0) return
		if (gated) {
			revealedAt.current = Date.now()
			setRevealedKey(key)
			return
		}
		if (Date.now() - revealedAt.current < REVEAL_SETTLE_MS) return
		setPending(true)
		setError(false)
		try {
			const outcome = await approveDraftBatch(waiting)
			setResult(outcome)
			for (const draft of waiting) {
				queryClient.invalidateQueries({ queryKey: queryKeys.objects.detail(draft.objectId) })
			}
			if (outcome.approved.length > 0) {
				// Hidden, like Skip: the agent hears it, the chat does not draw it. The mention wakes
				// the agent, as the single card does from the server.
				sendMessage.mutate({
					content: batchApprovedMessage(outcome),
					metadata: {
						hidden_from_chat: true,
						mentions: [agentId],
						context_objects: outcome.approved.map((d) => ({
							id: d.objectId,
							type: d.type,
							title: d.title.slice(0, 500),
						})),
					},
				})
			}
		} catch {
			setError(true)
		} finally {
			setPending(false)
		}
	}

	if (rows.length === 0) return null
	const changed = new Set(result?.changed.map((d) => d.objectId))
	const failed = new Set(result?.failed.map((d) => d.objectId))
	const settledCount = rows.length - waiting.length

	return (
		<div
			data-draft-batch=""
			className="@container not-prose mt-2 max-w-[660px] overflow-hidden rounded-xl border border-border bg-card"
		>
			<p className="border-b border-border px-3 py-2 text-sm font-semibold text-foreground">
				{t('draftBatchCard.drafts', { count: rows.length })}
				<span className="font-normal text-muted-foreground">
					{settledCount > 0 ? ` · ${t('draftBatchCard.countDone', { count: settledCount })}` : ''}
				</span>
			</p>
			<ul className="divide-y divide-border">
				{rows.map(({ object, preview }) => {
					const state = preview.delivery?.state
					const settled = state === 'sent' || state === 'approved'
					const note = settled
						? null
						: changed.has(object.id)
							? t('draftBatchCard.changedAfterThisCardWasShown')
							: failed.has(object.id)
								? t('draftBatchCard.couldNotApproveTryAgain')
								: preview.missing.length > 0
									? t('draftBatchCard.cannotBeApprovedYetMissing', {
											missing: preview.missing.join(', '),
										})
									: null
					return (
						<li key={object.id} className="flex flex-col gap-1 px-3 py-2">
							<p className="flex items-center gap-2 text-[13px] font-semibold text-foreground">
								{settled ? <Check size={14} aria-hidden className="shrink-0" /> : null}
								<span className="min-w-0 break-words">
									{object.title || t('draftBatchCard.untitled')}
								</span>
								{settled ? (
									<span className="shrink-0 text-xs font-normal text-muted-foreground">
										{state === 'sent'
											? t('draftBatchCard.sent')
											: t('draftBatchCard.approvedWaitingForSend')}
									</span>
								) : null}
							</p>
							{settled ? null : (
								<>
									<ObjectPreviewMeta preview={preview} />
									<BatchText
										text={preview.body}
										hash={preview.content_hash}
										open={revealedKey === key}
										onOverflow={(on) => setOverflow(object.id, on)}
									/>
								</>
							)}
							{note ? (
								<p role="alert" className="text-xs text-destructive">
									{note}
								</p>
							) : null}
						</li>
					)
				})}
			</ul>
			{waiting.length > 0 ? (
				<div
					aria-live="polite"
					className={cn('flex flex-wrap items-center justify-end gap-2 px-3 pb-3 pt-1')}
				>
					{error ? (
						<span role="alert" className="mr-auto text-xs text-destructive">
							{t('draftBatchCard.couldNotApproveTryAgain')}
						</span>
					) : null}
					<Button type="button" size="sm" disabled={pending} onClick={approveAll}>
						{gated
							? t('draftBatchCard.readAllDraftsToApprove')
							: t('draftBatchCard.approveDrafts', { count: waiting.length })}
						<ArrowRight size={14} aria-hidden />
					</Button>
				</div>
			) : null}
		</div>
	)
}

/** One draft's text, cut at 12 lines until the card is opened; reports whether it is taller than the cut. */
function BatchText({
	text,
	hash,
	open,
	onOverflow,
}: {
	text: string
	hash: string
	open: boolean
	onOverflow: (overflowing: boolean) => void
}) {
	const ref = useRef<HTMLDivElement>(null)
	const [over, setOver] = useState(false)
	// biome-ignore lint/correctness/useExhaustiveDependencies: measure again when the text changes
	useLayoutEffect(() => {
		const el = ref.current
		if (!el || open) return
		const measure = () => {
			const tall = el.scrollHeight > el.clientHeight + 1
			setOver(tall)
			onOverflow(tall)
		}
		measure()
		if (typeof ResizeObserver === 'undefined') return
		const observer = new ResizeObserver(measure)
		observer.observe(el)
		return () => observer.disconnect()
	}, [open, hash, text])
	return <DraftReadOnlyBox text={text} clamped={!open} fade={!open && over} textRef={ref} />
}
