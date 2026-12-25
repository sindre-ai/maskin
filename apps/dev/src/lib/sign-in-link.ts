import { mintToken, sha256Hex } from '@maskin/auth'
import type { Database, Transaction } from '@maskin/db'
import { passwordResetTokens } from '@maskin/db/schema'
import { and, eq, gt, isNull } from 'drizzle-orm'

/** How long an emailed sign-in link works. */
export const SIGN_IN_LINK_TTL_MS = 15 * 60 * 1000

// Same token shape as password reset, a different prefix and a different purpose column value: the
// purpose is what keeps the two apart, the prefix only makes a pasted token easy to tell by eye.
const TOKEN_PREFIX = 'lnk_'

export interface SignInLinkToken {
	/** The account the link was sent for, or null when the address had no account yet. */
	actorId: string | null
	/** The lower-case address the link was sent to. */
	email: string
}

/**
 * Stores a fresh sign-in token for an address and voids that address's older unused ones, so only
 * the newest emailed link works. `email` must already be normalised. Only the SHA-256 is stored;
 * the returned raw token goes into the email and nowhere else.
 */
export async function createSignInLinkToken(
	db: Database,
	params: { email: string; actorId: string | null },
	now: Date = new Date(),
): Promise<string> {
	const { raw, hash } = mintToken(TOKEN_PREFIX)
	await db.transaction(async (tx) => {
		await tx
			.delete(passwordResetTokens)
			.where(
				and(
					eq(passwordResetTokens.email, params.email),
					eq(passwordResetTokens.purpose, 'link'),
					isNull(passwordResetTokens.usedAt),
				),
			)
		await tx.insert(passwordResetTokens).values({
			actorId: params.actorId,
			email: params.email,
			purpose: 'link',
			tokenHash: hash,
			expiresAt: new Date(now.getTime() + SIGN_IN_LINK_TTL_MS),
		})
	})
	return raw
}

/**
 * Reads a sign-in token without spending it: who it is for, or null when it is unknown, already
 * used, expired or not a sign-in token. Used to decide whether the page must ask for a name first.
 */
export async function peekSignInLinkToken(
	db: Database | Transaction,
	rawToken: string,
	now: Date = new Date(),
): Promise<SignInLinkToken | null> {
	const [row] = await db
		.select({ actorId: passwordResetTokens.actorId, email: passwordResetTokens.email })
		.from(passwordResetTokens)
		.where(
			and(
				eq(passwordResetTokens.tokenHash, sha256Hex(rawToken)),
				eq(passwordResetTokens.purpose, 'link'),
				isNull(passwordResetTokens.usedAt),
				gt(passwordResetTokens.expiresAt, now),
			),
		)
		.limit(1)
	return row?.email ? { actorId: row.actorId, email: row.email } : null
}

/**
 * Spends a sign-in token: marks it used and returns who it was for, or null when the token is
 * unknown, already used, expired or not a sign-in token. The single UPDATE is the lock, so two
 * requests with the same link cannot both succeed.
 */
export async function consumeSignInLinkToken(
	tx: Transaction,
	rawToken: string,
	now: Date = new Date(),
): Promise<SignInLinkToken | null> {
	const [row] = await tx
		.update(passwordResetTokens)
		.set({ usedAt: now })
		.where(
			and(
				eq(passwordResetTokens.tokenHash, sha256Hex(rawToken)),
				eq(passwordResetTokens.purpose, 'link'),
				isNull(passwordResetTokens.usedAt),
				gt(passwordResetTokens.expiresAt, now),
			),
		)
		.returning({ actorId: passwordResetTokens.actorId, email: passwordResetTokens.email })
	return row?.email ? { actorId: row.actorId, email: row.email } : null
}

/** The page the emailed link opens, or null when no safe base URL is configured. */
export function resolveSignInLinkUrl(rawToken: string): string | null {
	const configured = process.env.APP_URL?.trim().replace(/\/+$/, '')
	// Same rule as reset and invite links: a localhost link must never reach a real inbox.
	const base = configured || (process.env.RESEND_API_KEY ? null : 'http://localhost:5173')
	return base ? `${base}/link-sign-in?token=${encodeURIComponent(rawToken)}` : null
}
