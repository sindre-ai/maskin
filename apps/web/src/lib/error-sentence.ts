/**
 * The sentence to show a person for a failed request: the reason the server gave, or the
 * fallback when the error carries none (a bare throw, an empty message).
 */
export function errorSentence(err: unknown, fallback: string): string {
	return err instanceof Error && err.message.trim() ? err.message : fallback
}
