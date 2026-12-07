/**
 * Masks secrets in a session's log lines before they are stored.
 *
 * Two layers. First, the Keychain keys a session was given: a key reaches the agent as a
 * KEYCHAIN_BYO_APIKEY_ env var, and if the agent prints it or hands it to a tool, the value
 * would sit in plain text in session_logs. Those values are read once, at launch, and held
 * here in memory for that session only: never written, logged or measured. Second, token-shaped
 * strings (GitHub, Anthropic, Slack tokens, JWTs and the like), masked for EVERY session,
 * including one that was given no key.
 * This limits what is stored. The model has already seen anything it printed.
 */
import { createKeychainMasker, redactTokenShapes } from '@maskin/shared'

export class SessionLogRedactor {
	private maskers = new Map<string, (text: string) => string>()

	/** Hold the key values a session was launched with. A relaunch replaces the earlier set. */
	register(sessionId: string, keychainEnv: Record<string, string>): void {
		const masker = createKeychainMasker(keychainEnv)
		if (masker) this.maskers.set(sessionId, masker)
		else this.maskers.delete(sessionId)
	}

	/**
	 * The text with this session's keys (if any) swapped for a placeholder naming the credential,
	 * then token-shaped strings masked. The token-shape mask always runs: a token minted from a key
	 * is not the key, and a session with no key can still print a token it read somewhere.
	 */
	redact(sessionId: string, text: string): string {
		const mask = this.maskers.get(sessionId)
		return redactTokenShapes(mask ? mask(text) : text)
	}

	forget(sessionId: string): void {
		this.maskers.delete(sessionId)
	}
}

export const sessionLogRedactor = new SessionLogRedactor()
