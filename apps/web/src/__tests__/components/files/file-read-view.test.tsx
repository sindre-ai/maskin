import { FileReadView, hasBlockStructure } from '@/components/files/file-read-view'
import type { ActorListItem, FileDetail } from '@/lib/api'
import type { AttachingObject } from '@/lib/viewer-provenance'
import { render, screen } from '@testing-library/react'
import type { ComponentProps, ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

vi.mock('@tanstack/react-router', () => ({
	Link: ({ children, to, className }: { children: ReactNode; to?: string; className?: string }) => (
		<a href={to} className={className}>
			{children}
		</a>
	),
}))

const TABLE_AND_BULLETS = [
	'# Calls',
	'',
	'- First point',
	'- Second point',
	'',
	'|#|Firm|Seconds|',
	'|--|--|--|',
	'|1|Tennberg ApS|126|',
	'|2|Hartmann ApS|53|',
	'',
].join('\n')

const TRANSCRIPT = [
	'# Weekly sync',
	'',
	'Magnus: Let us start with the release.',
	'Sebastian: The build is green. We ship today.',
	'',
].join('\n')

function file(content: string): FileDetail {
	return {
		id: 'file-1',
		name: 'notes.md',
		mimeType: 'text/markdown',
		content,
		encoding: 'utf8',
		sizeBytes: content.length,
		createdAt: '2026-11-16T10:00:00Z',
	} as FileDetail
}

function mount(content: string, props: Partial<ComponentProps<typeof FileReadView>> = {}) {
	return render(
		<FileReadView
			file={file(content)}
			workspaceId="ws-1"
			author={null}
			attachers={[]}
			driverNames={new Map()}
			onOpenEditor={() => undefined}
			onAsk={() => undefined}
			{...props}
		/>,
		{ wrapper: TestWrapper },
	)
}

describe('hasBlockStructure', () => {
	it('is true for a table, a bullet list, a numbered list and a code fence', () => {
		expect(hasBlockStructure('|a|b|\n|--|--|\n|1|2|')).toBe(true)
		expect(hasBlockStructure('| a | b |\n| :-- | --: |\n| 1 | 2 |')).toBe(true)
		expect(hasBlockStructure('intro\n\n- one\n- two')).toBe(true)
		expect(hasBlockStructure('1. one\n2. two')).toBe(true)
		expect(hasBlockStructure('text\n```\ncode\n```')).toBe(true)
	})

	it('is false for prose, headings, a pipe in a sentence and a horizontal rule', () => {
		expect(hasBlockStructure(TRANSCRIPT)).toBe(false)
		expect(hasBlockStructure('Use a | b to choose.\nNext line.')).toBe(false)
		expect(hasBlockStructure('one\n\n---\n\n* * *\n\ntwo')).toBe(false)
	})
})

describe('FileReadView', () => {
	it('shows a file with a table and bullets as a document, not as a row per line', async () => {
		const { container } = mount(TABLE_AND_BULLETS)

		expect(await screen.findByRole('table')).toBeInTheDocument()
		expect(container.querySelectorAll('li')).toHaveLength(2)
		expect(screen.getByRole('columnheader', { name: 'Firm' })).toBeInTheDocument()
		expect(screen.queryByText('Tap a line to pin a comment')).toBeNull()
		expect(screen.getByRole('button', { name: 'Ask about this file' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Edit and review' })).toBeInTheDocument()
	})

	it('keeps plain prose as one tappable row per line', () => {
		mount(TRANSCRIPT)

		expect(screen.getByText('Tap a line to pin a comment')).toBeInTheDocument()
		expect(
			screen.getByRole('button', { name: 'Magnus: Let us start with the release.' }),
		).toBeInTheDocument()
		expect(screen.queryByRole('table')).toBeNull()
	})

	it('uses the first-line heading as the title and does not draw it again in the body', async () => {
		mount(TABLE_AND_BULLETS)

		expect(await screen.findByRole('heading', { level: 1, name: 'Calls' })).toBeInTheDocument()
		expect(screen.getAllByText('Calls')).toHaveLength(1)
		expect(screen.queryByText('notes.md')).toBeNull()
	})

	it('does not draw the heading again in the plain line list', () => {
		mount(TRANSCRIPT)

		expect(screen.getByRole('heading', { level: 1, name: 'Weekly sync' })).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Weekly sync' })).toBeNull()
	})

	it('falls back to the file name when the first line is not a heading', async () => {
		mount('Intro line\n\n## Later heading\n\n- one\n- two')

		expect(screen.getByRole('heading', { level: 1, name: 'notes.md' })).toBeInTheDocument()
		expect(await screen.findByText('Later heading')).toBeInTheDocument()
	})

	it('shows type, author and age on the meta line, and no size or file name', () => {
		const author = { id: 'a-1', name: 'Strategist', type: 'agent' } as ActorListItem
		mount(TRANSCRIPT, { author })

		expect(screen.getByText('Markdown')).toBeInTheDocument()
		expect(screen.getByText('Strategist')).toBeInTheDocument()
		expect(screen.queryByText(/\bKB\b|\bB\b$/)).toBeNull()
		expect(screen.queryByText('notes.md')).toBeNull()
	})

	it('shows the empty line, and keeps Edit and review, when the file has no text', () => {
		mount('')

		expect(
			screen.getByText('This file has no text yet. Choose Edit and review to start writing.'),
		).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Edit and review' })).toBeInTheDocument()
	})

	it('draws no Attached to row when nothing is attached', () => {
		mount(TRANSCRIPT)

		expect(screen.queryByText(/Attached to/)).toBeNull()
	})

	it('shows one Attached to row per item, naming the driver when there is one', () => {
		const attachers = [
			{
				id: 'obj-1',
				title: 'Mandates bet',
				type: 'bet',
				driverId: 'a-1',
				driverType: 'agent',
				attacherName: 'Strategist',
				attachedAt: '2026-11-16T10:00:00Z',
				targetArchived: false,
			},
			{
				id: 'obj-2',
				title: 'Loose task',
				type: 'task',
				driverId: null,
				driverType: null,
				attacherName: 'Strategist',
				attachedAt: '2026-11-16T10:00:00Z',
				targetArchived: false,
			},
		] as AttachingObject[]
		mount(TRANSCRIPT, { attachers, driverNames: new Map([['a-1', 'Strategist']]) })

		const rows = screen.getAllByRole('link')
		expect(rows).toHaveLength(2)
		expect(rows[0]).toHaveTextContent('Attached to Mandates bet')
		expect(rows[0]).toHaveTextContent('Strategist')
		expect(rows[1]).toHaveTextContent('Attached to Loose task')
		expect(rows[1]).not.toHaveTextContent('Strategist')
	})
})
