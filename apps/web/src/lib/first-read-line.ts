/**
 * The one line a connected tool's row shows about its first read. Same words as the iPhone app
 * (SettingsRowRules.firstReadLine). The backend saves the result at config.first_read with one
 * plain sentence already written (apps/dev first-read/messages.ts), so this only picks what to show:
 *  - rows: a quiet "Data found"
 *  - empty, error, not_checked: the saved sentence, never raw error text
 *  - nothing saved yet (a connection from before the first read existed): no line
 */
export const FIRST_READ_DATA_FOUND = 'Data found'

export function firstReadLine(config: Record<string, unknown> | null | undefined): string | null {
	const firstRead = config?.first_read
	if (!firstRead || typeof firstRead !== 'object') return null
	const { result, message } = firstRead as { result?: unknown; message?: unknown }
	if (result === 'rows') return FIRST_READ_DATA_FOUND
	if (result === 'empty' || result === 'error' || result === 'not_checked') {
		return typeof message === 'string' && message.trim() ? message : null
	}
	return null
}
