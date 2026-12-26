import { issueApiKey } from '@maskin/auth'
import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { AgentStorageManager } from '../services/agent-storage'
import { createEmailOnPreferences } from '../services/email-preferences'
import type { SessionManager } from '../services/session-manager'
import { provisionWorkspace } from '../services/workspace-bootstrap'
import { normalizeEmail } from './account-email'
import { type IdentityProvider, type ProviderIdentity, linkIdentity } from './account-identities'
import { capturePosthogEvent } from './analytics/posthog'
import { decrypt, encrypt } from './crypto'
import { logger } from './logger'
import { OwnershipCapExceededError } from './workspace-capacity'

/**
 * The shared tail of every provider sign-in (Google today; Microsoft and Apple call the same
 * functions). The provider's callback decides who the person is and parks that in a sealed,
 * short-lived, httpOnly cookie. The web page then asks POST /api/auth/social/complete, which
 * spends the cookie, so the session key never travels in a URL and the cookie is single use.
 */

export const SOCIAL_PENDING_COOKIE = 'maskin_social_pending'
const COOKIE_PATH = '/api/auth'
/** A returning person's cookie is a bearer for a login key, so it lives for two minutes. */
export const SOCIAL_LOGIN_TTL_MS = 2 * 60 * 1000
/** A first-time person needs time to answer the short step. */
export const SOCIAL_SIGNUP_TTL_MS = 15 * 60 * 1000

export type SocialPending =
	| {
			kind: 'login'
			provider: IdentityProvider
			actorId: string
			/** Same-origin path to land on after sign-in, already checked. */
			redirect?: string
			expiresAt: number
	  }
	| {
			kind: 'signup'
			provider: IdentityProvider
			identity: ProviderIdentity
			name: string
			redirect?: string
			expiresAt: number
	  }

export function sealPayload(payload: unknown): string {
	return encrypt(JSON.stringify(payload))
}

export function openPayload<T>(sealed: string): T | null {
	try {
		return JSON.parse(decrypt(sealed)) as T
	} catch {
		return null
	}
}

export function cookieIsSecure(c: Context): boolean {
	const proto = c.req.header('x-forwarded-proto')
	return (proto ?? new URL(c.req.url).protocol.replace(':', '')) === 'https'
}

/**
 * SameSite=Lax because the provider's callback is a top-level GET from another site, which Lax
 * allows and Strict would drop. Lax still withholds the cookie on a cross-site POST, so another
 * site cannot trigger /social/complete with it.
 */
export function setSocialPending(c: Context, pending: SocialPending): void {
	setCookie(c, SOCIAL_PENDING_COOKIE, sealPayload(pending), {
		httpOnly: true,
		sameSite: 'Lax',
		secure: cookieIsSecure(c),
		path: COOKIE_PATH,
		maxAge: Math.max(1, Math.floor((pending.expiresAt - Date.now()) / 1000)),
	})
}

export function clearSocialPending(c: Context): void {
	deleteCookie(c, SOCIAL_PENDING_COOKIE, { path: COOKIE_PATH, secure: cookieIsSecure(c) })
}

/** The parked sign-in, or null when there is none, it is damaged or it has expired. */
export function readSocialPending(c: Context): SocialPending | null {
	const raw = getCookie(c, SOCIAL_PENDING_COOKIE)
	if (!raw) return null
	const pending = openPayload<SocialPending>(raw)
	if (!pending || typeof pending.expiresAt !== 'number' || pending.expiresAt <= Date.now()) {
		return null
	}
	if (pending.kind !== 'login' && pending.kind !== 'signup') return null
	return pending
}

/** A path inside this app that is safe to land on after sign-in. Same rule as the web's check. */
export function safeInternalRedirect(raw: unknown): string | undefined {
	if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2000) return undefined
	if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return undefined
	for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) < 32) return undefined
	return raw
}

/** The web app's base URL, for the callback's redirect back to a page. */
export function webBaseUrl(): string {
	return (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '')
}

export class EmailTakenError extends Error {
	constructor() {
		super('An account with this email already exists')
		this.name = 'EmailTakenError'
	}
}

function isUniqueViolation(err: unknown): boolean {
	for (let cur: unknown = err; cur && typeof cur === 'object'; ) {
		const e = cur as { code?: string; cause?: unknown }
		if (e.code === '23505') return true
		cur = e.cause
	}
	return false
}

export interface NewSocialAccount {
	actor: typeof actors.$inferSelect
	apiKey: string
	workspaceId?: string
	workspaceProvisioningFailed: boolean
}

/**
 * Creates the account for a first-time provider sign-in: the person, their first key, the link to
 * the provider identity, and their first workspace. Mirrors password sign-up (POST /api/actors):
 * a primary key, the default email preferences, the same workspace provisioning (which sends
 * workspace_created) and the same follow-up events. There is no password.
 *
 * Throws EmailTakenError when an account holds the email or the identity is already linked, so a
 * second account for one email never exists, even for two requests at once.
 */
export async function createSocialAccount(opts: {
	db: Database
	agentStorage: AgentStorageManager | undefined
	storageProvider?: StorageProvider
	sessionManager: SessionManager | undefined
	identity: ProviderIdentity
	name: string
	cardStep?: boolean
}): Promise<NewSocialAccount> {
	const { db, identity } = opts
	if (!identity.email || !identity.emailVerified) throw new EmailTakenError()
	const email = normalizeEmail(identity.email)

	let key = ''
	let actor: typeof actors.$inferSelect | undefined
	try {
		actor = await db.transaction(async (tx) => {
			const [inserted] = await tx
				.insert(actors)
				.values({ type: 'human', name: opts.name, email })
				.returning()
			if (!inserted) return undefined
			key = (await issueApiKey(tx, { actorId: inserted.id, kind: 'primary' })).key
			await createEmailOnPreferences(tx, inserted.id)
			// A taken identity rolls the whole sign-up back instead of leaving a second route in.
			const linked = await linkIdentity(tx as unknown as Database, inserted.id, identity)
			if (!linked) throw new EmailTakenError()
			return inserted
		})
	} catch (err) {
		if (err instanceof EmailTakenError || isUniqueViolation(err)) throw new EmailTakenError()
		throw err
	}
	if (!actor) throw new Error('Failed to create account')

	let workspaceId: string | undefined
	let workspaceProvisioningFailed = false
	try {
		const created = await provisionWorkspace({
			db,
			agentStorage: opts.agentStorage,
			storageProvider: opts.storageProvider,
			sessionManager: opts.sessionManager,
			name: `${opts.name}'s Workspace`,
			ownerActorId: actor.id,
			settings: { enabled_modules: ['work', 'crm', 'knowledge'] },
			awaitingCard: opts.cardStep === true,
		})
		if (created) workspaceId = created.id
		else workspaceProvisioningFailed = true
	} catch (err) {
		// The account is already committed and cannot be retried (the identity is linked), so this
		// reports the failure like POST /api/actors does instead of failing the sign-in.
		if (!(err instanceof OwnershipCapExceededError)) workspaceProvisioningFailed = true
		logger.error('social sign-up workspace provisioning failed', {
			actorId: actor.id,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}

	if (workspaceId) {
		void capturePosthogEvent('workspace_member_joined', actor.id, {
			from_invite: false,
			workspace_id: workspaceId,
		})
	}
	return { actor, apiKey: key, workspaceId, workspaceProvisioningFailed }
}

/** The account a returning sign-in belongs to, if it is still a person. */
export async function findSignInActor(db: Database, actorId: string) {
	const [actor] = await db.select().from(actors).where(eq(actors.id, actorId)).limit(1)
	return actor && actor.type === 'human' ? actor : undefined
}

/** Plain messages for a refused provider sign-in, shown on the login page. */
export const SOCIAL_REFUSAL_MESSAGES: Record<string, string> = {
	email_unverified: 'The provider has not confirmed this email address, so we cannot sign you in.',
	email_not_proven:
		'Confirm this email first: sign in with an emailed link, then you can use this sign-in method.',
	ambiguous_email:
		'More than one account matches this email. Sign in with your password or ask for help.',
	not_a_person: 'This email belongs to an account that cannot sign in this way.',
	provider_already_linked:
		'This email already has a different account for this sign-in method. Sign in with your password.',
	identity_conflict: 'This sign-in is already linked to another account.',
	denied: 'Sign-in was cancelled.',
	failed: 'Sign-in did not work. Please try again.',
	expired: 'That sign-in took too long. Please try again.',
}
