import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const useObject = vi.fn()
const toast = vi.fn()
// The field list per type in the workspace schema, which the card reads its fact rows from.
let fieldDefinitions: Record<string, { name: string; type: string }[]> = {}

vi.mock('sonner', () => ({ toast: (...args: unknown[]) => toast(...args) }))
vi.mock('@/hooks/use-objects', () => ({ useObject: (id: string) => useObject(id) }))
// What the server's GitHub read says: undefined while it loads.
let githubReply: unknown
// Like the real hook: nothing at all when the chip was not allowed to look up.
vi.mock('@/hooks/use-github-link', () => ({
	useGithubLink: (_workspaceId: string, _target: unknown, enabled: boolean) =>
		enabled ? githubReply : undefined,
}))
vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({ data: [{ id: 'actor-1', name: 'Developer', type: 'agent' }] }),
}))
vi.mock('@/hooks/use-object-type-label', () => ({
	useObjectTypeLabel: () => (type: string) => type.charAt(0).toUpperCase() + type.slice(1),
}))
vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	// Keep the real WorkspaceContext: useCanWrite reads it directly.
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({ workspace: { settings: { field_definitions: fieldDefinitions } } }),
}))
vi.mock('@tanstack/react-router', () => ({
	Link: ({
		children,
		className,
		...rest
	}: { children: React.ReactNode; className?: string } & Record<string, unknown>) => (
		<a
			href="/x"
			className={className}
			aria-label={rest['aria-label'] as string | undefined}
			tabIndex={rest.tabIndex as number | undefined}
		>
			{children}
		</a>
	),
}))

import {
	GithubCardOrLink,
	GithubReferenceChip,
	ObjectReferenceCard,
	ObjectReferenceChip,
	PREVIEW_BOUNDS_ATTR,
	placePreview,
} from '@/components/chat/linked-object-reference'
import { unfoldCards } from '../../unfold-cards'

const WS = 'ws-1'
const ID = 'a7167fde-3f84-42ce-800d-2ba2362944ea'
const fallback = <a href="/original">the original link</a>

function objectRow(overrides: Record<string, unknown> = {}) {
	return {
		id: ID,
		workspaceId: WS,
		type: 'bet',
		status: 'active',
		title: 'Chat preview cards',
		content: 'Text',
		driver: 'actor-1',
		...overrides,
	}
}

const renderChip = () =>
	render(<ObjectReferenceChip workspaceId={WS} objectId={ID} fallback={fallback} />)

// The status ring inside the chip's link, when there is one. The type is an icon.
const chipRings = () =>
	Array.from(screen.getByRole('link').querySelectorAll<SVGElement>('svg[viewBox="0 0 18 18"]'))

describe('ObjectReferenceChip', () => {
	beforeEach(() => useObject.mockReset())

	it('keeps the original link while the object loads', () => {
		useObject.mockReturnValue({ data: undefined, isLoading: true })
		renderChip()
		expect(screen.getByText('the original link')).toBeInTheDocument()
	})

	it('reads type, status, title and owner as one link', () => {
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderChip()
		expect(
			screen.getByRole('link', { name: 'Bet, Active: Chat preview cards, Developer' }),
		).toBeInTheDocument()
		expect(screen.queryByText('the original link')).not.toBeInTheDocument()
	})

	it('leaves the owner out of the name when nobody has the object', () => {
		useObject.mockReturnValue({ data: objectRow({ driver: null }), isLoading: false })
		renderChip()
		expect(
			screen.getByRole('link', { name: 'Bet, Active: Chat preview cards' }),
		).toBeInTheDocument()
	})

	it('keeps a draft a plain link when its card follows, and draws a chip when none does', () => {
		useObject.mockReturnValue({
			data: objectRow({ preview: { kind: 'email', label: 'Email' } }),
			isLoading: false,
		})
		const { unmount } = render(
			<ObjectReferenceChip workspaceId={WS} objectId={ID} fallback={fallback} />,
		)
		expect(screen.getByText('the original link')).toBeInTheDocument()
		unmount()
		render(
			<ObjectReferenceChip
				workspaceId={WS}
				objectId={ID}
				fallback={fallback}
				cardFollows={false}
			/>,
		)
		expect(screen.queryByText('the original link')).not.toBeInTheDocument()
		expect(screen.getByRole('link', { name: /Chat preview cards/ })).toBeInTheDocument()
	})

	it('says Deleted object when the object is missing or in another workspace', () => {
		for (const data of [undefined, objectRow({ workspaceId: 'other' })]) {
			useObject.mockReturnValue({ data, isLoading: false })
			const { unmount } = renderChip()
			expect(screen.getByText('Deleted item')).toBeInTheDocument()
			unmount()
		}
	})
})

describe('GithubReferenceChip', () => {
	const pull = { type: 'pull', owner: 'sindre-ai', repo: 'maskin', number: 2637 } as const
	const issue = { type: 'issue', owner: 'sindre-ai', repo: 'maskin', number: 12 } as const

	it('draws a pull request as an icon, repo and number, and opens GitHub in a new tab', () => {
		const href = 'https://github.com/sindre-ai/maskin/pull/2637'
		render(<GithubReferenceChip target={pull} href={href} />)
		const chip = screen.getByRole('link', { name: 'Pull request maskin #2637, opens GitHub' })
		expect(chip).toHaveAttribute('href', href)
		expect(chip).toHaveAttribute('target', '_blank')
		expect(chip).toHaveAttribute('rel', 'noopener noreferrer')
		expect(chip).toHaveTextContent('maskin #2637')
		// The pull-request icon and the arrow out of the app, nothing else: no status dot.
		expect(chip.querySelectorAll('svg')).toHaveLength(2)
		expect(chip.querySelector('svg.lucide-git-pull-request')).not.toBeNull()
		expect(chip.querySelector('svg.lucide-arrow-up-right')).not.toBeNull()
		expect(chip.querySelector('span.rounded-full')).toBeNull()
	})

	it('draws an issue with the circle-dot icon', () => {
		render(
			<GithubReferenceChip target={issue} href="https://github.com/sindre-ai/maskin/issues/12" />,
		)
		const chip = screen.getByRole('link', { name: 'Issue maskin #12, opens GitHub' })
		expect(chip.querySelector('svg.lucide-circle-dot')).not.toBeNull()
		expect(chip).toHaveTextContent('maskin #12')
	})

	it('wears the same plate as every other chip', () => {
		render(<GithubReferenceChip target={pull} href="https://github.com/a/maskin/pull/2637" />)
		expect(screen.getByRole('link')).toHaveClass(
			'bg-(--chip-plate,var(--color-muted))',
			'rounded-md',
			'box-decoration-clone',
		)
	})
})

describe('GithubReferenceChip with a lookup', () => {
	const pull = { type: 'pull', owner: 'sindre-ai', repo: 'maskin', number: 2637 } as const
	const href = 'https://github.com/sindre-ai/maskin/pull/2637'
	const ok = {
		ok: true,
		kind: 'pull',
		repo: 'sindre-ai/maskin',
		number: 2637,
		title: 'Add the lookup route',
		state: 'merged',
		author: 'octo',
		headBranch: 'feat/lookup',
		baseBranch: 'main',
		updatedAt: '2026-12-01T10:00:00Z',
	}

	afterEach(() => {
		githubReply = undefined
	})

	it('shows the state as a status ring once the server has read it, and says it in the name', () => {
		githubReply = ok
		render(<GithubReferenceChip target={pull} href={href} workspaceId={WS} lookup />)
		const chip = screen.getByRole('link', {
			name: 'Pull request, Merged: Add the lookup route, opens GitHub',
		})
		expect(chip).toHaveAttribute('href', href)
		expect(chip).toHaveAttribute('target', '_blank')
		const state = chip.querySelector('[data-github-state="merged"]')
		expect(state).not.toBeNull()
		// Merged is the done ring, a solid disc with a tick, drawn in plain ink: no colour tone.
		const ring = state?.querySelector('svg')
		expect(ring).toHaveAttribute('aria-hidden', 'true')
		expect(ring?.querySelector('path.stroke-background')).not.toBeNull()
		expect(ring?.getAttribute('class')).toContain('text-foreground')
		expect(chip.querySelector('span.rounded-full')).toBeNull()
	})

	it.each([
		['open', 'circle[stroke-dasharray="9.42 18.85"]'],
		['draft', 'circle[stroke-dasharray="2.2 2.2"]'],
		['closed', 'path[d^="M6.5 6.5"]'],
	])('draws %s with a ring of its own shape', (state, shape) => {
		githubReply = { ...ok, state }
		render(<GithubReferenceChip target={pull} href={href} workspaceId={WS} lookup />)
		const ring = screen.getByRole('link').querySelector(`[data-github-state="${state}"] svg`)
		expect(ring?.querySelector(shape)).not.toBeNull()
	})

	it.each([
		['still loading', undefined],
		['not readable', { ok: false }],
	])('is exactly the plain chip while %s', (_, reply) => {
		githubReply = reply
		render(<GithubReferenceChip target={pull} href={href} workspaceId={WS} lookup />)
		const chip = screen.getByRole('link', { name: 'Pull request maskin #2637, opens GitHub' })
		expect(chip.querySelector('span.rounded-full')).toBeNull()
		expect(chip.querySelectorAll('svg')).toHaveLength(2)
	})

	it('never looks up a link the message did not allow', () => {
		githubReply = ok
		render(<GithubReferenceChip target={pull} href={href} />)
		expect(
			screen.getByRole('link', { name: 'Pull request maskin #2637, opens GitHub' }),
		).toBeTruthy()
	})
})

describe('GithubCardOrLink', () => {
	const href = 'https://github.com/sindre-ai/maskin/pull/2637'
	const link = {
		href,
		target: { type: 'pull', owner: 'sindre-ai', repo: 'maskin', number: 2637 },
	} as const
	const plain = <a href={href}>the plain chip</a>

	afterEach(() => {
		githubReply = undefined
	})

	it.each([
		['while the state loads', undefined],
		['when the state cannot be read', { ok: false }],
	])('keeps the plain chip %s, with no card', (_, reply) => {
		githubReply = reply
		render(<GithubCardOrLink workspaceId={WS} link={link} fallback={plain} />)
		expect(screen.getByText('the plain chip')).toBeInTheDocument()
		expect(document.querySelector('[data-linked-card]')).toBeNull()
	})

	it('draws the card in place of the chip when the state is read: kind, state, title, author and branches', async () => {
		githubReply = {
			ok: true,
			kind: 'pull',
			repo: 'sindre-ai/maskin',
			number: 2637,
			title: 'Add the lookup route',
			state: 'open',
			author: 'octo',
			headBranch: 'feat/lookup',
			baseBranch: 'main',
			updatedAt: '2026-12-01T10:00:00Z',
		}
		render(<GithubCardOrLink workspaceId={WS} link={link} fallback={plain} />)
		expect(screen.queryByText('the plain chip')).not.toBeInTheDocument()
		// Cards start folded: kind, title and state on one row.
		expect(screen.getByText('Add the lookup route')).toBeInTheDocument()
		expect(screen.getByText('Open')).toBeInTheDocument()
		await userEvent.click(screen.getByRole('button', { name: /Unfold card/ }))
		const card = screen.getByRole('link', { name: /Pull request, Open: Add the lookup route/ })
		expect(card).toHaveAttribute('href', href)
		expect(card).toHaveAttribute('target', '_blank')
		expect(card).toHaveTextContent('PULL REQUEST')
		expect(card).toHaveTextContent('sindre-ai/maskin, feat/lookup into main')
		expect(card).toHaveTextContent('Branches')
		expect(card).toHaveTextContent('octo')
		expect(card).toHaveTextContent('Updated')
	})

	it('tells Merged from Open by ring and word in plain ink, and keeps the card from taking the chat link style', async () => {
		githubReply = {
			ok: true,
			kind: 'pull',
			repo: 'sindre-ai/maskin',
			number: 2637,
			title: 'Add the lookup route',
			state: 'merged',
			author: 'octo',
			headBranch: 'feat/lookup',
			baseBranch: 'main',
			updatedAt: '2026-12-01T10:00:00Z',
		}
		render(<GithubCardOrLink workspaceId={WS} link={link} fallback={plain} />)
		const word = screen.getByText('Merged')
		expect(word.className).toContain('text-foreground')
		expect(word.className).not.toContain('text-status')
		expect(word.parentElement?.querySelector('svg path.stroke-background')).not.toBeNull()
		await userEvent.click(screen.getByRole('button', { name: /Unfold card/ }))
		const card = screen.getByRole('link', { name: /Pull request, Merged: Add the lookup route/ })
		expect(card.className).toContain('no-underline!')
		expect(card.className).toContain('text-foreground!')
		expect(screen.getAllByText('Add the lookup route').pop()?.className).toContain(
			'group-hover:underline',
		)
	})
})

describe('ObjectReferenceChip plate', () => {
	beforeEach(() => useObject.mockReset())

	it('shows the part of the title before a long dash and keeps the full title in the name', () => {
		useObject.mockReturnValue({
			data: objectRow({ title: 'David Harboe \u2014 Norlix (CTO & Co-founder)' }),
			isLoading: false,
		})
		renderChip()
		const link = screen.getByRole('link', { name: /^Bet, Active: David Harboe \u2014 Norlix/ })
		expect(link).toHaveTextContent('David Harboe')
		expect(link).not.toHaveTextContent('Norlix')
	})

	it('cuts a title over 90 characters with an ellipsis and keeps the full title in the name', () => {
		const title = `${'word '.repeat(30)}end`
		useObject.mockReturnValue({ data: objectRow({ title }), isLoading: false })
		renderChip()
		const link = screen.getByRole('link', { name: `Bet, Active: ${title}, Developer` })
		expect(link.textContent).toMatch(/word…$/)
		expect(link.textContent?.length).toBeLessThan(95)
	})

	it('ends with the status ring, never a coloured dot', () => {
		useObject.mockReturnValue({ data: objectRow({ status: 'in_review' }), isLoading: false })
		renderChip()
		const rings = chipRings()
		expect(rings).toHaveLength(1)
		// The chip's own name says the status, so the ring is decorative: hidden, no title text.
		expect(rings[0]).toHaveAttribute('aria-hidden', 'true')
		expect(rings[0].querySelector('title')).toBeNull()
		expect(rings[0].querySelector('circle[stroke-dasharray="14.1 18.85"]')).not.toBeNull()
		expect(screen.getByRole('link').querySelector('span.rounded-full')).toBeNull()
		expect(rings[0].getAttribute('class')).not.toContain('text-status-')
	})

	it('draws the blocked ring with the pause mark in the warning colour', () => {
		useObject.mockReturnValue({ data: objectRow({ status: 'blocked' }), isLoading: false })
		renderChip()
		const rings = chipRings()
		expect(rings[0].querySelector('path[d^="M7.4"]')).not.toBeNull()
		expect(rings[0].getAttribute('class')).toContain('text-warning')
	})

	it('draws no status ring for an object with no status', () => {
		useObject.mockReturnValue({ data: objectRow({ status: '' }), isLoading: false })
		renderChip()
		expect(chipRings()).toHaveLength(0)
	})

	it('leads with a kind icon at 0.85em in the type colour, not a dot', () => {
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderChip()
		const icon = screen.getByRole('link').querySelector('svg')
		expect(icon).toHaveAttribute('aria-hidden', 'true')
		expect(icon).toHaveAttribute('width', '0.85em')
		expect(icon?.getAttribute('class')).toContain('text-type-bet-text')
	})

	it('gives each built-in type its icon and a custom type the neutral tag', () => {
		const iconOf = (type: string) => {
			useObject.mockReturnValue({ data: objectRow({ type }), isLoading: false })
			const { unmount } = renderChip()
			const classes = screen.getByRole('link').querySelector('svg')?.getAttribute('class') ?? ''
			unmount()
			return classes
		}
		const icons = ['contact', 'company', 'insight', 'bet', 'task', 'file'].map(iconOf)
		expect(icons[0]).toContain('lucide-user')
		expect(icons[1]).toContain('lucide-building')
		expect(icons[2]).toContain('lucide-lightbulb')
		expect(icons[3]).toContain('lucide-target')
		expect(icons[4]).toContain('lucide-square-check')
		expect(icons[5]).toContain('lucide-file-text')
		const custom = iconOf('article')
		expect(custom).toContain('lucide-tag')
		expect(custom).toContain('text-muted-foreground')
	})

	it('has no status word and no owner avatar', () => {
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderChip()
		const link = screen.getByRole('link', { name: /Bet, Active/ })
		expect(link).toHaveTextContent(/^\u2060?Chat preview cards\u2060?$/)
		expect(link.querySelector('img, [data-slot="avatar"]')).toBeNull()
	})

	it('draws the loading chip in the same plate with the original link text and a pulsing dot', () => {
		useObject.mockReturnValue({ data: undefined, isLoading: true })
		renderChip()
		const link = screen.getByText('the original link').closest('a')
		expect(link).toHaveAttribute('href', '/original')
		expect(link?.className).toContain('bg-(--chip-plate,var(--color-muted))')
		expect(link?.querySelector('[aria-hidden="true"]')?.className).toContain('animate-pulse')
	})

	it('draws the deleted chip with a trash icon and a dashed border at the sentence size', () => {
		useObject.mockReturnValue({ data: undefined, isLoading: false })
		renderChip()
		const chip = screen.getByText('Deleted item')
		expect(chip.className).toContain('border-dashed')
		expect(chip.className).not.toMatch(/text-\[/)
		expect(chip.querySelector('svg')?.getAttribute('class')).toContain('lucide-trash')
	})
})

describe('ObjectReferenceCard face', () => {
	beforeEach(() => {
		useObject.mockReset()
		fieldDefinitions = {
			bet: [
				{ name: 'title', type: 'text' },
				{ name: 'priority', type: 'enum' },
				{ name: 'Owner team', type: 'text' },
				{ name: 'Source', type: 'text' },
				{ name: 'Budget', type: 'number' },
			],
		}
	})
	afterEach(() => {
		fieldDefinitions = {}
	})
	// A card starts folded; open it to test what is inside.
	const renderCard = () => {
		const view = render(<ObjectReferenceCard workspaceId={WS} objectId={ID} />)
		unfoldCards()
		return view
	}

	it('has an icon tile in the type colours, the type name as the eyebrow and the status as a badge', () => {
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderCard()
		const link = screen.getByRole('link')
		const tile = link.querySelector('span.size-6')
		expect(tile?.className).toContain('bg-type-bet-bg')
		expect(tile?.querySelector('svg')).not.toBeNull()
		expect(screen.getByText('Bet')).toHaveClass('eyebrow')
		expect(link).toHaveTextContent('Active')
		expect(link.querySelector('svg[role="img"][aria-label="Status active"]')).not.toBeNull()
		expect(link.querySelector('[class*="bg-status-"]')).toBeNull()
		expect(link).toHaveTextContent('Chat preview cards')
		expect(link).toHaveTextContent('Text')
	})

	it('uses the secondary tile colours for a type with no colour of its own', () => {
		useObject.mockReturnValue({ data: objectRow({ type: 'contact' }), isLoading: false })
		renderCard()
		expect(screen.getByRole('link').querySelector('span.size-6')?.className).toContain(
			'bg-secondary',
		)
	})

	it('has no Updated line: the owner row is the footer', () => {
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderCard()
		expect(screen.queryByText(/Updated/)).not.toBeInTheDocument()
	})

	it('draws no fact rows when no field is filled in', () => {
		useObject.mockReturnValue({ data: objectRow({ metadata: { priority: '' } }), isLoading: false })
		renderCard()
		expect(screen.queryByText('Priority')).not.toBeInTheDocument()
		expect(screen.queryByText('Owner team')).not.toBeInTheDocument()
	})

	it('draws one fact row for one filled field, labelled with the field name', () => {
		useObject.mockReturnValue({
			data: objectRow({ metadata: { priority: 'P2' } }),
			isLoading: false,
		})
		renderCard()
		expect(screen.getByText('Priority')).toBeInTheDocument()
		expect(screen.getByText('P2')).toBeInTheDocument()
		expect(screen.queryByText('Source')).not.toBeInTheDocument()
	})

	it('draws at most one fact row, the first of the schema', () => {
		useObject.mockReturnValue({
			data: objectRow({
				metadata: { Budget: 5, Source: 'Referral', 'Owner team': 'Growth', priority: 'P1' },
			}),
			isLoading: false,
		})
		renderCard()
		expect(screen.getByText('Priority')).toBeInTheDocument()
		for (const label of ['Budget', 'Owner team', 'Source']) {
			expect(screen.queryByText(label)).not.toBeInTheDocument()
		}
	})

	it('says an object was deleted, with a trash icon, in the dashed look', () => {
		useObject.mockReturnValue({ data: undefined, isLoading: false })
		renderCard()
		const card = screen.getByText('This item was deleted')
		expect(card).toHaveClass('border-dashed', 'italic')
		expect(card.querySelector('svg')?.getAttribute('class')).toContain('lucide-trash')
	})
})

describe('ObjectReferenceCard fold', () => {
	beforeEach(() => useObject.mockReset())
	const renderCard = () => render(<ObjectReferenceCard workspaceId={WS} objectId={ID} />)
	const card = () => document.querySelector('[data-linked-card]') as HTMLElement

	it('starts as one folded row with no link', () => {
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderCard()
		const row = screen.getByRole('button', { name: 'Unfold card: Chat preview cards' })
		expect(row).toHaveAttribute('aria-expanded', 'false')
		expect(row).toHaveTextContent('Chat preview cards')
		expect(screen.queryByRole('link')).toBeNull()
	})

	it('unfolds with the fold button beside the link and not inside it', async () => {
		const user = userEvent.setup()
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderCard()
		await user.click(screen.getByRole('button', { name: /^Unfold card/ }))
		const button = screen.getByRole('button', { name: 'Fold card' })
		expect(button).toHaveAttribute('aria-expanded', 'true')
		expect(button.closest('a')).toBeNull()
		expect(card().contains(screen.getByRole('link'))).toBe(true)
		expect(screen.getAllByRole('link')).toHaveLength(1)
	})

	it('unfolds and folds again, and keeps focus on its button', async () => {
		const user = userEvent.setup()
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderCard()
		await user.click(screen.getByRole('button', { name: /^Unfold card/ }))
		expect(screen.getByRole('button', { name: 'Fold card' })).toHaveFocus()
		await user.click(screen.getByRole('button', { name: 'Fold card' }))
		const row = screen.getByRole('button', { name: 'Unfold card: Chat preview cards' })
		expect(screen.queryByRole('link')).toBeNull()
		expect(row).toHaveFocus()
	})

	it('unfolds and folds from the keyboard with Enter and Space', async () => {
		const user = userEvent.setup()
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderCard()
		await user.tab()
		expect(screen.getByRole('button', { name: /^Unfold card/ })).toHaveFocus()
		await user.keyboard('{Enter}')
		expect(screen.getByRole('button', { name: 'Fold card' })).toHaveFocus()
		await user.keyboard(' ')
		expect(screen.getByRole('button', { name: /^Unfold card/ })).toHaveFocus()
	})

	it('does not navigate or open the card when the fold button is clicked', async () => {
		const user = userEvent.setup()
		const onClick = vi.fn()
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderCard()
		await user.click(screen.getByRole('button', { name: /^Unfold card/ }))
		const link = screen.getByRole('link')
		link.addEventListener('click', onClick)
		await user.click(screen.getByRole('button', { name: 'Fold card' }))
		expect(onClick).not.toHaveBeenCalled()
	})

	it('keeps one marker on the card for every state of it', async () => {
		const user = userEvent.setup()
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderCard()
		expect(document.querySelectorAll('[data-linked-card]')).toHaveLength(1)
		await user.click(screen.getByRole('button', { name: /^Unfold card/ }))
		expect(document.querySelectorAll('[data-linked-card]')).toHaveLength(1)
	})

	it('has no fold button on the loading card or the deleted card', () => {
		useObject.mockReturnValue({ data: undefined, isLoading: true })
		const { unmount } = renderCard()
		expect(screen.queryByRole('button')).toBeNull()
		unmount()
		useObject.mockReturnValue({ data: undefined, isLoading: false })
		renderCard()
		expect(screen.queryByRole('button')).toBeNull()
	})
})

describe('ObjectReferenceChip preview', () => {
	const realMatchMedia = window.matchMedia
	const setPointerDesktop = (matches: boolean) => {
		window.matchMedia = ((query: string) => ({
			matches,
			media: query,
			addEventListener: () => {},
			removeEventListener: () => {},
		})) as unknown as typeof window.matchMedia
	}
	const chip = () => screen.getByRole('link', { name: /Bet, Active: Chat preview cards/ })
	const preview = () => document.querySelector('[data-linked-preview]')

	beforeEach(() => {
		useObject.mockReset()
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		setPointerDesktop(true)
	})
	afterEach(() => {
		window.matchMedia = realMatchMedia
	})

	it('opens the card under the chip on hover and closes it on leave', async () => {
		const user = userEvent.setup()
		renderChip()
		expect(preview()).toBeNull()
		await user.hover(chip())
		expect(preview()).not.toBeNull()
		expect(preview()?.textContent).toContain('Chat preview cards')
		await user.unhover(chip())
		expect(preview()).toBeNull()
	})

	it('opens on keyboard focus and closes when focus leaves it', async () => {
		const user = userEvent.setup()
		renderChip()
		await user.tab()
		expect(chip()).toHaveFocus()
		expect(preview()).not.toBeNull()
		await user.tab()
		await user.tab()
		expect(preview()).not.toBeNull()
		await user.tab()
		expect(preview()).toBeNull()
	})

	it('closes on Escape', async () => {
		const user = userEvent.setup()
		renderChip()
		await user.hover(chip())
		expect(preview()).not.toBeNull()
		await user.keyboard('{Escape}')
		expect(preview()).toBeNull()
	})

	it('is a non-modal dialog named Object preview, in the accessibility tree', async () => {
		const user = userEvent.setup()
		renderChip()
		await user.hover(chip())
		const dialog = screen.getByRole('dialog', { name: 'Item preview' })
		expect(dialog).toBe(preview())
		expect(dialog).not.toHaveAttribute('aria-hidden')
		expect(dialog).not.toHaveAttribute('aria-modal')
	})

	it('holds the card as plain content with Copy link and Open as its only controls', async () => {
		const user = userEvent.setup()
		renderChip()
		await user.hover(chip())
		const dialog = screen.getByRole('dialog', { name: 'Item preview' })
		expect(dialog).toHaveTextContent('Chat preview cards')
		expect(dialog.querySelectorAll('a')).toHaveLength(1)
		expect(screen.getByRole('link', { name: 'Open' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument()
		expect(dialog.querySelectorAll('button')).toHaveLength(1)
		expect(dialog.querySelector('[data-linked-card]')).toBeNull()
	})

	it('moves from the chip into Copy link and then Open with Tab', async () => {
		const user = userEvent.setup()
		renderChip()
		await user.tab()
		expect(chip()).toHaveFocus()
		await user.tab()
		expect(screen.getByRole('button', { name: 'Copy link' })).toHaveFocus()
		await user.tab()
		expect(screen.getByRole('link', { name: 'Open' })).toHaveFocus()
	})

	it('closes on Escape from inside the preview and puts focus back on the chip', async () => {
		const user = userEvent.setup()
		renderChip()
		await user.tab()
		await user.tab()
		expect(screen.getByRole('button', { name: 'Copy link' })).toHaveFocus()
		await user.keyboard('{Escape}')
		expect(preview()).toBeNull()
		expect(chip()).toHaveFocus()
	})

	it('copies the address the chip links to and says so', async () => {
		const user = userEvent.setup()
		toast.mockReset()
		const writeText = vi.fn().mockResolvedValue(undefined)
		Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
		renderChip()
		await user.tab()
		await user.tab()
		expect(screen.getByRole('button', { name: 'Copy link' })).toHaveFocus()
		await user.keyboard('{Enter}')
		expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/${WS}/objects/${ID}`)
		expect(toast).toHaveBeenCalledWith('Link copied', { duration: 1800 })
	})

	it('shows the card skeleton while the object loads', () => {
		useObject.mockReturnValue({ data: undefined, isLoading: true })
		renderChip()
		fireEvent.mouseEnter(screen.getByText('the original link').parentElement as HTMLElement)
		expect(preview()?.querySelector('[aria-busy="true"]')).not.toBeNull()
	})

	it('opens nothing below 640px or on touch', async () => {
		setPointerDesktop(false)
		const user = userEvent.setup()
		renderChip()
		await user.hover(chip())
		await user.tab()
		expect(preview()).toBeNull()
	})

	it('has no preview for a deleted object', () => {
		useObject.mockReturnValue({ data: undefined, isLoading: false })
		renderChip()
		act(() => {
			fireEvent.mouseEnter(screen.getByText('Deleted item'))
		})
		expect(preview()).toBeNull()
	})
})

describe('placePreview', () => {
	// A chat pane beside the list at a 1024 screen: the pane starts at x=482.
	const pane = { left: 482, right: 1024 }

	it("opens from the chip's left edge when the card fits in the pane", () => {
		expect(placePreview({ left: 500, right: 560 }, pane, 1024)).toEqual({ side: 'start' })
	})

	it("opens from the chip's right edge when only that fits in the pane", () => {
		expect(placePreview({ left: 900, right: 980 }, pane, 1024)).toEqual({ side: 'end' })
	})

	it('pins to the pane and shrinks to it when neither edge fits', () => {
		const narrow = { left: 482, right: 700 }
		expect(placePreview({ left: 520, right: 600 }, narrow, 1024)).toEqual({
			side: 'pinned',
			left: 490,
			width: 202,
		})
	})

	it('keeps the screen rule when the bounds are the whole screen', () => {
		const screen = { left: 0, right: 1024 }
		expect(placePreview({ left: 100, right: 160 }, screen, 1024)).toEqual({ side: 'start' })
		expect(placePreview({ left: 900, right: 980 }, screen, 1024)).toEqual({ side: 'end' })
	})
})

describe('ObjectReferenceChip preview in a pane', () => {
	const realMatchMedia = window.matchMedia
	const realClientWidth = Object.getOwnPropertyDescriptor(document.documentElement, 'clientWidth')
	const rect = (left: number, right: number) =>
		({ left, right, top: 0, bottom: 20, width: right - left, height: 20, x: left, y: 0 }) as DOMRect
	let boundsRect = rect(0, 0)
	let chipRect = rect(0, 0)
	// The chip's line pieces. One for a chip on a single line; a chip that wraps has one per line.
	let pieces: DOMRect[] | null = null

	beforeEach(() => {
		useObject.mockReset()
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		window.matchMedia = ((query: string) => ({
			matches: true,
			media: query,
			addEventListener: () => {},
			removeEventListener: () => {},
		})) as unknown as typeof window.matchMedia
		Object.defineProperty(document.documentElement, 'clientWidth', {
			configurable: true,
			value: 1024,
		})
		pieces = null
		vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
			this: Element,
		) {
			if (this.hasAttribute('data-linked-preview')) {
				// Where a browser puts the absolutely positioned card: against the chip's containing
				// block, which runs from the first line piece's left to the last piece's right (and is
				// no wider than nothing when the chip wraps from a line end to the next line's start).
				const line = pieces ?? [chipRect]
				const first = line[0] as DOMRect
				const last = line[line.length - 1] as DOMRect
				const style = (this as HTMLElement).style
				const width = style.width ? Number.parseFloat(style.width) : 380
				const cbLeft = first.left
				const cbRight = Math.max(first.left, last.right)
				const right =
					style.right !== ''
						? cbRight - Number.parseFloat(style.right)
						: cbLeft + Number.parseFloat(style.left || '0') + width
				return rect(right - width, right)
			}
			return this.hasAttribute(PREVIEW_BOUNDS_ATTR) ? boundsRect : chipRect
		})
		vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(
			() => (pieces ?? [chipRect]) as unknown as DOMRectList,
		)
	})
	afterEach(() => {
		vi.restoreAllMocks()
		window.matchMedia = realMatchMedia
		if (realClientWidth)
			Object.defineProperty(document.documentElement, 'clientWidth', realClientWidth)
		else Reflect.deleteProperty(document.documentElement, 'clientWidth')
	})

	const hoverInPane = async (pane: { left: number; right: number } | null) => {
		const user = userEvent.setup()
		const { container } = render(
			<div {...(pane ? { [PREVIEW_BOUNDS_ATTR]: '' } : {})}>
				<ObjectReferenceChip workspaceId={WS} objectId={ID} fallback={fallback} />
			</div>,
		)
		if (pane) {
			boundsRect = rect(pane.left, pane.right)
			const el = container.firstElementChild as HTMLElement
			Object.defineProperty(el, 'clientWidth', { value: pane.right - pane.left })
		}
		await user.hover(screen.getByRole('link', { name: /Bet, Active: Chat preview cards/ }))
		return document.querySelector<HTMLElement>('[data-linked-preview]')
	}

	it('opens from the left edge inside the pane', async () => {
		chipRect = rect(500, 560)
		const card = await hoverInPane({ left: 482, right: 1024 })
		expect(card?.style.left).toBe('0px')
		expect(card?.style.width).toBe('')
	})

	it('right-aligns to the chip when the left-aligned card would run past the pane', async () => {
		chipRect = rect(900, 980)
		const card = await hoverInPane({ left: 482, right: 1024 })
		expect(card?.style.right).toBe('0px')
	})

	it('pins to the pane and narrows when neither edge fits', async () => {
		chipRect = rect(520, 600)
		const card = await hoverInPane({ left: 482, right: 700 })
		expect(card?.style.left).toBe('-30px')
		expect(card?.style.width).toBe('202px')
	})

	it('lands the card on the chip when the chip wraps from a line end to the next line start', async () => {
		// The first piece ends the first line (960 to 1020); the last starts the next (640 to 680).
		// The card's containing block is then as wide as nothing, so the card is measured and moved
		// until its right edge meets the chip's (1020), not left past the pane.
		pieces = [rect(960, 1020), rect(640, 680)]
		chipRect = rect(640, 1020)
		const card = await hoverInPane({ left: 482, right: 1024 })
		expect(card?.style.right).toBe('-60px')
	})

	it('keeps the screen rule with no pane', async () => {
		chipRect = rect(900, 980)
		const card = await hoverInPane(null)
		expect(card?.style.right).toBe('0px')
		expect(card?.style.width).toBe('')
	})
})

describe('ObjectReferenceChip sheet', () => {
	const realMatchMedia = window.matchMedia
	const setPointerDesktop = (matches: boolean) => {
		window.matchMedia = ((query: string) => ({
			matches,
			media: query,
			addEventListener: () => {},
			removeEventListener: () => {},
		})) as unknown as typeof window.matchMedia
	}
	const chip = () => screen.getByRole('link', { name: /Bet, Active: Chat preview cards/ })
	// The sheet is the modal dialog; the hover preview is a non-modal one with the same name.
	const sheet = () =>
		Array.from(document.querySelectorAll('[role="dialog"]')).find(
			(el) => el.getAttribute('aria-modal') === 'true',
		) ?? null

	beforeEach(() => {
		useObject.mockReset()
		toast.mockReset()
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		setPointerDesktop(false)
	})
	afterEach(() => {
		window.matchMedia = realMatchMedia
	})

	it('opens the sheet on a tap instead of leaving, with the card as plain content', async () => {
		const user = userEvent.setup()
		renderChip()
		expect(sheet()).toBeNull()
		await user.click(chip())
		const dialog = sheet()
		expect(dialog).toHaveAttribute('aria-modal', 'true')
		expect(dialog?.textContent).toContain('Chat preview cards')
		expect(dialog?.textContent).toContain('Developer')
		// The card is not a link: the only link in the sheet is Open.
		expect(screen.getAllByRole('link', { name: 'Open' })).toHaveLength(1)
		expect(dialog?.querySelectorAll('a')).toHaveLength(1)
		expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
		// The sheet's card is not counted as a card of the message.
		expect(dialog?.querySelector('[data-linked-card]')).toBeNull()
	})

	it('closes with Close and Escape, and focus goes back to the chip', async () => {
		const user = userEvent.setup()
		renderChip()
		await user.click(chip())
		await user.click(screen.getByRole('button', { name: 'Close' }))
		expect(sheet()).toBeNull()
		await waitFor(() => expect(chip()).toHaveFocus())
		await user.click(chip())
		expect(sheet()).not.toBeNull()
		await user.keyboard('{Escape}')
		expect(sheet()).toBeNull()
		await waitFor(() => expect(chip()).toHaveFocus())
	})

	it('copies the address and says so; says nothing when there is no clipboard', async () => {
		const user = userEvent.setup()
		const writeText = vi.fn().mockResolvedValue(undefined)
		Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
		renderChip()
		await user.click(chip())
		await user.click(screen.getByRole('button', { name: 'Copy link' }))
		expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/${WS}/objects/${ID}`)
		expect(toast).toHaveBeenCalledWith('Link copied', { duration: 1800 })

		toast.mockReset()
		Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
		await user.click(screen.getByRole('button', { name: 'Copy link' }))
		expect(toast).not.toHaveBeenCalled()
	})

	it('shows the card skeleton in the sheet while the object loads', async () => {
		const user = userEvent.setup()
		useObject.mockReturnValue({ data: undefined, isLoading: true })
		renderChip()
		await user.click(screen.getByText('the original link'))
		expect(sheet()?.querySelector('[aria-busy="true"]')).not.toBeNull()
		expect(screen.getByRole('link', { name: 'Open' })).toBeInTheDocument()
	})

	it('opens no sheet for a deleted object', async () => {
		const user = userEvent.setup()
		useObject.mockReturnValue({ data: undefined, isLoading: false })
		renderChip()
		await user.click(screen.getByText('Deleted item'))
		expect(sheet()).toBeNull()
	})

	it('opens no sheet on a pointer device at 640px or wider', async () => {
		const user = userEvent.setup()
		setPointerDesktop(true)
		renderChip()
		await user.click(chip())
		expect(sheet()).toBeNull()
	})
})
