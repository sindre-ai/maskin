import type { FirstReadOutcome } from './types'

/**
 * The words the connect screen and the agent tool show for a first read. One place, so web and
 * iPhone say the same thing. No raw error text ever goes in here, and never a key or any row content.
 * PostHog keeps its own wording (posthog/first-data-check.ts).
 */
export const FIRST_READ_MESSAGES = {
	empty: (label: string) =>
		`${label} is connected but nothing came back on the first read. There may be no data in it yet.`,
	rejected: (label: string) =>
		`${label} did not accept this connection. Reconnect it under Settings, Integrations.`,
	unreadable: (label: string) =>
		`We could not read from ${label} right now. Check the connection and that it can see your data.`,
	uncountable: (label: string) =>
		`${label} answered, but we could not tell whether the answer holds data.`,
	noSafeRead: (label: string) =>
		`${label} has no read we can run for you without choosing something first, such as a board, a folder or a project.`,
	customerAddress: (label: string) =>
		`${label} lives at an address you chose, so no first read was run.`,
	ownServer: (label: string) =>
		`Maskin reads ${label} through its own tools, and no first read is set up for it yet.`,
	notReadable: (label: string) =>
		`${label} does not have a read tool, so there is nothing to check.`,
} as const

export const rowsOutcome = (rows: number): FirstReadOutcome => ({
	result: rows > 0 ? 'rows' : 'empty',
	rows,
	message: null,
})

export const withMessage = (outcome: FirstReadOutcome, message: string): FirstReadOutcome => ({
	...outcome,
	message,
})

export const errorOutcome = (message: string): FirstReadOutcome => ({
	result: 'error',
	rows: null,
	message,
})

export const notChecked = (message: string): FirstReadOutcome => ({
	result: 'not_checked',
	rows: null,
	message,
})
