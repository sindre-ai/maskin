/** From this many characters the message bar offers the full-screen view (a product assumption). */
export const EXPAND_MIN_CHARS = 600

/** At or below this width the full-screen view covers the whole window instead of the content area. */
export const EXPAND_FULL_WINDOW_MAX_WIDTH = 640

/** Ctrl or Cmd Shift E: opens the full-screen view from the bar and closes it from inside. */
export function isExpandShortcut(e: {
	key: string
	shiftKey: boolean
	ctrlKey: boolean
	metaKey: boolean
	altKey?: boolean
}): boolean {
	return e.shiftKey && !e.altKey && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e'
}

/** The bar offers the view once the text is long or the field has reached its height cap. */
export function shouldOfferExpand(textLength: number, fieldIsCapped: boolean): boolean {
	return textLength >= EXPAND_MIN_CHARS || fieldIsCapped
}

/** Where the view sits: the content area's box, or null for the whole window. */
export function expandedBox(
	main: { top: number; left: number; right: number; bottom: number } | null,
	headerHeight: number,
	viewport: { width: number; height: number },
): { top: number; left: number; right: number; bottom: number } | null {
	if (!main || viewport.width <= EXPAND_FULL_WINDOW_MAX_WIDTH) return null
	return {
		top: Math.round(main.top + headerHeight),
		left: Math.round(main.left),
		right: Math.round(viewport.width - main.right),
		bottom: Math.round(viewport.height - main.bottom),
	}
}

/** Puts the caret at the start of the first editable box inside `root`, scrolled to the top. */
export function placeCaretAtStart(root: HTMLElement): void {
	const field = root.querySelector<HTMLElement>('textarea, [contenteditable="true"]')
	if (!field) return
	field.focus()
	if (field instanceof HTMLTextAreaElement) {
		field.setSelectionRange(0, 0)
	} else {
		const selection = window.getSelection()
		const range = document.createRange()
		range.setStart(field, 0)
		range.collapse(true)
		selection?.removeAllRanges()
		selection?.addRange(range)
	}
	field.scrollTop = 0
}

/** Whether the field's text has run past its height cap, so the bar scrolls it. */
export function fieldIsCapped(root: HTMLElement | null): boolean {
	const field = root?.querySelector<HTMLElement>('textarea, [contenteditable="true"]')
	return !!field && field.scrollHeight > field.clientHeight + 1
}
