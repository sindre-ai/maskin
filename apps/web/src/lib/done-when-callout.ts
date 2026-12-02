import type { HastNode } from '@/lib/linked-objects'

// A paragraph that starts with a bold "Done when:" is the line a person acts on: every task card
// ends with one. The marker class lets the chat text style draw it as a callout (a green rule and
// a faint wash, see `.chat-prose .done-when` in app.css). A paragraph without it is untouched.
export const DONE_WHEN_CLASS = 'done-when'

const LABEL = /^done when\s*:?\s*$/i

function textOf(node: HastNode | undefined): string {
	if (!node) return ''
	if (node.type === 'text') return node.value ?? ''
	return (node.children ?? []).map(textOf).join('')
}

function startsWithDoneWhen(paragraph: HastNode): boolean {
	const children = paragraph.children ?? []
	const first = children[0]
	if (!first || first.type !== 'element' || first.tagName !== 'strong') return false
	const label = textOf(first)
	if (LABEL.test(label)) return true
	// "**Done when**: ..." keeps the colon outside the bold.
	if (!/^done when$/i.test(label.trim())) return false
	const next = children[1]
	return next?.type === 'text' && (next.value ?? '').startsWith(':')
}

function mark(node: HastNode): void {
	if (node.type === 'element' && node.tagName === 'p' && startsWithDoneWhen(node)) {
		const properties = node.properties ?? {}
		node.properties = properties
		const existing = properties.className
		const list = Array.isArray(existing) ? existing : existing ? [String(existing)] : []
		properties.className = [...list, DONE_WHEN_CLASS]
		return
	}
	for (const child of node.children ?? []) mark(child)
}

/** rehype plugin: tags the "Done when:" paragraph so the chat text style can draw its callout. */
export function doneWhenPlugin() {
	return (tree: HastNode) => mark(tree)
}
