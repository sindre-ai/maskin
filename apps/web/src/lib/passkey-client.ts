import { api } from '@/lib/api'
import {
	browserSupportsWebAuthn,
	startAuthentication,
	startRegistration,
} from '@simplewebauthn/browser'

/** True when this browser can make and use passkeys. The buttons stay hidden when it cannot. */
export function passkeysSupported(): boolean {
	return typeof window !== 'undefined' && browserSupportsWebAuthn()
}

/** The person closed the device prompt. Not an error worth a message. */
export function isPasskeyCancelled(err: unknown): boolean {
	return err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError')
}

/** The device already holds a passkey for this account, so it will not make a second one. */
export function isPasskeyAlreadyOnDevice(err: unknown): boolean {
	return err instanceof Error && err.name === 'InvalidStateError'
}

/** Asks the device for a passkey and returns what the server needs to sign the person in. */
export async function signInWithPasskey() {
	const { challenge_id, options } = await api.auth.passkeySignInOptions()
	const response = await startAuthentication({ optionsJSON: options })
	return api.auth.passkeySignIn(challenge_id, response)
}

/** Makes a new passkey for a sign-up and returns the one-time ticket for POST /actors. */
export async function createPasskeyForSignUp(data: { email: string; name: string }) {
	const { challenge_id, options } = await api.auth.passkeySignUpOptions(data)
	const response = await startRegistration({ optionsJSON: options })
	const { ticket } = await api.auth.passkeySignUpVerify(challenge_id, response)
	return ticket
}

/** Makes a new passkey for the signed-in person. */
export async function addPasskeyToAccount(label?: string) {
	const { challenge_id, options } = await api.auth.passkeyAddOptions()
	const response = await startRegistration({ optionsJSON: options })
	return api.auth.passkeyAdd(challenge_id, response, label)
}
