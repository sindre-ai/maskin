import { randomBytes, randomUUID } from 'node:crypto'
import type { Database } from '@maskin/db'
import { actorPasskeys, actors } from '@maskin/db/schema'
import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from '@simplewebauthn/server'
import type {
	AuthenticationResponseJSON,
	AuthenticatorTransportFuture,
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
	RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { and, count, eq } from 'drizzle-orm'
import { FLAGS, isSignupFlagEnabled } from './feature-flags'

/**
 * The site address a passkey is tied to. A passkey is bound to this id forever: change it and every
 * passkey already added stops working. So it is one fixed value, and a test fails if it changes.
 * On a custom domain the passkeys of that domain are a separate set: set PASSKEY_RP_ID and
 * PASSKEY_ORIGINS for that deployment before anyone adds one, and never change them afterwards.
 */
export const DEFAULT_PASSKEY_RP_ID = 'maskin.io'
export const DEFAULT_PASSKEY_ORIGINS: readonly string[] = ['https://maskin.io']
export const PASSKEY_RP_NAME = 'Maskin'

export function getPasskeyRp(env: NodeJS.ProcessEnv = process.env): {
	rpId: string
	origins: string[]
	rpName: string
} {
	const rpId = env.PASSKEY_RP_ID?.trim() || DEFAULT_PASSKEY_RP_ID
	const configured = (env.PASSKEY_ORIGINS ?? '')
		.split(',')
		.map((o) => o.trim().replace(/\/+$/, ''))
		.filter(Boolean)
	return {
		rpId,
		origins: configured.length > 0 ? configured : [...DEFAULT_PASSKEY_ORIGINS],
		rpName: PASSKEY_RP_NAME,
	}
}

/** One flag gates sign-in, sign-up and settings. Off by default, so the routes answer 404. */
export function passkeysEnabled(): boolean {
	return isSignupFlagEnabled(FLAGS.PASSKEY_SIGN_IN)
}

// ── One-time challenges ──────────────────────────────────────────────────────
// In process, like the other short-lived guards here: the API runs as one instance. If it ever
// scales out, challenges need shared storage, or a sign-in can land on a node that never saw it.

const CHALLENGE_TTL_MS = 5 * 60 * 1000
const MAX_PENDING = 5_000

type Purpose = 'register' | 'sign-in' | 'sign-up'

interface PendingChallenge {
	challenge: string
	purpose: Purpose
	/** register: the signed-in account. */
	actorId?: string
	/** sign-up: the email and name the person typed. */
	email?: string
	name?: string
	expiresAt: number
}

interface SignUpTicket {
	email: string
	credential: NewCredential
	expiresAt: number
}

export interface NewCredential {
	credentialId: string
	publicKey: string
	counter: number
	transports: string[]
}

const pending = new Map<string, PendingChallenge>()
const tickets = new Map<string, SignUpTicket>()

function sweep<T extends { expiresAt: number }>(map: Map<string, T>, now: number): void {
	for (const [key, value] of map) if (value.expiresAt <= now) map.delete(key)
	if (map.size >= MAX_PENDING) {
		// Drop the oldest tenth; Map iteration order is insertion order.
		let toDrop = Math.ceil(MAX_PENDING / 10)
		for (const key of map.keys()) {
			map.delete(key)
			if (--toDrop <= 0) break
		}
	}
}

function remember(entry: Omit<PendingChallenge, 'expiresAt'>, now = Date.now()): string {
	sweep(pending, now)
	const id = randomBytes(24).toString('base64url')
	pending.set(id, { ...entry, expiresAt: now + CHALLENGE_TTL_MS })
	return id
}

/** Takes a challenge out of the store. A second call with the same id gets nothing. */
function take(id: string, purpose: Purpose, now = Date.now()): PendingChallenge | null {
	const found = pending.get(id)
	if (!found) return null
	pending.delete(id)
	if (found.expiresAt <= now || found.purpose !== purpose) return null
	return found
}

/** Test-only. */
export function _resetPasskeyState(): void {
	pending.clear()
	tickets.clear()
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const b64u = {
	encode: (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url'),
	decode: (text: string): Uint8Array<ArrayBuffer> => {
		const buf = Buffer.from(text, 'base64url')
		const out = new Uint8Array(new ArrayBuffer(buf.length))
		out.set(buf)
		return out
	},
}

function toNewCredential(info: {
	credential: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] }
}): NewCredential {
	return {
		credentialId: info.credential.id,
		publicKey: b64u.encode(info.credential.publicKey),
		counter: info.credential.counter,
		transports: info.credential.transports ?? [],
	}
}

// ── Add a passkey (signed-in person) ─────────────────────────────────────────

export async function beginRegistration(
	db: Database,
	actor: { id: string; name: string; email: string | null },
): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
	const { rpId, rpName } = getPasskeyRp()
	const existing = await db
		.select({ credentialId: actorPasskeys.credentialId, transports: actorPasskeys.transports })
		.from(actorPasskeys)
		.where(eq(actorPasskeys.actorId, actor.id))
	const options = await generateRegistrationOptions({
		rpName,
		rpID: rpId,
		userName: actor.email ?? actor.name,
		userDisplayName: actor.name,
		userID: new TextEncoder().encode(actor.id),
		attestationType: 'none',
		excludeCredentials: existing.map((p) => ({
			id: p.credentialId,
			transports: (p.transports ?? undefined) as AuthenticatorTransportFuture[] | undefined,
		})),
		authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
	})
	const challengeId = remember({
		challenge: options.challenge,
		purpose: 'register',
		actorId: actor.id,
	})
	return { challengeId, options }
}

export type FinishRegistration =
	| { ok: true; passkeyId: string }
	| { ok: false; reason: 'challenge' | 'verification' | 'already_registered' }

export async function finishRegistration(
	db: Database,
	actorId: string,
	input: { challengeId: string; response: RegistrationResponseJSON; label?: string },
): Promise<FinishRegistration> {
	const challenge = take(input.challengeId, 'register')
	if (!challenge || challenge.actorId !== actorId) return { ok: false, reason: 'challenge' }
	const credential = await verifyNewCredential(challenge.challenge, input.response)
	if (!credential) return { ok: false, reason: 'verification' }
	const [row] = await db
		.insert(actorPasskeys)
		.values({
			actorId,
			credentialId: credential.credentialId,
			publicKey: credential.publicKey,
			counter: credential.counter,
			transports: credential.transports,
			label: input.label?.trim().slice(0, 60) || null,
		})
		.onConflictDoNothing()
		.returning({ id: actorPasskeys.id })
	if (!row) return { ok: false, reason: 'already_registered' }
	return { ok: true, passkeyId: row.id }
}

async function verifyNewCredential(
	expectedChallenge: string,
	response: RegistrationResponseJSON,
): Promise<NewCredential | null> {
	const { rpId, origins } = getPasskeyRp()
	try {
		const result = await verifyRegistrationResponse({
			response,
			expectedChallenge,
			expectedOrigin: origins,
			expectedRPID: rpId,
			requireUserVerification: false,
		})
		if (!result.verified || !result.registrationInfo) return null
		return toNewCredential(result.registrationInfo)
	} catch {
		return null
	}
}

// ── Sign in ──────────────────────────────────────────────────────────────────

export async function beginSignIn(): Promise<{
	challengeId: string
	options: PublicKeyCredentialRequestOptionsJSON
}> {
	const { rpId } = getPasskeyRp()
	// No allow list: the device offers the passkeys it holds for this site, and the credential id in
	// the answer says which account. That also keeps the reply the same for every email.
	const options = await generateAuthenticationOptions({ rpID: rpId, userVerification: 'preferred' })
	return {
		challengeId: remember({ challenge: options.challenge, purpose: 'sign-in' }),
		options,
	}
}

export type FinishSignIn =
	| { ok: true; actorId: string }
	| { ok: false; reason: 'challenge' | 'unknown_credential' | 'verification' | 'not_a_person' }

export async function finishSignIn(
	db: Database,
	input: { challengeId: string; response: AuthenticationResponseJSON },
): Promise<FinishSignIn> {
	const challenge = take(input.challengeId, 'sign-in')
	if (!challenge) return { ok: false, reason: 'challenge' }

	const [passkey] = await db
		.select()
		.from(actorPasskeys)
		.where(eq(actorPasskeys.credentialId, input.response.id))
		.limit(1)
	if (!passkey) return { ok: false, reason: 'unknown_credential' }

	const { rpId, origins } = getPasskeyRp()
	let newCounter: number
	try {
		const result = await verifyAuthenticationResponse({
			response: input.response,
			expectedChallenge: challenge.challenge,
			expectedOrigin: origins,
			expectedRPID: rpId,
			requireUserVerification: false,
			credential: {
				id: passkey.credentialId,
				publicKey: b64u.decode(passkey.publicKey),
				counter: passkey.counter,
				transports: (passkey.transports ?? undefined) as AuthenticatorTransportFuture[] | undefined,
			},
		})
		if (!result.verified) return { ok: false, reason: 'verification' }
		newCounter = result.authenticationInfo.newCounter
	} catch {
		return { ok: false, reason: 'verification' }
	}

	// A counter that does not rise is a replayed or cloned sign-in. Many synced passkeys always
	// report 0, so 0 against a stored 0 is allowed. The library refuses it too, but the rule is the
	// task's and lives here where it can be tested on its own.
	if (!counterAdvanced(passkey.counter, newCounter)) return { ok: false, reason: 'verification' }

	// Compare and set in one statement: two sign-ins racing on one counter cannot both win.
	const updated = await db
		.update(actorPasskeys)
		.set({ counter: newCounter, lastUsedAt: new Date() })
		.where(and(eq(actorPasskeys.id, passkey.id), eq(actorPasskeys.counter, passkey.counter)))
		.returning({ id: actorPasskeys.id })
	if (updated.length === 0) return { ok: false, reason: 'verification' }

	const [actor] = await db
		.select({ type: actors.type })
		.from(actors)
		.where(eq(actors.id, passkey.actorId))
		.limit(1)
	if (!actor || actor.type !== 'human') return { ok: false, reason: 'not_a_person' }
	return { ok: true, actorId: passkey.actorId }
}

export function counterAdvanced(stored: number, presented: number): boolean {
	if (stored === 0 && presented === 0) return true
	return presented > stored
}

// ── Sign up with a passkey ───────────────────────────────────────────────────

export function beginSignUp(input: { email: string; name: string }): Promise<{
	challengeId: string
	options: PublicKeyCredentialCreationOptionsJSON
}> {
	const { rpId, rpName } = getPasskeyRp()
	return generateRegistrationOptions({
		rpName,
		rpID: rpId,
		userName: input.email,
		userDisplayName: input.name,
		userID: new TextEncoder().encode(randomUUID()),
		attestationType: 'none',
		authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
	}).then((options) => ({
		challengeId: remember({
			challenge: options.challenge,
			purpose: 'sign-up',
			email: input.email,
			name: input.name,
		}),
		options,
	}))
}

/**
 * Checks the new passkey and hands back a short-lived ticket. The ticket is spent by the sign-up
 * route (POST /api/actors), which creates the account and stores the passkey in one transaction.
 * Nothing is written here, so an abandoned sign-up leaves nothing behind.
 */
export async function finishSignUp(
	db: Database,
	input: { challengeId: string; response: RegistrationResponseJSON },
): Promise<{ ok: true; ticket: string } | { ok: false; reason: 'challenge' | 'verification' }> {
	const challenge = take(input.challengeId, 'sign-up')
	if (!challenge?.email) return { ok: false, reason: 'challenge' }
	const credential = await verifyNewCredential(challenge.challenge, input.response)
	if (!credential) return { ok: false, reason: 'verification' }
	const [taken] = await db
		.select({ id: actorPasskeys.id })
		.from(actorPasskeys)
		.where(eq(actorPasskeys.credentialId, credential.credentialId))
		.limit(1)
	if (taken) return { ok: false, reason: 'verification' }
	const now = Date.now()
	sweep(tickets, now)
	const ticket = randomBytes(24).toString('base64url')
	tickets.set(ticket, { email: challenge.email, credential, expiresAt: now + CHALLENGE_TTL_MS })
	return { ok: true, ticket }
}

/** Spends a sign-up ticket. Null when it is unknown, used, expired or for another email. */
export function consumeSignUpTicket(
	ticket: string,
	normalizedEmail: string,
	now = Date.now(),
): NewCredential | null {
	const found = tickets.get(ticket)
	if (!found) return null
	tickets.delete(ticket)
	if (found.expiresAt <= now || found.email !== normalizedEmail) return null
	return found.credential
}

// ── List and remove ──────────────────────────────────────────────────────────

export function listPasskeys(db: Database, actorId: string) {
	return db
		.select({
			id: actorPasskeys.id,
			label: actorPasskeys.label,
			createdAt: actorPasskeys.createdAt,
			lastUsedAt: actorPasskeys.lastUsedAt,
		})
		.from(actorPasskeys)
		.where(eq(actorPasskeys.actorId, actorId))
}

export type RemovePasskey = 'removed' | 'not_found' | 'last_one'

/**
 * Removes one passkey. The last one stays when it is the account's only way in: an account with no
 * password (a passkey sign-up) has nothing else to fall back on, and the emailed link does not exist
 * yet. A password account can remove its last passkey, since the password and its reset still work.
 */
export async function removePasskey(
	db: Database,
	actorId: string,
	passkeyId: string,
): Promise<RemovePasskey> {
	return db.transaction(async (tx) => {
		const [owned] = await tx
			.select({ id: actorPasskeys.id })
			.from(actorPasskeys)
			.where(and(eq(actorPasskeys.id, passkeyId), eq(actorPasskeys.actorId, actorId)))
			.limit(1)
		if (!owned) return 'not_found'
		const [account] = await tx
			.select({ hasPassword: actors.passwordHash })
			.from(actors)
			.where(eq(actors.id, actorId))
			.limit(1)
			// Locks the account row, so two removals racing on a passkey-only account cannot both pass.
			.for('update')
		if (!account?.hasPassword) {
			const [total] = await tx
				.select({ n: count() })
				.from(actorPasskeys)
				.where(eq(actorPasskeys.actorId, actorId))
			if ((total?.n ?? 0) <= 1) return 'last_one'
		}
		await tx.delete(actorPasskeys).where(eq(actorPasskeys.id, passkeyId))
		return 'removed'
	})
}
