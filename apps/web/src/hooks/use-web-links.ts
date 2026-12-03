import type { WebLinkContextValue } from '@/components/chat/web-link'
import { useLinkPreviewRemoval } from '@/hooks/use-link-preview-removal'
import type { MessageResponse } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { LINK_PREVIEW_WAIT_MS, linkPreviewsOf, sentAtOf } from '@/lib/link-previews'
import { useCallback, useEffect, useMemo, useState } from 'react'

/**
 * What one message tells its web links: its saved entries, when it was sent, whether the reader
 * sent it, and the Remove preview and Undo actions. A card that is still loading is given a clock
 * so it settles on "No preview" six seconds after the message time without any other update.
 */
export function useWebLinks(message: MessageResponse, workspaceId: string): WebLinkContextValue {
	const previews = useMemo(() => linkPreviewsOf(message.metadata), [message.metadata])
	const sentAt = sentAtOf(message.createdAt)
	const [now, setNow] = useState(() => Date.now())
	const [removedHere, setRemovedHere] = useState<ReadonlySet<string>>(new Set())
	const removal = useLinkPreviewRemoval(message.conversationId, workspaceId)
	const waiting = previews.some((p) => p.status === 'pending')

	useEffect(() => {
		if (!waiting || sentAt === null) return
		const left = sentAt + LINK_PREVIEW_WAIT_MS - Date.now()
		if (left <= 0) {
			setNow(Date.now())
			return
		}
		const timer = setTimeout(() => setNow(Date.now()), left + 20)
		return () => clearTimeout(timer)
	}, [waiting, sentAt])

	const { mutate } = removal
	const change = useCallback(
		(url: string, removed: boolean) => {
			setRemovedHere((prev) => {
				const next = new Set(prev)
				if (removed) next.add(url)
				else next.delete(url)
				return next
			})
			mutate({ messageId: message.id, url, removed })
		},
		[mutate, message.id],
	)

	const isSender = message.actorId === getStoredActor()?.id && message.id > 0
	return useMemo(
		() => ({
			previews,
			sentAt,
			now,
			isSender,
			removedHere,
			remove: (url) => change(url, true),
			undo: (url) => change(url, false),
		}),
		[previews, sentAt, now, isSender, removedHere, change],
	)
}
