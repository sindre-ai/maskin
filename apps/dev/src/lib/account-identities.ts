import { evictApiKeyHash, revokeActorKeys } from '@maskin/auth'
import type { Database } from '@maskin/db'
import { actorIdentities, actorPasskeys, actors } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { lookupActorByEmail, normalizeEmail } from './account-email'

/** The sign-in methods that keep an identity row. Password accounts have none. */
export type IdentityProvider = 'google' | 'microsoft' | 'apple' | 'link' | 'passkey'

export interface ProviderIdentity {
	provider: IdentityProvider
	/** The provider's own stable user id (the subject claim), never the email. */
	providerUserId: string
	/** The email the provider reported, or null when it gave none. */
	email: string | null
	/**
	 * Whether the provider itself vouches for the email. The caller passes the value of the
	 * provider's own claim (email_verified, or the provider's equivalent), never a guess and never
	 * a default of true. A plain email claim is not proof: Microsoft work accounts can carry an
	 * address the tenant never verified, so the Microsoft sign-in must not set this from the email
	 * claim alone.
	 */
	emailVerified: boolean
}

export type IdentityResolution =
	/** The identity is already linked: sign this account in. */
	| { outcome: 'existing'; actorId: string }
	/** A password account with the same verified email took the identity. Its keys were revoked. */
	| { outcome: 'joined'; actorId: string }
	/** No account for this identity or email: the caller creates one, then calls linkIdentity. */
	| { outcome: 'new_account' }
	/** Do not sign in. The reason is for the caller's refusal message and logs, never the email. */
	| {
			outcome: 'refused'
			reason:
				| 'email_unverified'
				| 'email_not_proven'
				| 'ambiguous_email'
				| 'not_a_person'
				| 'provider_already_linked'
				| 'identity_conflict'
	  }

function isUniqueViolation(err: unknown): boolean {
	for (let cur: unknown = err; cur && typeof cur === 'object'; ) {
		const e = cur as { code?: string; cause?: unknown }
		if (e.code === '23505') return true
		cur = e.cause
	}
	return false
}

async function findIdentity(db: Database, provider: string, providerUserId: string) {
	const [row] = await db
		.select({ actorId: actorIdentities.actorId })
		.from(actorIdentities)
		.where(
			and(
				eq(actorIdentities.provider, provider),
				eq(actorIdentities.providerUserId, providerUserId),
			),
		)
		.limit(1)
	return row
}

/**
 * Links a provider identity to an account. Call it right after creating the account for a
 * 'new_account' resolution. Returns false when the identity is already taken, so the caller
 * can stop instead of creating a second route into the account.
 */
export async function linkIdentity(
	db: Database,
	actorId: string,
	identity: ProviderIdentity,
): Promise<boolean> {
	const inserted = await db
		.insert(actorIdentities)
		.values({
			actorId,
			provider: identity.provider,
			providerUserId: identity.providerUserId,
			email: identity.email ? normalizeEmail(identity.email) : null,
			emailVerified: identity.emailVerified,
		})
		.onConflictDoNothing()
		.returning({ id: actorIdentities.id })
	return inserted.length > 0
}

/**
 * Decides which account a provider sign-in belongs to. Every provider calls this one function.
 *
 * 1. Identity first: the provider plus the provider's own user id. A changed provider email never
 *    moves or splits an account.
 * 2. Otherwise join an existing account by email, only when the provider says the email is
 *    verified, the account has no identity of this provider yet, and the account's email is proven
 *    (it holds a verified identity, which a first emailed-link sign-in or a provider sign-up
 *    leaves). The emailed link itself may join an unproven account: it is the proof.
 * 3. Otherwise there is no account: the caller creates one and links the identity.
 *
 * Joining by email is the one risky step. Password sign-up does not verify the email, so someone
 * could register a victim's address and keep the password. When the victim later signs in with a
 * provider, the join would hand them the attacker's account. So a join removes the password and
 * revokes every primary and login key of that account (the same kinds a password reset ends),
 * which signs out whoever held the password and stops them signing in again. It also deletes the
 * account's passkeys in the same transaction. The person sets a new password with Forgot password
 * (see canRequestPasswordReset) and adds their own passkey again in settings. Personal and agent
 * session keys are left alone. A returning sign-in ('existing') changes nothing.
 */
export async function resolveProviderIdentity(
	db: Database,
	identity: ProviderIdentity,
): Promise<IdentityResolution> {
	const known = await findIdentity(db, identity.provider, identity.providerUserId)
	if (known) return { outcome: 'existing', actorId: known.actorId }

	if (!identity.email) return { outcome: 'new_account' }

	const byEmail = await lookupActorByEmail(db, identity.email)
	if (byEmail.kind === 'none') return { outcome: 'new_account' }
	if (byEmail.kind === 'ambiguous') return { outcome: 'refused', reason: 'ambiguous_email' }

	const account = byEmail.actor
	if (account.type !== 'human') return { outcome: 'refused', reason: 'not_a_person' }
	if (!identity.emailVerified) return { outcome: 'refused', reason: 'email_unverified' }

	const held = await db
		.select({ provider: actorIdentities.provider, emailVerified: actorIdentities.emailVerified })
		.from(actorIdentities)
		.where(eq(actorIdentities.actorId, account.id))
	if (held.some((row) => row.provider === identity.provider)) {
		return { outcome: 'refused', reason: 'provider_already_linked' }
	}
	// Password and passkey sign-up never prove the email, so an account with no verified identity
	// may belong to whoever registered the address. Only the emailed link (it proves the address
	// itself) may join it. Every other method waits until the owner has used a link once.
	if (identity.provider !== 'link' && !held.some((row) => row.emailVerified)) {
		return { outcome: 'refused', reason: 'email_not_proven' }
	}

	let revokedKeyHashes: string[]
	try {
		revokedKeyHashes = await db.transaction(async (tx) => {
			await tx.insert(actorIdentities).values({
				actorId: account.id,
				provider: identity.provider,
				providerUserId: identity.providerUserId,
				email: normalizeEmail(identity.email as string),
				emailVerified: true,
			})
			await tx.update(actors).set({ passwordHash: null }).where(eq(actors.id, account.id))
			// A passkey on an account that was only password-registered could belong to whoever
			// registered the address, so a join removes them with the keys and the password.
			await tx.delete(actorPasskeys).where(eq(actorPasskeys.actorId, account.id))
			return revokeActorKeys(tx, account.id, ['primary', 'login', 'login_ios'])
		})
	} catch (err) {
		if (!isUniqueViolation(err)) throw err
		// Another request linked this identity between the lookup and the insert.
		const raced = await findIdentity(db, identity.provider, identity.providerUserId)
		return raced?.actorId === account.id
			? { outcome: 'existing', actorId: account.id }
			: { outcome: 'refused', reason: 'identity_conflict' }
	}
	// The eviction inside the transaction can be undone by a request that lands before the commit
	// and caches the still-live key again. Evict once more now that the revocation is visible.
	for (const keyHash of revokedKeyHashes) evictApiKeyHash(keyHash)
	return { outcome: 'joined', actorId: account.id }
}

/**
 * Whether Forgot password may email a reset link for this account: it has a password, or it lost
 * it when a sign-in method joined it (see resolveProviderIdentity) and has an identity row.
 * Accounts with neither stay refused, so the answer on the page never changes.
 */
export async function canRequestPasswordReset(
	db: Database,
	account: { id: string; passwordHash: string | null },
): Promise<boolean> {
	if (account.passwordHash) return true
	const [row] = await db
		.select({ id: actorIdentities.id })
		.from(actorIdentities)
		.where(eq(actorIdentities.actorId, account.id))
		.limit(1)
	return Boolean(row)
}
