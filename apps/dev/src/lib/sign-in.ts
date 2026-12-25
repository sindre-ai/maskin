import { issueLoginKey } from '@maskin/auth'
import type { Database } from '@maskin/db'
import { capturePosthogEvent } from './analytics/posthog'

export type SignInMethod = 'password' | 'google' | 'microsoft' | 'apple' | 'link' | 'passkey'
export type SignInKind = 'signup' | 'login'
/** The key kinds a sign-in mints. Both are capped per kind, newest kept. */
export type SignInKeyKind = 'login' | 'login_ios'

/**
 * The single place a session key is minted after a successful sign-in (login and the device flow
 * today; Google, Microsoft, Apple, emailed link and passkey call it too). One path means the
 * per-kind key cap and the revoke on password reset apply to every method. The phone app names
 * itself in X-Client-Source and gets its own kind, which keeps web sign-ins from ever revoking it.
 *
 * Sign-up is not here on purpose: it mints a primary key in the same transaction as the account.
 */
export function issueSignInKey(
	db: Database,
	actorId: string,
	keyKind: SignInKeyKind,
): Promise<string> {
	return issueLoginKey(db, actorId, keyKind)
}

/**
 * Counts one successful sign-up or login by method. Ids and two plain words only: no email, name or
 * text. Fire and forget: capture never throws into the sign-in.
 */
export function trackAuthCompleted(
	actorId: string,
	props: { kind: SignInKind; method: SignInMethod },
): void {
	void capturePosthogEvent('auth_completed', actorId, {
		kind: props.kind,
		method: props.method,
	})
}

/** Mints the key for a successful login and counts it. */
export async function completeLogin(
	db: Database,
	actorId: string,
	opts: { method: SignInMethod; keyKind: SignInKeyKind },
): Promise<string> {
	const key = await issueSignInKey(db, actorId, opts.keyKind)
	trackAuthCompleted(actorId, { kind: 'login', method: opts.method })
	return key
}
