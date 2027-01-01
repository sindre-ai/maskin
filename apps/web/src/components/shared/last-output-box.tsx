import { getLatestActivityPreview } from '@/components/agents/session-log-transcript'
import { useSessionLogs } from '@/hooks/use-sessions'
import { cn } from '@/lib/cn'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

interface LastOutputBoxProps {
	sessionId: string
	workspaceId: string
	/** False once the session's logs are past the 30 day cleanup: the box is then never drawn. */
	logsKept: boolean
	/** Poll while the session is still running. */
	live?: boolean
	className?: string
}

/**
 * The agent's last line of output for a session linked to an object. It is drawn only when the
 * session's log is still kept and has something to say; otherwise it renders nothing, never an
 * empty box. Shared by the Timeline, the stalled banner and the work-state popover.
 */
export function LastOutputBox({
	sessionId,
	workspaceId,
	logsKept,
	live = false,
	className,
}: LastOutputBoxProps) {
	const { t } = useTranslation('leftovers')
	const { data: logs } = useSessionLogs(sessionId, workspaceId, logsKept, { live })
	const preview = useMemo(
		() => (logsKept ? getLatestActivityPreview(logs ?? []) : null),
		[logsKept, logs],
	)
	if (!preview) return null
	return (
		<div
			className={cn(
				'min-w-0 rounded-md bg-muted/60 px-2.5 py-1.5 text-xs text-muted-foreground',
				className,
			)}
		>
			<span className="font-semibold text-foreground">{t('mergechat.lastOutput')}</span>
			<span className="mx-1.5" aria-hidden="true">
				·
			</span>
			<span className="break-words">{preview}</span>
		</div>
	)
}
