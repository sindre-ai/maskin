import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { useCanWrite } from '@/hooks/use-can-write'
import { useRetryMessage } from '@/hooks/use-conversation'
import type { MessageResponse } from '@/lib/api'
import i18n from 'i18next'
import { AlertTriangle, Loader2, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/**
 * A permanent failure: the plain line is the message body, the provider's own text is kept for the
 * fold. The subscription-moved notice is also marked permanent, but the server already answers that
 * message again on the new subscription, so it keeps its own text and gets no Retry.
 */
export function isPermanentFailure(message: MessageResponse): boolean {
	const output = message.metadata?.final_output
	return (
		message.actorType === 'agent' &&
		message.kind === 'message' &&
		output?.error_kind === 'permanent' &&
		!('subscription_moved_to' in output)
	)
}

const CAUSE_MAX_LENGTH = 160

/**
 * The cause line: the first line of the provider's own text, cut short. The full text stays in the
 * Details fold. With nothing kept, the plain fallback.
 */
export function failureCause(detail: string | undefined): string {
	const first = detail?.trim().split('\n')[0]?.trim() ?? ''
	if (!first) return i18n.t('failedTurnNotice.somethingWentWrong', { ns: 'chats' })
	const cut = first.length > CAUSE_MAX_LENGTH ? `${first.slice(0, CAUSE_MAX_LENGTH - 1)}…` : first
	return /[.!?]$/.test(cut) ? cut : `${cut}.`
}

/**
 * One card for a turn that failed for good: who could not finish, why, the raw error behind a closed
 * Details fold, and a single Try again that asks the same agent to answer the person's message again.
 * It stands in for the plain "Maskin could not run this" line, which stays as the stored message body.
 */
export function FailedTurnNotice({
	message,
	workspaceId,
	onRetried,
}: {
	message: MessageResponse
	workspaceId: string
	onRetried?: (message: MessageResponse) => void
}) {
	const { t } = useTranslation('chats')
	const canWrite = useCanWrite()
	const retryMessage = useRetryMessage(message.conversationId, workspaceId)
	const detail = message.metadata?.final_output?.error_detail
	const turnMessageId = message.metadata?.final_output?.message_id ?? message.id
	// The server says "Nothing was created." only when the turn ran no tools.
	const nothingCreated = message.content.includes('Nothing was created.')
	const cause = failureCause(detail)
	return (
		<div
			role="alert"
			className="mt-1.5 flex flex-col gap-2 rounded-lg bg-status-failed-bg p-3 text-status-failed-text"
		>
			<div className="flex items-center gap-2 text-[13px] font-semibold">
				<AlertTriangle size={14} className="shrink-0" aria-hidden />
				{t('failedTurnNotice.couldntFinish', { name: message.actorName })}
			</div>
			<p className="text-[13px] leading-[1.4]">
				{cause}
				{nothingCreated ? ` ${t('failedTurnNotice.nothingWasCreated')}` : ''}
			</p>
			{detail ? (
				<details className="group text-[12.5px]">
					<summary className="min-h-8 cursor-pointer select-none py-1.5 hover:text-foreground">
						{t('failedTurnNotice.details')}
					</summary>
					<pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/60 p-2 font-mono text-[11.5px] text-foreground">
						{detail}
					</pre>
				</details>
			) : null}
			<div className="flex justify-end">
				<ViewerTooltip>
					<Button
						type="button"
						size="sm"
						className="min-h-8"
						disabled={retryMessage.isPending || !canWrite}
						onClick={() =>
							retryMessage.mutate(
								{ messageId: turnMessageId, agentId: message.actorId ?? undefined },
								{ onSuccess: () => onRetried?.(message) },
							)
						}
					>
						{retryMessage.isPending ? (
							<Loader2 className="animate-spin" aria-hidden />
						) : (
							<RotateCcw aria-hidden />
						)}
						{retryMessage.isPending
							? t('failedTurnNotice.tryingAgain')
							: t('failedTurnNotice.tryAgain')}
					</Button>
				</ViewerTooltip>
			</div>
		</div>
	)
}
