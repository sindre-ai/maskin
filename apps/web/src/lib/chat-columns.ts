// The chat page's three columns: list, conversation, Overview drawer. The conversation never gets
// less than CONVERSATION_MIN. When opening the drawer beside the full list would squeeze it, the
// list folds to a rail of avatars; when even that is not enough, the drawer slides over the
// conversation instead of taking a column.

export const CONVERSATION_MIN = 520
export const LIST_WIDTH = 360
/** The list column from lg up to xl, before the viewport is wide enough for the full 360. */
export const LIST_WIDTH_NARROW = 280
export const RAIL_WIDTH = 64
export const DRAWER_WIDTH = 400

export type ListMode = 'full' | 'rail'
export type DrawerMode = 'inline' | 'overlay'

export interface ChatColumns {
	list: ListMode
	drawer: DrawerMode
}

/**
 * `width` is the room the three columns share (the chats region, not the window). `listWidth` is
 * what the full list takes at this window size. Nothing folds while the drawer is shut.
 */
export function chatColumns({
	width,
	listWidth,
	drawerOpen,
}: {
	width: number
	listWidth: number
	drawerOpen: boolean
}): ChatColumns {
	if (!drawerOpen) return { list: 'full', drawer: 'inline' }
	if (width - listWidth - DRAWER_WIDTH >= CONVERSATION_MIN)
		return { list: 'full', drawer: 'inline' }
	if (width - RAIL_WIDTH - DRAWER_WIDTH >= CONVERSATION_MIN)
		return { list: 'rail', drawer: 'inline' }
	return { list: 'full', drawer: 'overlay' }
}
