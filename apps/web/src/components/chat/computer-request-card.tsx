import {
	REQUEST_CARD,
	REQUEST_CARD_BODY,
	REQUEST_CARD_BUTTON,
	REQUEST_CARD_TITLE,
} from '@/components/chat/request-card-styles'
import { ExpandableDesktop } from '@/components/desktop/expandable-desktop'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { useCanWrite } from '@/hooks/use-can-write'
import { useCardAnswer, useSendMessage } from '@/hooks/use-conversation'
import { useSendSessionInput } from '@/hooks/use-sessions'
import type { MessageComputerRequest } from '@/lib/api'
import { Monitor } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

interface ComputerRequestCardProps {
	workspaceId: string
	conversationId: string
	/** The message this card is drawn in. */
	messageId: number
	/** The agent that asked. Its own computer is the one shown: the card cannot name another. */
	agentId: string
	agentName: string
	request: MessageComputerRequest
}

/** What a Done press tells the agent. Sent as a hidden nudge, so the chat does not show it. */
export const COMPUTER_DONE_MESSAGE =
	"Done: I've finished on the computer. Please take a screenshot and carry on."

type Phase = 'idle' | 'open' | 'done'

/**
 * The card an agent puts in chat via `show_computer` when it needs a person to act on
 * its computer (a 2FA prompt, a CAPTCHA, a confirmation). It says what to do and opens
 * the agent's live computer right in the chat. Done is what hands control
 * back: it posts a message, which is what wakes the agent. To skip it, the person just writes.
 *
 * It never connects by itself. A chat can hold many of these, and scrolling back past an
 * old one must not wake a computer, so the view only opens when the person asks.
 */
export function ComputerRequestCard({
	workspaceId,
	conversationId,
	messageId,
	agentId,
	agentName,
	request,
}: ComputerRequestCardProps) {
	const { t } = useTranslation('chats')
	const sendMessage = useSendMessage(conversationId, workspaceId)
	// A helper another agent started is not in this chat: Done goes to its own session.
	const sendInput = useSendSessionInput(workspaceId)
	// Done sends a message to the agent, which a viewer cannot do.
	const canWrite = useCanWrite()
	const [localPhase, setPhase] = useState<Phase>('idle')
	const answered = useCardAnswer(conversationId, workspaceId, messageId) === 'done'
	const phase: Phase = answered ? 'done' : localPhase

	const done = () => {
		setPhase('done')
		if (request.reply_to_session) {
			sendInput.mutate({
				id: request.session_id,
				content: COMPUTER_DONE_MESSAGE,
				card_answer: { message_id: messageId, outcome: 'done' },
				conversationId,
			})
			return
		}
		sendMessage.mutate({
			// Plain text: a person's own message is not rendered as markdown.
			content: COMPUTER_DONE_MESSAGE,
			metadata: {
				hidden_from_chat: true,
				card_answer: { message_id: messageId, outcome: 'done' },
			},
		})
	}

	if (phase === 'done') {
		return (
			<div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-muted/40 px-4 py-3 text-sm">
				<Monitor className="size-4 text-muted-foreground" aria-hidden />
				<span>{t('computerRequestCard.handedBackTo', { name: agentName })}</span>
			</div>
		)
	}

	return (
		<section
			aria-label={t('computerRequestCard.namesComputer', { name: agentName })}
			className={REQUEST_CARD}
		>
			<div className="flex items-start gap-2">
				<Monitor className="mt-0.5 size-4 shrink-0" aria-hidden />
				<div className="min-w-0">
					<h3 className={REQUEST_CARD_TITLE}>
						{t('computerRequestCard.needsYourHelpOnItsComputer', { name: agentName })}
					</h3>
					<p className={REQUEST_CARD_BODY}>{request.task}</p>
				</div>
			</div>

			{phase === 'open' ? (
				<ExpandableDesktop
					workspaceId={workspaceId}
					agentId={agentId}
					agentName={agentName}
					from="chat_request_card"
				/>
			) : null}

			<div className="flex flex-wrap items-center gap-2">
				{phase === 'open' ? (
					<ViewerTooltip>
						<Button
							type="button"
							size="sm"
							className={REQUEST_CARD_BUTTON}
							onClick={done}
							disabled={!canWrite}
						>
							{t('computerRequestCard.done')}
						</Button>
					</ViewerTooltip>
				) : (
					<Button
						type="button"
						size="sm"
						className={REQUEST_CARD_BUTTON}
						onClick={() => setPhase('open')}
					>
						{t('computerRequestCard.openComputer')}
					</Button>
				)}
			</div>
		</section>
	)
}
