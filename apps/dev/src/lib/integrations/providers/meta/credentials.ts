import { decrypt, encrypt } from '../../../crypto'

/**
 * What a Meta connection stores, as one encrypted JSON blob in integrations.credentials.
 *
 * Two tokens on purpose (tech spec, decision 2). Standard Access allows one system user plus one
 * admin system user:
 *  - system: posting, comments and messages.
 *  - admin: only the people-and-assets tools. A leak of the system token cannot change who has access.
 *
 * Expiry is stored, never assumed away (decision 3). A never-expiring token has expiresAt null and
 * is still checked daily, because Meta may move it to 60 days.
 */
export interface MetaToken {
	token: string
	/** Unix milliseconds, or null when Meta says the token never expires. */
	expiresAt: number | null
	/** When the expiry was last read from Meta, unix milliseconds. */
	checkedAt: number
}

export interface MetaCredentials {
	appId: string
	appSecret: string
	/** Compared with hub.verify_token in Meta's webhook handshake. Minted here, pasted into the Meta app. */
	verifyToken: string
	system: MetaToken
	admin: MetaToken
}

export type MetaTokenKind = 'system' | 'admin'

function isToken(value: unknown): value is MetaToken {
	const t = value as Partial<MetaToken> | null
	return (
		!!t &&
		typeof t.token === 'string' &&
		t.token.length > 0 &&
		(t.expiresAt === null || typeof t.expiresAt === 'number') &&
		typeof t.checkedAt === 'number'
	)
}

/** The credentials, or null when the blob is not a well-formed Meta connection. */
export function parseMetaCredentials(raw: unknown): MetaCredentials | null {
	const c = raw as Partial<MetaCredentials> | null
	if (
		c &&
		typeof c.appId === 'string' &&
		typeof c.appSecret === 'string' &&
		typeof c.verifyToken === 'string' &&
		isToken(c.system) &&
		isToken(c.admin)
	) {
		return c as MetaCredentials
	}
	return null
}

export function encryptMetaCredentials(credentials: MetaCredentials): string {
	return encrypt(JSON.stringify(credentials))
}

/** Decrypts and checks a stored blob. Null for an empty, undone or malformed one. */
export function decryptMetaCredentials(stored: string | null): MetaCredentials | null {
	if (!stored) return null
	try {
		return parseMetaCredentials(JSON.parse(decrypt(stored)))
	} catch {
		return null
	}
}

export const DAY_MS = 24 * 60 * 60 * 1000

/** Days until a token lapses (rounded down, negative when lapsed), or null when it never does. */
export function daysLeft(token: MetaToken, now: number = Date.now()): number | null {
	if (token.expiresAt === null) return null
	return Math.floor((token.expiresAt - now) / DAY_MS)
}
