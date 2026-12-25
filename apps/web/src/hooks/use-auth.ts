import { useNavigate } from '@tanstack/react-router'
import { useCallback } from 'react'
import { type CreateActorInput, type LoginInput, type SocialCompleteInput, api } from '../lib/api'
import {
	clearAuth,
	getApiKey,
	getStoredActor,
	isAuthenticated,
	setApiKey,
	setStoredActor,
} from '../lib/auth'
import { signInWithPasskey } from '../lib/passkey-client'

export function useAuth() {
	const navigate = useNavigate()

	const login = useCallback(
		async (data: LoginInput, redirectTo?: string | null) => {
			const result = await api.auth.login(data)
			setApiKey(result.api_key)
			setStoredActor({
				id: result.id,
				name: result.name,
				type: result.type,
				email: result.email,
			})
			// Sent here from a page that needed a login (the Skjald connect page): go back to it, in full, so
			// its query string survives. `redirectTo` has already been checked by `safeInternalPath`.
			if (redirectTo) window.location.assign(redirectTo)
			else navigate({ to: '/' })
			return result
		},
		[navigate],
	)

	// Sign in with a passkey: the device asks for it, the server answers like a password login.
	const loginWithPasskey = useCallback(
		async (redirectTo?: string | null) => {
			const result = await signInWithPasskey()
			setApiKey(result.api_key)
			setStoredActor({
				id: result.id,
				name: result.name,
				type: result.type,
				email: result.email,
			})
			if (redirectTo) window.location.assign(redirectTo)
			else navigate({ to: '/' })
			return result
		},
		[navigate],
	)

	const signup = useCallback(async (data: CreateActorInput) => {
		const result = await api.actors.create(data)
		setApiKey(result.api_key)
		setStoredActor({
			id: result.id,
			name: result.name,
			type: result.type,
			email: result.email,
		})
		return result
	}, [])

	// Finishes a provider sign-in (Continue with Google): the server spends its sign-in cookie and
	// returns the key, which is stored exactly as login and signup store it.
	const completeSocial = useCallback(async (data: SocialCompleteInput) => {
		const result = await api.auth.socialComplete(data)
		setApiKey(result.api_key)
		setStoredActor({
			id: result.id,
			name: result.name,
			type: result.type,
			email: result.email,
		})
		return result
	}, [])

	const logout = useCallback(() => {
		clearAuth()
		navigate({ to: '/login' })
	}, [navigate])

	return {
		isAuthenticated: isAuthenticated(),
		apiKey: getApiKey(),
		actor: getStoredActor(),
		login,
		loginWithPasskey,
		signup,
		completeSocial,
		logout,
	}
}
