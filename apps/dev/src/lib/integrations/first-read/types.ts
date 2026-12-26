/**
 * The first read after a tool connects. Four plain results, the same ones PostHog's first data
 * check already used:
 *  - rows: the read worked and came back with data
 *  - empty: the read worked and came back with nothing
 *  - error: the read failed (the key or sign-in was refused, or the tool did not answer)
 *  - not_checked: no safe read could be run, and the message says why
 */
export type FirstReadResult = 'rows' | 'empty' | 'error' | 'not_checked'

export interface FirstReadOutcome {
	result: FirstReadResult
	/** How many rows came back. Null unless the result is rows or empty. Never any row content. */
	rows: number | null
	/** One plain sentence for the screen. Null when the result is rows. Never raw error text. */
	message: string | null
}

/** What is saved on the connection, at integrations.config.first_read. */
export interface StoredFirstRead extends FirstReadOutcome {
	/** ISO time of the read. */
	checked_at: string
}
