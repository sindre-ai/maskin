import { api } from '@/lib/api'
import { addPasskeyToAccount, passkeysSupported } from '@/lib/passkey-client'
import { queryKeys } from '@/lib/query-keys'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

// One answer per page load, shared by every caller. Plain state and not a query: the login and
// sign-up pages render outside the query provider's data, and a failed or slow answer must simply
// read as off.
let configAnswer: Promise<boolean> | null = null

function readPasskeysEnabled(): Promise<boolean> {
	configAnswer ??= (async () => {
		try {
			return (await api.auth.passkeyConfig()).enabled === true
		} catch {
			return false
		}
	})()
	return configAnswer
}

/** Test-only: forget the cached answer. */
export function _resetPasskeyConfig(): void {
	configAnswer = null
}

/**
 * Whether passkeys are switched on (flag passkey-sign-in) and this browser can use them. Signed-out
 * pages cannot read the actor flags, so the server answers this one question for everybody.
 */
export function usePasskeysAvailable(): boolean {
	const [enabled, setEnabled] = useState(false)
	useEffect(() => {
		let live = true
		readPasskeysEnabled().then((on) => {
			if (live) setEnabled(on)
		})
		return () => {
			live = false
		}
	}, [])
	return enabled && passkeysSupported()
}

export function usePasskeys(enabled: boolean) {
	return useQuery({
		queryKey: queryKeys.passkeys.list(),
		queryFn: () => api.auth.passkeys(),
		enabled,
		// A list is A to Z by its visible label; unnamed ones go last, oldest first.
		select: (rows) =>
			[...rows].sort((a, b) => {
				if (a.label && b.label) {
					return (
						a.label.localeCompare(b.label, undefined, { sensitivity: 'base', numeric: true }) ||
						a.id.localeCompare(b.id)
					)
				}
				if (a.label) return -1
				if (b.label) return 1
				return a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)
			}),
	})
}

export function useAddPasskey() {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (label?: string) => addPasskeyToAccount(label),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.passkeys.list() }),
	})
}

export function useRemovePasskey() {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (id: string) => api.auth.passkeyRemove(id),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.passkeys.list() }),
	})
}
