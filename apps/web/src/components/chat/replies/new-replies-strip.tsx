import { ActorAvatar } from '@/components/shared/actor-avatar'
import { Button } from '@/components/ui/button'
import { useMarkThreadRead, useReplyThreads } from '@/hooks/use-conversation'
import { trackEvent } from '@/lib/analytics'
import { cn } from '@/lib/cn'
import { nextUnreadThread, unreadThreadsOldestFirst } from '@/lib/message-threads'
import { Check, ChevronDown, MessageSquare } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

/** How long the ring on a chip stays before it fades (the fade itself is the chip's own 1s). */
const RING_HOLD_MS = 800
const RING_CLASSES = ['ring-[3px]', 'ring-brand']

/** A load faster than this shows nothing, so a chat without unread threads does not jump on open. */
const LOADING_DELAY_MS = 300

/**
 * Rings the chip once so the eye lands on it: three px of brand ring that fades out. Nothing under
 * reduced motion, where the scroll and the focus are enough.
 */
function ringOnce(chip: HTMLElement) {
	if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
	chip.classList.add(...RING_CLASSES)
	window.setTimeout(() => chip.classList.remove(...RING_CLASSES), RING_HOLD_MS)
}

/**
 * The line under a chat's header that says how many reply threads have news and jumps to them.
 * Shows nothing when every thread is read, a placeholder while the threads load, and a Retry when
 * they could not be loaded. Next goes to the oldest unread chip and then on to the next one;
 * Mark all read clears every thread's news at once.
 */
export function NewRepliesStrip({
	workspaceId,
	conversationId,
	onOpenThread,
}: {
	workspaceId: string
	conversationId: string
	/** Opens a thread whose chip is not in the loaded part of the chat. */
	onOpenThread: (rootId: number) => void
}) {
	const { t } = useTranslation('leftovers')
	const { data, isLoading, isError, refetch } = useReplyThreads(workspaceId, { conversationId })
	const markRead = useMarkThreadRead(conversationId, workspaceId)
	const lastVisited = useRef<number | null>(null)
	const unread = unreadThreadsOldestFirst(data?.threads ?? [])
	const [showLoading, setShowLoading] = useState(false)
	useEffect(() => {
		if (!isLoading) {
			setShowLoading(false)
			return
		}
		const timer = window.setTimeout(() => setShowLoading(true), LOADING_DELAY_MS)
		return () => window.clearTimeout(timer)
	}, [isLoading])

	if (isLoading) {
		if (!showLoading) return null
		return (
			<div
				aria-hidden
				data-testid="new-replies-strip-loading"
				className="mx-[var(--chat-gut)] mb-2 h-8 animate-pulse rounded-lg bg-secondary motion-reduce:animate-none"
			/>
		)
	}
	if (isError) {
		return (
			<output
				data-testid="new-replies-strip-error"
				className="mx-[var(--chat-gut)] mb-2 flex items-center gap-2 rounded-lg bg-status-failed-bg px-3 py-1.5 text-[13px] text-status-failed-text"
			>
				<span className="min-w-0 flex-1 truncate">{t('leftovers:mergechat.strip.loadFailed')}</span>
				<Button
					type="button"
					variant="link"
					size="sm"
					className="h-auto p-0 text-[13px] font-semibold text-status-failed-text pointer-coarse:min-h-11"
					onClick={() => refetch()}
				>
					{t('leftovers:mergechat.strip.retry')}
				</Button>
			</output>
		)
	}
	if (unread.length === 0) return null

	// Who replied: the newest repliers across the unread threads, one avatar each, three at most.
	const repliers = new Map<string, { id: string; name: string; type: string }>()
	for (const t of [...unread].reverse()) {
		const actor = t.lastReply
		if (!actor || repliers.has(actor.actorId)) continue
		repliers.set(actor.actorId, { id: actor.actorId, name: actor.actorName, type: actor.actorType })
	}
	const who = [...repliers.values()].slice(0, 3)
	const text = t('leftovers:mergechat.strip.threadsWithNew', { count: unread.length })

	const goNext = () => {
		const target = nextUnreadThread(unread, lastVisited.current)
		if (!target) return
		lastVisited.current = target.root.id
		trackEvent('thread_strip_next', { unread_threads: unread.length })
		const chip = document.querySelector<HTMLElement>(
			`[data-message-id="${target.root.id}"] [data-thread-pill]`,
		)
		if (!chip) {
			onOpenThread(target.root.id)
			return
		}
		const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
		chip.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' })
		chip.focus({ preventScroll: true })
		ringOnce(chip)
	}

	const markAll = () => {
		trackEvent('thread_strip_mark_all_read', { unread_threads: unread.length })
		lastVisited.current = null
		for (const t of unread) {
			markRead.mutate({ rootId: t.root.id, lastReadMessageId: t.thread.lastReplyId })
		}
	}

	return (
		<output
			data-testid="new-replies-strip"
			className="mx-[var(--chat-gut)] mb-2 flex items-center gap-2 rounded-lg bg-brand-subtle px-3 py-1.5 text-[13px] text-brand-subtle-foreground"
		>
			<MessageSquare size={14} aria-hidden className="shrink-0" />
			<span className="hidden shrink-0 items-center sm:flex">
				{who.map((p, index) => (
					<ActorAvatar
						key={p.id}
						id={p.id}
						name={p.name}
						type={p.type}
						className={cn('size-5 ring-2 ring-brand-subtle', index > 0 && '-ml-1.5')}
					/>
				))}
			</span>
			<span className="min-w-0 flex-1 truncate font-semibold">{text}</span>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="h-6 shrink-0 gap-1 px-2 text-[11.5px] font-semibold text-brand-subtle-foreground hover:bg-brand/10 hover:text-brand-subtle-foreground pointer-coarse:h-11 pointer-coarse:min-w-11"
				aria-label={t('leftovers:mergechat.strip.nextAria')}
				onClick={goNext}
			>
				<ChevronDown size={14} aria-hidden />
				<span className="max-sm:sr-only">{t('leftovers:mergechat.strip.next')}</span>
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="h-6 shrink-0 gap-1 px-2 text-[11.5px] font-medium text-brand-subtle-foreground hover:bg-brand/10 hover:text-brand-subtle-foreground pointer-coarse:h-11 pointer-coarse:min-w-11"
				aria-label={t('leftovers:mergechat.strip.markAllRead')}
				onClick={markAll}
			>
				<Check size={14} aria-hidden />
				<span className="max-sm:sr-only">{t('leftovers:mergechat.strip.markAllRead')}</span>
			</Button>
		</output>
	)
}
