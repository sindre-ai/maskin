import { StatusPill } from '@/components/integrations/drive/status-pill'
import type { ToolServerHealth } from '@/lib/api'
import { uiLocale } from '@/lib/ui-language'

/** The time a session reported the failure, in the reader's locale. */
export function formatToolServerFailureTime(at: string): string {
	const date = new Date(at)
	if (Number.isNaN(date.getTime())) return at
	return date.toLocaleString(uiLocale(), { dateStyle: 'medium', timeStyle: 'short' })
}

/** The reason and when, in one line for a tooltip or a note. */
export function toolServerFailureSummary(health: ToolServerHealth): string {
	return `${health.reason} Last seen ${formatToolServerFailureTime(health.at)}.`
}

/**
 * A tool server a session could not start. Separate from "Reconnect needed":
 * that one is about the sign-in on file, this one is about what a session
 * actually found, so a connected integration can still show it.
 */
export function ToolServerFailedBadge({ health }: { health: ToolServerHealth }) {
	return (
		<span title={toolServerFailureSummary(health)} className="shrink-0">
			<StatusPill soft tone="err">
				Failed
			</StatusPill>
		</span>
	)
}

/** The same failure spelled out under the card's name. */
export function ToolServerFailedNote({ health }: { health: ToolServerHealth }) {
	return (
		<p className="text-xs text-error" data-testid="tool-server-failed-note">
			{toolServerFailureSummary(health)}
		</p>
	)
}
