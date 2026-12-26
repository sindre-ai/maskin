import { useActor } from '@/hooks/use-actors'
import { getStoredActor } from '@/lib/auth'
import { getLanguageChoice, setLanguageChoice } from '@/lib/ui-language'
import { useEffect } from 'react'

/**
 * Brings this browser's language choice in line with the one saved on the person, so a choice
 * made on the phone (or in another browser) shows up here. The saved value wins. A person with
 * none saved (null) means Device. Mount once, in the signed-in layout.
 */
export function useLanguageSync(): void {
	const actorId = getStoredActor()?.id ?? ''
	const { data } = useActor(actorId)
	const saved = data?.language
	useEffect(() => {
		// undefined: not loaded yet, or the server does not send it. Leave the local choice alone.
		if (saved === undefined) return
		if (saved !== getLanguageChoice()) setLanguageChoice(saved)
	}, [saved])
}
