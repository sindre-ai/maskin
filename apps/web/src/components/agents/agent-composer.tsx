import { Composer } from '@/components/chat/chat'
import { useCreateConversation } from '@/hooks/use-conversations'
import { deriveEntryAgentRole, trackChatSessionStarted } from '@/lib/analytics'
import type { ActorResponse, MessageMetadata } from '@/lib/api'
import { EMPTY_CHAT_SELECTION, chatSelectionReducer } from '@/lib/chat-selection'
import { useWorkspace } from '@/lib/workspace-context'
import { useNavigate } from '@tanstack/react-router'
import { type ReactNode, useCallback, useReducer } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

/**
 * Bottom composer on agent detail (mockup 2506–2516) — "Message {name}…".
 *
 * Sends via `useCreateConversation` with `direct: true`, so the message lands in
 * the person's one direct message with this agent (the backend gets or creates
 * it) instead of a new chat on every send. The row
 * shows up in the Chats list and the reply thread is where the user sees the
 * agent respond. The conversation responder (`apps/dev/src/services/
 * conversation-responder.ts`) spawns the underlying agent session behind the
 * conversation, so this preserves the "starts a session" outcome while fixing
 * the defect where the session ran but no chat row was ever created (Sebk
 * reported this twice; the second recurrence promoted it to a P1 fix).
 *
 * Deliberately not wired to `api.actors.run`: run resumes a paused session and
 * no-ops when one is already live (apps/dev/src/routes/actors.ts:1265–1290),
 * which would silently swallow what was just typed.
 */
export function AgentComposer({
	agent,
	leading,
	placeholder,
	attachAtEnd,
}: {
	agent: ActorResponse
	/** Sits first inside the bar (the item page's Comment / Message chip). */
	leading?: ReactNode
	placeholder?: string
	/** The + menu follows the box, so Tab reaches the box first. */
	attachAtEnd?: boolean
}) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const navigate = useNavigate()
	const createConversation = useCreateConversation(workspaceId)
	const [selection, dispatchSelection] = useReducer(chatSelectionReducer, EMPTY_CHAT_SELECTION)

	const onSend = useCallback(
		async (content: string) => {
			const metadata: MessageMetadata = {}
			if (selection.files.length > 0) {
				metadata.attachments = selection.files.map((f) => ({
					file_id: f.fileId,
					name: f.name,
					mime_type: f.mimeType ?? 'application/octet-stream',
					size_bytes: f.sizeBytes,
				}))
			}
			if (selection.objects.length > 0) {
				metadata.context_objects = selection.objects.map((o) => ({
					id: o.id,
					...(o.title ? { title: o.title } : {}),
					...(o.type ? { type: o.type } : {}),
				}))
			}
			if (selection.notifications.length > 0) {
				metadata.context_notifications = selection.notifications.map((n) => ({
					id: n.id,
					...(n.title ? { title: n.title } : {}),
				}))
			}

			let conversation: Awaited<ReturnType<typeof createConversation.mutateAsync>>
			try {
				conversation = await createConversation.mutateAsync({
					// Only used when the DM is created (first send); a chat started on
					// purpose from "New Conversation" stays topical and sends no flag.
					title: agent.name,
					participant_actor_ids: [agent.id],
					direct: true,
					initial_message: content,
					...(Object.keys(metadata).length > 0 ? { initial_message_metadata: metadata } : {}),
				})
			} catch {
				// Thrown, not toasted: the composer renders a failed send inline and
				// keeps the draft so the message can be retried without retyping.
				throw new Error(t('agentComposer.startFailed', { name: agent.name }))
			}

			trackChatSessionStarted({
				entity_id: conversation.id,
				entity_type: 'session',
				entry_point: 'agent_one_shot',
				entry_agent_role: deriveEntryAgentRole(agent.name),
				participant_count: 1,
			})
			dispatchSelection({ type: 'clear_all' })
			toast.success(t('agentComposer.pickedUp', { name: agent.name }))
			navigate({
				to: '/$workspaceId/chats/$conversationId',
				params: { workspaceId, conversationId: conversation.id },
			})
		},
		[agent.id, agent.name, createConversation, navigate, selection, workspaceId, t],
	)

	return (
		<div className="pb-2" data-testid="agent-composer">
			<Composer
				workspaceId={workspaceId}
				onSend={onSend}
				allowAttachmentOnly
				disabled={false}
				pending={false}
				surface="pulse-bar"
				placeholder={placeholder ?? t('agentComposer.placeholder', { name: agent.name })}
				leading={leading}
				attachAtEnd={attachAtEnd}
				textareaLabel={t('agentComposer.label', { name: agent.name })}
				selection={selection}
				onDispatchSelection={dispatchSelection}
				onRemoveAgent={(id) => dispatchSelection({ type: 'remove_agent', id })}
				onRemoveObject={(id) => dispatchSelection({ type: 'remove_object', id })}
				onRemoveNotification={(id) => dispatchSelection({ type: 'remove_notification', id })}
				onRemoveFile={(fileId) => dispatchSelection({ type: 'remove_file', fileId })}
			/>
			<p className="mt-1.5 px-1 text-[11.5px] text-muted-foreground">
				{t('agentComposer.hint', { name: agent.name })}
			</p>
		</div>
	)
}
