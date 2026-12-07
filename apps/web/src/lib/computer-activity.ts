import type { SessionLogResponse } from '@/lib/api'
import { parseChatLine } from '@/lib/chat-stream'
import { baseToolName } from '@/lib/plain-activity'

export interface ComputerActivityRow {
	id: string
	kind: 'command' | 'file'
	/** What happened, in plain words. */
	sentence: string
	/** The command or the file path, shown in mono. */
	detail: string
	at: string | null
}

const MAX_DETAIL = 200

function field(input: unknown, key: string): string | null {
	if (typeof input !== 'object' || input === null) return null
	const value = (input as Record<string, unknown>)[key]
	return typeof value === 'string' && value.trim() ? value : null
}

function oneLine(text: string): string {
	const flat = text.replace(/\s+/g, ' ').trim()
	return flat.length > MAX_DETAIL ? `${flat.slice(0, MAX_DETAIL - 1)}…` : flat
}

/**
 * The commands an agent ran and the files it read, from a session's log rows, oldest first.
 * The session stream holds what each tool was given but not what it returned, so there is no
 * output here. A command on the agent's computer (desktop_run) and one in its own sandbox
 * (Bash) read the same: both are "Ran a command".
 */
export function computerActivityRows(logs: SessionLogResponse[]): ComputerActivityRow[] {
	const rows: ComputerActivityRow[] = []
	for (const log of logs) {
		if (log.stream !== 'stdout') continue
		parseChatLine(log.content).forEach((event, index) => {
			if (event.kind !== 'tool_use') return
			const tool = baseToolName(event.name)
			const command =
				tool === 'desktop_run' || tool === 'Bash' ? field(event.input, 'command') : null
			const file = tool === 'Read' ? field(event.input, 'file_path') : null
			if (command) {
				rows.push({
					id: `${log.id}-${index}`,
					kind: 'command',
					sentence: 'Ran a command',
					detail: oneLine(command),
					at: log.createdAt,
				})
			} else if (file) {
				rows.push({
					id: `${log.id}-${index}`,
					kind: 'file',
					sentence: 'Read a file',
					detail: oneLine(file),
					at: log.createdAt,
				})
			}
		})
	}
	return rows
}
