import { useConversation } from '@/hooks/use-conversation'
import { Info } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/** The fixed line at the top of the customer's copy of the support chat (English source). Same words on the iPhone. */
export const EXTERNAL_NOTICE_COPY =
	'People from Maskin in this chat can read it, and nothing else in your workspace.'

/**
 * Shown above the customer's copy of a support chat (the one titled Talk to the Maskin team), so
 * the person knows who can read it. Nothing is shown in any other chat, including our own copy.
 */
export function ExternalNotice({
	workspaceId,
	conversationId,
}: {
	workspaceId: string
	conversationId: string
}) {
	const { t } = useTranslation('chats')
	const { data: conversation } = useConversation(conversationId, workspaceId)
	if (conversation?.external !== 'customer') return null
	return (
		<div
			data-testid="external-notice"
			className="mx-[var(--chat-gut)] mb-2 flex items-center gap-2 rounded-lg bg-secondary px-3 py-1.5 text-[13px] text-muted-foreground"
		>
			<Info size={14} aria-hidden className="shrink-0" />
			<span className="min-w-0 flex-1">{t('externalNotice.notice')}</span>
		</div>
	)
}
