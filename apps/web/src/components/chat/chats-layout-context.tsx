import type { DrawerMode } from '@/lib/chat-columns'
import { createContext, useContext, useEffect } from 'react'

/**
 * The chats layout owns the columns, the open conversation owns the Overview drawer. The
 * conversation tells the layout when its drawer is open (so the list can fold) and reads back
 * whether the drawer fits beside the conversation or has to slide over it.
 */
export interface ChatsLayoutValue {
	setDrawerOpen: (open: boolean) => void
	drawerMode: DrawerMode
}

export const ChatsLayoutContext = createContext<ChatsLayoutValue | null>(null)

/** Reports the drawer's state to the layout; null outside the new page, where nothing folds. */
export function useReportDrawerOpen(open: boolean): ChatsLayoutValue | null {
	const layout = useContext(ChatsLayoutContext)
	const setDrawerOpen = layout?.setDrawerOpen
	useEffect(() => {
		setDrawerOpen?.(open)
		return () => setDrawerOpen?.(false)
	}, [setDrawerOpen, open])
	return layout
}
