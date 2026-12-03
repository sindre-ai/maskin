// The chat message box: the notification variant plus tag chips, text written as typed, and
// pasted tables kept as markdown tables.

import { Editor } from '@tiptap/core'
import { DOMParser as ProseMirrorParser, Slice } from '@tiptap/pm/model'
import { describe, expect, it, vi } from 'vitest'
import { buildExtensions } from '../extensions'
import {
	type ComposerLinkEvent,
	type ComposerTag,
	type ComposerValue,
	type Handlers,
	type MarkdownComposerProps,
	createComposerExtensions,
	shapeTablesForMarkdown,
} from '../react/composer'
import type { EmojiMenuState, EmojiMenuView } from '../react/emoji-suggestion'

// Tiptap announces a new editor on the next tick, which is when the box sets its chips.
async function open(
	markdown: string,
	tags: ComposerTag[] = [],
	extra: Partial<MarkdownComposerProps> = {},
) {
	const changes: ComposerValue[] = []
	const triggers: (string | null)[] = []
	const props: MarkdownComposerProps = {
		value: markdown,
		tags,
		placeholder: '',
		chipClass: () => 'chip',
		detectTrigger: (text, caret) => {
			const match = /(?:^|\s)@([\w-]*)$/.exec(text.slice(0, caret))
			if (!match) return null
			return { atPos: match.index + (match[0].startsWith('@') ? 0 : 1), query: match[1] ?? '' }
		},
		onChange: (value) => changes.push(value),
		onTriggerChange: (t) => triggers.push(t ? t.query : null),
		onKeyDown: vi.fn(() => false),
		...extra,
	}
	const handlers: { current: Handlers } = { current: { props, editor: null } }
	const { extensions } = createComposerExtensions(handlers)
	const editor = new Editor({
		extensions: buildExtensions('notification', undefined, undefined, extensions, undefined, true),
		content: markdown,
	})
	const md = () => editor.storage.markdown.getMarkdown() as string
	await new Promise((resolve) => setTimeout(resolve, 0))
	return { editor, md, changes, triggers, props }
}

describe('message box markdown', () => {
	it('keeps the formats a message can carry', async () => {
		const source = [
			'**bold** and *italic* and ~~gone~~ and `code`',
			'> a quote',
			'- one\n- two',
			'1. first\n2. second',
			'```\nconst a = 1\n```',
			'[a link](https://example.com)',
		].join('\n\n')
		const { editor, md } = await open(source)
		const out = md()
		expect(out).toContain('**bold**')
		expect(out).toContain('*italic*')
		expect(out).toContain('~~gone~~')
		expect(out).toContain('`code`')
		expect(out).toContain('> a quote')
		expect(out).toMatch(/^- one\n- two/m)
		expect(out).toMatch(/^1\. first\n2\. second/m)
		expect(out).toContain('```\nconst a = 1\n```')
		expect(out).toContain('[a link](https://example.com)')
		editor.destroy()
	})

	it('writes text as typed: no backslashes before underscores or stars', async () => {
		const { editor, md } = await open('sk_live_abc and 2 * 3 * 4')
		editor.commands.setContent('')
		editor.commands.insertContent({ type: 'text', text: 'key sk_live_abc and 2 * 3 * 4' })
		expect(md()).toBe('key sk_live_abc and 2 * 3 * 4')
		editor.destroy()
	})

	it('writes a new line as a new line, not a backslash', async () => {
		const { editor, md } = await open('')
		editor.commands.insertContent([
			{ type: 'text', text: 'first' },
			{ type: 'hardBreak' },
			{ type: 'text', text: 'second' },
		])
		expect(md()).toBe('first\nsecond')
		editor.destroy()
	})

	it('writes two lines typed one under the other one line apart', async () => {
		const { editor, md } = await open('')
		const paragraph = (text?: string) => ({
			type: 'paragraph',
			content: text ? [{ type: 'text', text }] : [],
		})
		editor.commands.setContent({
			type: 'doc',
			content: [paragraph('first'), paragraph('second'), paragraph(), paragraph('fourth')],
		})
		expect(md()).toBe('first\nsecond\n\nfourth')
		editor.destroy()
	})

	it('keeps an angle-bracket placeholder as words', async () => {
		const { editor, md } = await open('')
		editor.commands.insertContent({ type: 'text', text: 'ping <owner> now' })
		expect(md()).toBe('ping \\<owner> now')
		editor.destroy()
	})
})

describe('message box tags', () => {
	it('turns a known @label into a chip and reports its id', async () => {
		const tags = [
			{ id: 'a1', label: 'Sam' },
			{ id: 'a2', label: 'Sam Lee' },
		]
		const { editor, md, changes } = await open('hi @Sam Lee and @Sam, @Sammy stays text', tags)
		const ids: string[] = []
		editor.state.doc.descendants((n) => {
			if (n.type.name === 'composerMention') ids.push(n.attrs.id)
		})
		expect(ids.sort()).toEqual(['a1', 'a2'])
		// The text reads the same with chips in it.
		expect(md()).toBe('hi @Sam Lee and @Sam, @Sammy stays text')
		expect(changes.at(-1)?.mentionIds.sort()).toEqual(['a1', 'a2'])
		editor.destroy()
	})

	it('reports the open @query while typing', async () => {
		const { editor, triggers } = await open('')
		editor.commands.insertContent('hello @sa')
		expect(triggers.at(-1)).toBe('sa')
		editor.commands.insertContent('m ')
		expect(triggers.at(-1)).toBeNull()
		editor.destroy()
	})
})

// Typing a character the way the browser does: the suggestion plugin awaits its item list.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

async function typeText(editor: Editor, text: string) {
	for (const char of text) {
		// A text node, not a string: a bare ' ' string is parsed as HTML and the space is dropped.
		editor.commands.insertContent({ type: 'text', text: char })
		await settle()
	}
}

function pressEnter(editor: Editor): boolean {
	const event = new KeyboardEvent('keydown', { key: 'Enter' })
	return editor.view.someProp('handleKeyDown', (f) => f(editor.view, event)) === true
}

function pressKey(editor: Editor, init: KeyboardEventInit): boolean {
	const event = new KeyboardEvent('keydown', init)
	return editor.view.someProp('handleKeyDown', (f) => f(editor.view, event)) === true
}

describe('message box lists', () => {
	// The caret at the end of the document, in the last (empty) item.
	async function inEmptyItem(list: string) {
		const box = await open(`${list}one\n${list.startsWith('1') ? '2. ' : '- '}`)
		box.editor.commands.focus('end')
		return box
	}

	for (const [name, list] of [
		['bullet', '- '],
		['numbered', '1. '],
	] as const) {
		it(`leaves a ${name} list on Shift+Enter in an empty item`, async () => {
			const { editor } = await inEmptyItem(list)
			expect(editor.isActive('listItem')).toBe(true)
			expect(pressKey(editor, { key: 'Enter', shiftKey: true })).toBe(true)
			expect(editor.isActive('listItem')).toBe(false)
			expect(editor.state.selection.$from.parent.type.name).toBe('paragraph')
			editor.destroy()
		})

		it(`leaves a ${name} list on Enter in an empty item`, async () => {
			const { editor } = await inEmptyItem(list)
			editor.commands.keyboardShortcut('Enter')
			expect(editor.isActive('listItem')).toBe(false)
			editor.destroy()
		})
	}

	// The composer hands this key on and the editor's own keymap answers it (a new line), so the key
	// handlers return true here. What matters is that the caret stays in the item.
	it('keeps Shift+Enter in an item with text inside the list', async () => {
		const { editor } = await open('- one')
		editor.commands.focus('end')
		pressKey(editor, { key: 'Enter', shiftKey: true })
		expect(editor.isActive('listItem')).toBe(true)
		editor.destroy()
	})
})

describe('message box emoji list', () => {
	function withEmojiView() {
		const states: EmojiMenuState[] = []
		const viewKeys = vi.fn(() => true)
		const createEmojiView = (state: EmojiMenuState): EmojiMenuView => {
			states.push(state)
			return { update: (next) => states.push(next), onKeyDown: viewKeys, destroy: vi.fn() }
		}
		return { states, viewKeys, createEmojiView }
	}

	it('has no emoji list unless the host supplies one', async () => {
		const { editor } = await open('')
		await typeText(editor, ':smi')
		expect(editor.storage.emojiSuggestion).toBeUndefined()
		editor.destroy()
	})

	it('puts the picked emoji in the message as text', async () => {
		const { states, createEmojiView } = withEmojiView()
		const { editor, md } = await open('', [], { createEmojiView })
		await typeText(editor, 'hi :smi')
		const state = states.at(-1)
		const smile = state?.items.find((i) => i.shortcode === 'smile')
		expect(smile).toBeDefined()
		if (!smile) return
		state?.select(smile)
		expect(md()).toBe(`hi ${smile.emoji}`)
		editor.destroy()
	})

	it('gives Enter to the open list instead of sending', async () => {
		const { states, viewKeys, createEmojiView } = withEmojiView()
		const onKeyDown = vi.fn(() => false)
		const { editor } = await open('', [], { createEmojiView, onKeyDown })
		await typeText(editor, ':smi')
		expect(states.length).toBeGreaterThan(0)
		expect(pressEnter(editor)).toBe(true)
		expect(viewKeys).toHaveBeenCalled()
		expect(onKeyDown).not.toHaveBeenCalled()
		editor.destroy()
	})

	it('sends on Enter again once the list is closed', async () => {
		const { states, createEmojiView } = withEmojiView()
		const onKeyDown = vi.fn(() => true)
		const { editor } = await open('', [], { createEmojiView, onKeyDown })
		await typeText(editor, ':smi')
		states.at(-1)?.dismiss()
		await settle()
		expect(pressEnter(editor)).toBe(true)
		expect(onKeyDown).toHaveBeenCalledTimes(1)
		editor.destroy()
	})
})

describe('pasted tables', () => {
	const sheet =
		'<table><tbody><tr><td>Name</td><td>Qty</td></tr><tr><td>Apples</td><td>3</td></tr></tbody></table>'

	it('puts a sheet table (no header cells) in the shape markdown needs', () => {
		const shaped = shapeTablesForMarkdown(sheet)
		expect(shaped).toContain('<th>Name</th>')
		expect(shaped).toContain('<td>Apples</td>')
	})

	it('moves header cells below the first row and flattens multi-line cells', () => {
		const page =
			'<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><th>row</th><td><p>x</p><p>y</p></td></tr></tbody></table>'
		const shaped = shapeTablesForMarkdown(page)
		expect(shaped).toContain('<td>row</td>')
		expect(shaped).toContain('<td>x y</td>')
	})

	it('arrives as a markdown table', async () => {
		const { editor, md } = await open('')
		// What a paste does: the editor's own hook shapes the HTML, then it is read into the document.
		const shaped = editor.view.someProp('transformPastedHTML', (f) => f(sheet)) ?? sheet
		const dom = new DOMParser().parseFromString(shaped, 'text/html').body
		const slice = ProseMirrorParser.fromSchema(editor.schema).parseSlice(dom)
		editor.view.dispatch(editor.state.tr.replaceSelection(slice))
		expect(md().trim()).toBe('| Name | Qty |\n| --- | --- |\n| Apples | 3 |')
		editor.destroy()
	})

	it('leaves HTML without a table alone', () => {
		expect(shapeTablesForMarkdown('<p>hi</p>')).toBe('<p>hi</p>')
	})
})

describe('pasting an address over selected words', () => {
	// What the page does on a paste: the editor's paste hooks see the clipboard text, and the first one to say yes wins.
	function paste(editor: Editor, text: string): boolean {
		const event = { clipboardData: { getData: () => text } } as unknown as ClipboardEvent
		return Boolean(editor.view.someProp('handlePaste', (f) => f(editor.view, event, Slice.empty)))
	}
	const select = (editor: Editor, from: number, to: number) =>
		editor.commands.setTextSelection({ from, to })

	it('turns the words into the link, keeps them selected and tells the host', async () => {
		const events: ComposerLinkEvent[] = []
		const { editor, md } = await open('read the docs here', [], {
			onLinkEvent: (e) => events.push(e),
		})
		select(editor, 10, 14)
		expect(paste(editor, 'https://example.com/docs')).toBe(true)
		expect(md()).toContain('read the [docs](https://example.com/docs) here')
		expect(editor.state.selection.from).toBe(10)
		expect(editor.state.selection.to).toBe(14)
		expect(events).toEqual([{ type: 'pasted', href: 'https://example.com/docs' }])
	})

	it('undoes in one step', async () => {
		const { editor, md } = await open('read the docs here')
		select(editor, 10, 14)
		paste(editor, 'https://example.com')
		expect(editor.commands.undo()).toBe(true)
		expect(md()).toBe('read the docs here')
	})

	it('gives a bare domain https and a mail address mailto', async () => {
		const { editor, md } = await open('docs and mail')
		select(editor, 1, 5)
		paste(editor, 'example.com/docs')
		expect(md()).toContain('[docs](https://example.com/docs)')
		select(editor, 10, 14)
		paste(editor, 'mailto:team@example.com')
		expect(md()).toContain('[mail](mailto:team@example.com)')
	})

	it('puts the new address on words that are already a link', async () => {
		const { editor, md } = await open('see [docs](https://old.example.com) now')
		select(editor, 5, 9)
		paste(editor, 'https://new.example.com')
		expect(md()).toContain('[docs](https://new.example.com)')
		expect(md()).not.toContain('old.example.com')
	})

	it('pastes as text when nothing is selected, or the clipboard is more than one address', async () => {
		const { editor } = await open('read the docs here')
		editor.commands.setTextSelection(3)
		expect(paste(editor, 'https://example.com')).toBe(false)
		select(editor, 10, 14)
		expect(paste(editor, 'https://example.com and more')).toBe(false)
		expect(paste(editor, 'https://example.com\nhttps://example.org')).toBe(false)
		expect(paste(editor, 'docs')).toBe(false)
	})

	it('says when the caret leaves the link and when an undo takes it away', async () => {
		const events: ComposerLinkEvent[] = []
		const { editor } = await open('read the docs here', [], { onLinkEvent: (e) => events.push(e) })
		select(editor, 10, 14)
		paste(editor, 'https://example.com')
		events.length = 0
		editor.commands.setTextSelection(2)
		expect(events).toEqual([{ type: 'left' }])
		events.length = 0
		select(editor, 10, 14)
		editor.commands.undo()
		expect(events).toEqual([{ type: 'undone' }])
	})
})
