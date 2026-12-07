import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS, VIEWPORTS } from '../helpers/viewports'

/**
 * For You — the v4 feed (`Maskin For You - Feed v4`).
 *
 * One scrolling column: the briefing cards, then a card per curated item. Cards
 * view expands them all, List view collapses them to rows, and an option taken
 * posts the reply and leaves a green receipt in the card's place.
 *
 * The curated For You list and the briefing files are mocked so the surface is deterministic; display settings
 * hit the real backend.
 */

interface FeedItemInput {
	id: string
	/** The ask — the decision's title, or the comment's opening line. */
	title: string
	type: string
	status: string
	/** The object's own name, shown in the meta line as context. */
	objectTitle?: string
	hoursAgo?: number
	decision?: boolean
	/** Comment body under the opening line. Long, to prove nothing is cut. */
	body?: string
}

// The agent that wrote each comment. The card's message box is addressed to the author, so a card
// needs one to show it; the id is not in the workspace's actor list, so the box reads "the agent".
const SENDER_ID = '00000000-0000-4000-8000-0000000000bb'
const MESSAGE_BOX = { name: 'Message the agent', exact: true } as const

// Every card in the feed exists because an agent @-mentioned the reader, so
// each fixture item carries that comment. `decision: true` makes it a
// structured ask, whose options become the card's buttons.
function buildItem(workspaceId: string, input: FeedItemInput) {
	return {
		entity_type: 'object' as const,
		entity_id: input.id,
		unread_count: 2,
		mentioning_unread_count: 2,
		max_unread_attention: 3,
		latest_event_id: 42,
		latest_activity_at: new Date(Date.now() - (input.hoursAgo ?? 4) * 3_600_000).toISOString(),
		object: {
			id: input.id,
			title: input.objectTitle ?? `${input.title} (object)`,
			type: input.type,
			status: input.status,
			content: 'The durable spec, which the card must not show.',
			workspaceId,
			driver: null,
			metadata: {},
		},
		latest_mention: {
			event_id: 42,
			actor_id: SENDER_ID,
			created_at: new Date(Date.now() - (input.hoursAgo ?? 4) * 3_600_000).toISOString(),
			content: input.body
				? `${input.title}

${input.body}`
				: input.title,
			attention: 3,
			decision: input.decision
				? {
						title: input.title,
						summary:
							'A page 200 people use every day was rewritten and nobody has opened it. I have run the suite.',
						ask: 'This ships to every workspace at once, so I will not merge it alone.',
						options: [
							{
								label: 'Send back',
								consequences: ['Nothing ships today', 'Costs another review round'],
							},
							{
								label: 'Merge now',
								recommended: true,
								consequences: ['Ships tonight', 'No rollback once migrations run'],
							},
						],
					}
				: null,
		},
	}
}

function feed(workspaceId: string) {
	return [
		buildItem(workspaceId, {
			id: 'task-decision',
			title: 'Merge the trigger settings rewrite?',
			type: 'task',
			status: 'in_review',
			hoursAgo: 5,
			decision: true,
		}),
		buildItem(workspaceId, {
			id: 'task-edit-card',
			title: 'Finish the edit card, or cut it?',
			type: 'task',
			status: 'in_review',
			hoursAgo: 3,
			decision: true,
		}),
		buildItem(workspaceId, {
			id: 'task-loop-detail',
			title: 'Merge the loop detail page?',
			type: 'task',
			status: 'in_review',
			hoursAgo: 4,
			decision: true,
		}),
		buildItem(workspaceId, {
			id: 'insight-fyi',
			title: 'Is the feed too long?',
			type: 'insight',
			status: 'active',
			hoursAgo: 8,
			body: `${'Context the reader must be able to finish on the card. '.repeat(20)}The last line of the ask.`,
		}),
		buildItem(workspaceId, {
			id: 'bet-held',
			title: 'Rent a cloud Mac?',
			type: 'bet',
			status: 'blocked',
			hoursAgo: 72,
		}),
	]
}

// The page reads the Chief of Staff's curated list; each fixture card is one
// of its items, in the order given.
function curated(items: ReturnType<typeof feed>) {
	return items.map((item, index) => ({
		notification_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
		rank: index + 1,
		headline: item.latest_mention.content.split('\n')[0],
		rationale: null,
		created_at: item.latest_activity_at,
		entity_type: item.entity_type,
		entity_id: item.entity_id,
		session_id: null,
		object: item.object,
		latest_mention: item.latest_mention,
	}))
}

// Two HTML briefings, as the Chief of Staff and a loop would file them. The list
// carries no content; each card's title is read from its page.
const BRIEFING_PAGES = [
	{
		id: '0b1f6c1e-0000-4000-8000-000000000001',
		name: 'Briefing 2026-10-21.html',
		title: 'Two bets stalled; one needs your call',
	},
	{
		id: '0b1f6c1e-0000-4000-8000-000000000002',
		name: 'Pipeline 2026-10-20.html',
		title: 'Pipeline grew by four qualified leads',
	},
] as const

function briefingFile(
	workspaceId: string,
	page: (typeof BRIEFING_PAGES)[number],
	index: number,
	createdBy = '00000000-0000-4000-8000-0000000000aa',
) {
	const stamp = new Date(Date.UTC(2026, 9, 21 - index, 5)).toISOString()
	return {
		id: page.id,
		workspaceId,
		name: page.name,
		description: null,
		kind: 'briefing',
		mimeType: 'text/html',
		sizeBytes: 200,
		storageKey: `files/${page.id}`,
		createdBy,
		createdAt: stamp,
		updatedAt: stamp,
	}
}

async function mockBriefings(page: Page, workspaceId: string, createdBy?: string) {
	// `**` at the end: a single `*` would not match `/api/files/<id>`, so each page's detail
	// request would skip this mock and 404 against the real server.
	await page.route('**/api/files**', async (route) => {
		if (route.request().method() !== 'GET') return route.fallback()
		const url = new URL(route.request().url())
		if (url.pathname.endsWith('/api/files')) {
			if (url.searchParams.get('kind') !== 'briefing') return route.fallback()
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify(
					BRIEFING_PAGES.map((p, i) => briefingFile(workspaceId, p, i, createdBy)),
				),
			})
		}
		const index = BRIEFING_PAGES.findIndex((p) => url.pathname.endsWith(`/api/files/${p.id}`))
		if (index === -1) return route.fallback()
		const found = BRIEFING_PAGES[index]
		if (!found) return route.fallback()
		return route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				...briefingFile(workspaceId, found, index, createdBy),
				content: `<!doctype html><html><head><title>${found.title}</title></head><body><h1>${found.title}</h1><p>All quiet otherwise.</p></body></html>`,
				encoding: 'utf8',
				url: '',
			}),
		})
	})
}

async function mockFeed(
	page: Page,
	workspaceId: string,
	items = feed(workspaceId),
	briefingAuthorId?: string,
) {
	await mockBriefings(page, workspaceId, briefingAuthorId)
	await page.route('**/api/for-you*', async (route) => {
		if (route.request().method() !== 'GET') return route.fallback()
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ items: curated(items) }),
		})
	})
}

async function openViewMenu(page: Page) {
	await page.getByRole('button', { name: /display/i }).click()
}

async function pickView(page: Page, label: RegExp) {
	await openViewMenu(page)
	await page.getByRole('button', { name: label }).click()
	await page.keyboard.press('Escape')
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
	await page.waitForTimeout(200)
	const { scrollWidth, innerWidth } = await page.evaluate(() => ({
		scrollWidth: document.documentElement.scrollWidth,
		innerWidth: window.innerWidth,
	}))
	expect(
		scrollWidth,
		`${label}: page overflows horizontally — scrollWidth=${scrollWidth} innerWidth=${innerWidth}`,
	).toBeLessThanOrEqual(innerWidth + 1)
}

test.describe('For You v4 — the feed at every ship-gate viewport', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`brief, cards and rows all render @ ${vp.label}`, async ({ page, account }) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			await mockFeed(page, account.workspaceId)
			await page.goto(`/${account.workspaceId}`)

			// The briefing cards lead the column.
			const row = page.getByTestId('briefing-row')
			await expect(row).toBeVisible()
			await expect(row.getByTestId('briefing-card')).toHaveCount(BRIEFING_PAGES.length)
			await expect(row.getByText('Two bets stalled; one needs your call')).toBeVisible()

			// Cards view expands every card: the ask, the why and the composer.
			const cards = page.getByTestId('foryou-feed-card')
			await expect(cards.first()).toBeVisible()
			await expect(page.getByText('Merge the trigger settings rewrite?').first()).toBeVisible()
			await expect(
				cards.first().getByText(/A page 200 people use every day was rewritten/),
			).toBeVisible()
			// The message box names the agent the reply goes to.
			await expect(page.getByRole('textbox', MESSAGE_BOX).first()).toBeVisible()

			// A plain mention carries its whole body on the card — nothing is held
			// behind a "Read the rest" link any more.
			const fyiCard = cards.filter({ hasText: 'Is the feed too long?' })
			await expect(fyiCard.getByText('The last line of the ask.')).toBeVisible()
			await expect(page.getByText('Read the rest')).toHaveCount(0)

			await assertNoHorizontalOverflow(page, `${vp.label} cards`)

			// List view collapses them to one line each — the composer goes away.
			await pickView(page, /View: List/)
			await expect(page.getByRole('textbox', MESSAGE_BOX)).toHaveCount(0)
			await expect(page.getByText('Merge the trigger settings rewrite?').first()).toBeVisible()
			await assertNoHorizontalOverflow(page, `${vp.label} list`)

			// A row opens back up in place.
			await page.getByRole('button', { name: /Merge the trigger settings rewrite\?/ }).click()
			await expect(page.getByRole('textbox', MESSAGE_BOX).first()).toBeVisible()
		})
	}
})

test.describe('For You v4 — cards, options and the receipt', () => {
	test('renders one standalone card per curated item', async ({ page, account }) => {
		await mockFeed(page, account.workspaceId)
		await page.goto(`/${account.workspaceId}`)

		await expect(page.getByTestId('foryou-feed-card')).toHaveCount(5)
		// Every card is its own bordered block — the feed carries no group shells.
		await expect(page.getByTestId('foryou-feed-group')).toHaveCount(0)
	})

	test('the sidebar badge counts the curated items, not every unread mention', async ({
		page,
		account,
	}) => {
		await mockFeed(page, account.workspaceId)
		await page.goto(`/${account.workspaceId}`)

		await expect(page.getByTestId('foryou-feed-card')).toHaveCount(5)
		await expect(page.getByLabel('5 unread')).toBeVisible()
	})

	test('taking an option posts it and leaves a receipt', async ({ page, account }) => {
		// The reply marks the thread read, so the server drops it from the unread
		// feed straight away — the receipt has to survive that refetch.
		let dropped = false
		await page.route('**/api/for-you*', async (route) => {
			if (route.request().method() !== 'GET') return route.fallback()
			const items = feed(account.workspaceId).filter(
				(entry) => !dropped || entry.entity_id !== 'task-decision',
			)
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ items: curated(items) }),
			})
		})
		let posted: { entity_id?: string; content?: string } | null = null
		await page.route('**/api/events', async (route) => {
			if (route.request().method() !== 'POST') return route.fallback()
			posted = route.request().postDataJSON()
			dropped = true
			await route.fulfill({
				status: 201,
				contentType: 'application/json',
				body: JSON.stringify({ id: 99, action: 'commented' }),
			})
		})
		await page.goto(`/${account.workspaceId}`)

		const decisionCard = page
			.getByTestId('foryou-feed-card')
			.filter({ hasText: 'Merge the trigger settings rewrite?' })
		// The card leads with the question (its title) and its buttons are the options the
		// agent authored, with the recommended option's first consequence under its button.
		// There is no second question line.
		await expect(decisionCard.getByRole('button', { name: 'Merge now' })).toBeVisible()
		await expect(decisionCard.getByRole('button', { name: 'Send back' })).toBeVisible()
		await expect(decisionCard.getByText('Ships tonight', { exact: true })).toBeVisible()
		await expect(
			decisionCard.getByText(
				'This ships to every workspace at once, so I will not merge it alone.',
			),
		).toHaveCount(0)
		// The object's durable spec never reaches the card.
		await expect(
			decisionCard.getByText('The durable spec, which the card must not show.'),
		).toHaveCount(0)

		await decisionCard.getByRole('button', { name: 'Merge now' }).click()

		const receipt = page.getByTestId('decision-receipt')
		await expect(receipt).toBeVisible()
		await expect(receipt).toContainText('Merge now')
		await expect(receipt.getByRole('button', { name: 'Undo' })).toHaveCount(0)
		// The choice really went out as a reply on the thread.
		await expect.poll(() => posted?.content).toBe('Merge now')
		// …and the receipt is still there once the feed has refetched without it.
		await page.waitForTimeout(1200)
		await expect(page.getByTestId('decision-receipt')).toBeVisible()
	})

	test('a plain thread offers no options, only a composer', async ({ page, account }) => {
		await mockFeed(page, account.workspaceId)
		await page.goto(`/${account.workspaceId}`)

		const fyi = page.getByTestId('foryou-feed-card').filter({ hasText: 'Is the feed too long?' })
		await expect(fyi.getByRole('textbox', MESSAGE_BOX)).toBeVisible()
		await expect(fyi.getByRole('button', { name: 'Merge now' })).toHaveCount(0)
		await expect(fyi.getByRole('button', { name: 'Send back' })).toHaveCount(0)
	})

	test('the ··· menu carries the bulk actions with their counts', async ({ page, account }) => {
		await mockFeed(page, account.workspaceId)
		await page.goto(`/${account.workspaceId}`)

		await page.getByRole('button', { name: 'Feed actions' }).click()
		// There are no FYIs on a curated list, so there is nothing to bulk-dismiss as one.
		await expect(page.getByRole('menuitem', { name: /Dismiss all FYIs/ })).toHaveCount(0)
		await expect(page.getByRole('menuitem', { name: /Take every suggested option/ })).toBeVisible()
		await expect(page.getByRole('menuitem', { name: /Dismiss all/ }).last()).toBeVisible()
	})

	test('the filter pills stay off until the view menu switches them on', async ({
		page,
		account,
	}) => {
		await mockFeed(page, account.workspaceId)
		await page.goto(`/${account.workspaceId}`)

		await expect(page.getByRole('button', { name: /^Decisions \(/ })).toHaveCount(0)

		await openViewMenu(page)
		await page.getByRole('button', { name: /^Filter bar filter/ }).click()
		await page.getByRole('button', { name: /Show under the header/ }).click()
		await page.keyboard.press('Escape')

		await expect(page.getByRole('button', { name: /^Decisions \(/ })).toBeVisible()
		// Every card in this feed asks something (its comment holds a question mark), so
		// they are all Decisions and there are no Drafts or Updates to filter to.
		await expect(page.getByRole('button', { name: /^Updates \(/ })).toHaveCount(0)
		await expect(page.getByRole('button', { name: /^Drafts \(/ })).toHaveCount(0)
		const all = await page.getByTestId('foryou-feed-card').count()
		await page.getByRole('button', { name: /^Decisions \(/ }).click()
		await expect(page.getByTestId('foryou-feed-card')).toHaveCount(all)
		await expect(page.getByText('Is the feed too long?').first()).toBeVisible()
	})

	test('a filtered feed that runs dry says which filter is on and can show everything', async ({
		page,
		account,
	}) => {
		await page.route('**/api/for-you/dismissals', async (route) => {
			if (route.request().method() !== 'POST') return route.fallback()
			await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' })
		})
		await mockFeed(page, account.workspaceId)
		await page.goto(`/${account.workspaceId}`)
		await expect(page.getByTestId('foryou-feed-card').first()).toBeVisible()

		await openViewMenu(page)
		await page.getByRole('button', { name: /^Decisions/ }).click()
		await page.keyboard.press('Escape')

		// The last card goes: the filter stays on, so the feed says so instead of reading as cleared.
		const cards = page.getByTestId('foryou-feed-card')
		while ((await cards.count()) > 0) {
			await cards.first().getByRole('button', { name: 'Mark as read' }).click()
		}
		await expect(page.getByText('Nothing in Decisions')).toBeVisible()
		await openViewMenu(page)
		await expect(page.getByRole('button', { name: /^Decisions/ })).toBeVisible()
		await page.keyboard.press('Escape')

		await page.getByRole('button', { name: 'Show everything' }).click()
		await expect(page.getByText("You're caught up")).toBeVisible()
	})
})

test.describe('For You v4 — the card\u2019s own controls', () => {
	test('the timeline history loads only when it is opened, and folds away again', async ({
		page,
		account,
	}) => {
		await mockFeed(page, account.workspaceId)
		let historyRequests = 0
		await page.route('**/api/events/history*', async (route) => {
			if (route.request().method() !== 'GET') return route.fallback()
			const url = new URL(route.request().url())
			if (url.searchParams.get('entity_id') !== 'task-decision') return route.fallback()
			historyRequests++
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify([
					{
						id: 3,
						workspaceId: account.workspaceId,
						actorId: account.actorId,
						action: 'commented',
						entityType: 'object',
						entityId: 'task-decision',
						data: { content: 'Second pass: both blockers hold.' },
						createdAt: new Date().toISOString(),
					},
				]),
			})
		})
		await page.goto(`/${account.workspaceId}`)

		const card = page
			.getByTestId('foryou-feed-card')
			.filter({ hasText: 'Merge the trigger settings rewrite?' })
		await expect(card.getByRole('button', { name: /Show timeline history/ })).toBeVisible()
		expect(historyRequests).toBe(0)

		await card.getByRole('button', { name: /Show timeline history/ }).click()
		await expect(card.getByText('On this item', { exact: true })).toBeVisible({ timeout: 10_000 })
		await expect(card.getByText('Second pass: both blockers hold.')).toBeVisible({
			timeout: 10_000,
		})
		expect(historyRequests).toBeGreaterThan(0)

		await card.getByRole('button', { name: 'Hide' }).click()
		await expect(card.getByText('On this item', { exact: true })).toHaveCount(0)
	})

	test('the per-card dismiss takes the card out of the feed', async ({ page, account }) => {
		let dismissCalls = 0
		await page.route('**/api/for-you/dismissals', async (route) => {
			if (route.request().method() !== 'POST') return route.fallback()
			dismissCalls++
			await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' })
		})
		await mockFeed(page, account.workspaceId)
		await page.goto(`/${account.workspaceId}`)

		const card = page.getByTestId('foryou-feed-card').filter({ hasText: 'Is the feed too long?' })
		await card.getByRole('button', { name: 'Mark as read' }).click()

		await expect(
			page.getByTestId('foryou-feed-card').filter({ hasText: 'Is the feed too long?' }),
		).toHaveCount(0)
		expect(dismissCalls).toBeGreaterThan(0)
	})

	test('"Take every suggested option" answers each open card at once', async ({
		page,
		account,
	}) => {
		const posted: string[] = []
		await page.route('**/api/events', async (route) => {
			if (route.request().method() !== 'POST') return route.fallback()
			const body = route.request().postDataJSON() as { content?: string }
			if (body?.content) posted.push(body.content)
			await route.fulfill({
				status: 201,
				contentType: 'application/json',
				body: JSON.stringify({ id: 99, action: 'commented' }),
			})
		})
		await mockFeed(page, account.workspaceId)
		await page.goto(`/${account.workspaceId}`)

		await page.getByRole('button', { name: 'Feed actions' }).click()
		await page.getByRole('menuitem', { name: /Take every suggested option/ }).click()

		// The bulk tap opens a confirm step first; nothing is posted until it is taken.
		const dialog = page.getByRole('dialog', { name: 'Take every suggested option?' })
		await expect(dialog).toBeVisible()
		expect(posted.length).toBe(0)
		await dialog.getByRole('button', { name: 'Answer 3 cards' }).click()

		// Three of the five cards carry an agent-authored decision. The plain
		// insight and the blocked bet are mentions with nothing to answer.
		await expect(page.getByTestId('decision-receipt')).toHaveCount(3)
		await expect.poll(() => posted.length).toBe(3)
	})
})

test.describe('For You v4 — the briefing cards', () => {
	test('opens a briefing as a page, and an opened card turns seen', async ({ page, account }) => {
		await mockFeed(page, account.workspaceId)
		await page.goto(`/${account.workspaceId}`)

		const cards = page.getByTestId('briefing-card')
		await expect(cards).toHaveCount(BRIEFING_PAGES.length)
		await expect(cards.first()).toHaveAttribute('data-seen', 'false')

		await cards.first().click()
		const viewer = page.getByTestId('briefing-viewer')
		await expect(viewer).toBeVisible()
		await expect(viewer.locator('iframe')).toBeVisible()
		await expect(
			viewer
				.frameLocator('iframe')
				.getByRole('heading', { name: 'Two bets stalled; one needs your call' }),
		).toBeVisible()

		// The side buttons sit outside the frame: they must be on screen and hit-testable (an
		// ancestor with overflow:hidden would clip them while Playwright still calls them visible).
		const next = viewer.getByRole('button', { name: 'Next', exact: true })
		await expect(next).toBeVisible()
		const reachable = await next.evaluate((el) => {
			const r = el.getBoundingClientRect()
			const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
			return el.contains(hit)
		})
		expect(reachable).toBe(true)
		await next.click()
		await expect(viewer.getByRole('button', { name: /^Briefing 2:/ })).toHaveAttribute(
			'aria-current',
			'true',
		)

		await viewer.getByRole('button', { name: 'Previous', exact: true }).click()
		await expect(viewer.getByRole('button', { name: /^Briefing 1:/ })).toHaveAttribute(
			'aria-current',
			'true',
		)
		await viewer.getByRole('button', { name: 'Next', exact: true }).click()

		// Clicking the scrim beside the frame closes it, like the X.
		await page.mouse.click(8, 8)
		await expect(viewer).toHaveCount(0)

		// Both were opened, so both are seen, and that survives a reload.
		await page.reload()
		await expect(cards.first()).toHaveAttribute('data-seen', 'true')
	})

	test('draws nothing when there are no briefings', async ({ page, account }) => {
		await mockFeed(page, account.workspaceId)
		await page.route('**/api/files*', async (route) => {
			const url = new URL(route.request().url())
			if (url.searchParams.get('kind') !== 'briefing') return route.fallback()
			await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
		})
		await page.goto(`/${account.workspaceId}`)

		await expect(page.getByTestId('foryou-feed-card').first()).toBeVisible()
		await expect(page.getByTestId('briefing-row')).toHaveCount(0)
	})
})

test.describe('For You v4 — light and dark', () => {
	for (const scheme of ['light', 'dark'] as const) {
		test(`the briefing cards and the feed read in ${scheme} mode`, async ({ page, account }) => {
			await page.addInitScript((value) => {
				localStorage.setItem('maskin-theme', value)
			}, scheme)
			await mockFeed(page, account.workspaceId)
			await page.goto(`/${account.workspaceId}`)

			await expect(page.getByTestId('briefing-card').first()).toBeVisible()

			await expect(page.getByTestId('foryou-feed-card').first()).toBeVisible()
			await expect(page.getByRole('button', { name: 'Merge now' }).first()).toBeVisible()
		})
	}
})

test.describe('For You v4 — the briefing viewer', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`the page and the conversation panel share the viewer @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const agent = await account.api.createAgentActor(`Briefing Author ${Date.now()}`)
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)
			await mockFeed(page, account.workspaceId, undefined, agent.id)
			await page.goto(`/${account.workspaceId}`)

			await page.getByTestId('briefing-card').first().click()
			const viewer = page.getByTestId('briefing-viewer')
			await expect(viewer).toBeVisible()

			// The untrusted page stays in the sandboxed frame: no same-origin, no top navigation.
			const frame = viewer.locator('iframe')
			await expect(frame).toHaveAttribute(
				'sandbox',
				'allow-scripts allow-popups allow-popups-to-escape-sandbox',
			)
			await expect(
				viewer.frameLocator('iframe').getByRole('heading', { name: BRIEFING_PAGES[0].title }),
			).toBeVisible()

			const panel = viewer.getByRole('complementary', { name: 'Conversation' })
			await expect(panel).toBeVisible()
			await expect(panel.getByRole('button', { name: 'Tell me more' })).toBeVisible()
			await expect(panel.getByRole('textbox', { name: 'Talk about this briefing' })).toBeVisible()

			const viewerBox = await viewer.boundingBox()
			const frameBox = await frame.boundingBox()
			const panelBox = await panel.boundingBox()
			if (!viewerBox || !frameBox || !panelBox) throw new Error('viewer has no layout')

			if (vp.width < 768) {
				// A full page: it fills the screen, and the conversation sits under the page.
				expect(viewerBox.width).toBeGreaterThanOrEqual(vp.width - 1)
				expect(viewerBox.height).toBeGreaterThanOrEqual(vp.height - 1)
				expect(panelBox.y).toBeGreaterThanOrEqual(frameBox.y + frameBox.height - 1)
				// The page keeps real room to read.
				expect(frameBox.height).toBeGreaterThan(200)
			} else {
				// Two panes: the page on the left, the conversation beside it, the page wider.
				expect(panelBox.x).toBeGreaterThanOrEqual(frameBox.x + frameBox.width - 1)
				expect(frameBox.width).toBeGreaterThan(panelBox.width)
				expect(Math.abs(panelBox.y - frameBox.y)).toBeLessThan(200)
			}

			// Previous and Next are on screen and hit-testable.
			const next = viewer.getByRole('button', { name: 'Next', exact: true })
			await expect(next).toBeVisible()
			expect(
				await next.evaluate((el) => {
					const r = el.getBoundingClientRect()
					return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
				}),
			).toBe(true)

			await assertNoHorizontalOverflow(page, vp.label)
		})
	}

	test('typing in the conversation box does not turn the page', async ({ page, account }) => {
		await mockFeed(page, account.workspaceId)
		await page.goto(`/${account.workspaceId}`)
		await page.getByTestId('briefing-card').first().click()
		const viewer = page.getByTestId('briefing-viewer')
		await expect(viewer.getByRole('button', { name: /^Briefing 1:/ })).toHaveAttribute(
			'aria-current',
			'true',
		)

		const box = viewer.getByRole('textbox', { name: 'Talk about this briefing' })
		await box.click()
		await page.keyboard.type('jjk ')
		await expect(box).toHaveValue('jjk ')
		await expect(viewer.getByRole('button', { name: /^Briefing 1:/ })).toHaveAttribute(
			'aria-current',
			'true',
		)

		// With the focus off the box, J still moves on.
		await box.blur()
		await page.keyboard.press('j')
		await expect(viewer.getByRole('button', { name: /^Briefing 2:/ })).toHaveAttribute(
			'aria-current',
			'true',
		)
	})

	test('a message starts a chat with the agent that wrote the page, and the page goes along', async ({
		page,
		account,
	}) => {
		const agent = await account.api.createAgentActor(`Briefing Author ${Date.now()}`)
		await account.api.addWorkspaceMember(account.workspaceId, agent.id)
		await mockFeed(page, account.workspaceId, undefined, agent.id)

		const posted: Array<Record<string, unknown>> = []
		await page.route('**/api/conversations', async (route) => {
			if (route.request().method() !== 'POST') return route.fallback()
			posted.push(route.request().postDataJSON())
			await route.fulfill({
				status: 201,
				contentType: 'application/json',
				body: JSON.stringify({ id: '00000000-0000-4000-8000-00000000c0de' }),
			})
		})
		await page.goto(`/${account.workspaceId}`)
		await page.getByTestId('briefing-card').first().click()
		const viewer = page.getByTestId('briefing-viewer')

		await expect(viewer.getByRole('heading', { name: /^Talk to Briefing Author/ })).toBeVisible()
		await viewer.getByRole('textbox', { name: 'Talk about this briefing' }).fill('Go ahead with it')
		await page.keyboard.press('Enter')

		await expect.poll(() => posted.length).toBe(1)
		expect(posted[0]).toMatchObject({
			participant_actor_ids: [agent.id],
			initial_message: 'Go ahead with it',
			title: BRIEFING_PAGES[0].title,
			initial_message_metadata: {
				attachments: [{ file_id: BRIEFING_PAGES[0].id, mime_type: 'text/html' }],
			},
		})
	})

	for (const scheme of ['light', 'dark'] as const) {
		for (const vp of [VIEWPORTS.mobile, VIEWPORTS.tabletLandscape]) {
			test(`the viewer reads in ${scheme} mode @ ${vp.label}`, async ({
				page,
				account,
			}, testInfo) => {
				await page.setViewportSize({ width: vp.width, height: vp.height })
				await page.addInitScript((value) => {
					localStorage.setItem('maskin-theme', value)
				}, scheme)
				await mockFeed(page, account.workspaceId)
				await page.goto(`/${account.workspaceId}`)
				await page.getByTestId('briefing-card').first().click()
				const viewer = page.getByTestId('briefing-viewer')
				await expect(viewer).toBeVisible()
				const panel = viewer.getByRole('complementary', { name: 'Conversation' })
				await expect(panel.getByRole('button', { name: 'Tell me more' })).toBeVisible()

				// The panes use theme tokens: the class on <html> follows the chosen mode.
				const isDark = await page.evaluate(() =>
					document.documentElement.classList.contains('dark'),
				)
				expect(isDark).toBe(scheme === 'dark')
				const bg = await panel.evaluate((el) => getComputedStyle(el).backgroundColor)
				expect(bg).not.toBe('rgba(0, 0, 0, 0)')

				await page.waitForTimeout(300)
				await testInfo.attach(`briefing-viewer-${scheme}-${vp.width}`, {
					body: await page.screenshot(),
					contentType: 'image/png',
				})
			})
		}
	}
})

test.describe('For You v16 - Ask about this slide', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`fills and focuses the one conversation box, then moves with the slide @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			await mockFeed(page, account.workspaceId)
			const posted: unknown[] = []
			await page.route('**/api/conversations', async (route) => {
				if (route.request().method() === 'POST') posted.push(route.request().postDataJSON())
				await route.fallback()
			})
			await page.goto(`/${account.workspaceId}`)
			await page.getByTestId('briefing-card').first().click()
			const viewer = page.getByTestId('briefing-viewer')

			const ask = viewer.getByRole('button', { name: 'Ask about this slide' })
			await expect(ask).toBeVisible()
			await ask.click()

			const box = viewer.getByRole('textbox', { name: 'Talk about this briefing' })
			await expect(viewer.getByRole('textbox')).toHaveCount(1)
			await expect(box).toHaveValue(`About "${BRIEFING_PAGES[0].title}" (briefing 1 of 2): `)
			await expect(box).toBeFocused()

			// On the next slide the same control names that slide.
			await viewer.getByRole('button', { name: 'Next', exact: true }).click()
			await viewer.getByRole('button', { name: 'Ask about this slide' }).click()
			await expect(box).toHaveValue(`About "${BRIEFING_PAGES[1].title}" (briefing 2 of 2): `)

			// Nothing was sent, and the sandbox is untouched.
			expect(posted).toHaveLength(0)
			await expect(viewer.locator('iframe')).toHaveAttribute(
				'sandbox',
				'allow-scripts allow-popups allow-popups-to-escape-sandbox',
			)
			await assertNoHorizontalOverflow(page, vp.label)
		})
	}
})

// Decks the way the Chief of Staff files them: a slide is shown through `.slide.active`, with the
// deck's own previous / next pager inside each slide and its own keys. The story viewer has to
// hide that pager and walk every slide itself.
const DECK_PAGES = [
	{ id: '0b1f6c1e-0000-4000-8000-0000000000d1', title: 'First deck', slides: 3 },
	{ id: '0b1f6c1e-0000-4000-8000-0000000000d2', title: 'Second deck', slides: 2 },
] as const

function deckHtml(title: string, slides: number) {
	const sections = Array.from({ length: slides }, (_, n) => {
		return `<section class="slide${n === 0 ? ' active' : ''}"><h2>${title} slide ${n + 1}</h2><div class="foot"><span class="nav"><button class="pv">Prev</button><span class="n">${n + 1} / ${slides}</span><button class="nx">Next</button></span></div></section>`
	}).join('')
	const script =
		"<script>(function(){var s=[].slice.call(document.querySelectorAll('.slide')),i=0;function show(n){i=Math.max(0,Math.min(s.length-1,n));s.forEach(function(e,k){e.classList.toggle('active',k===i)})}addEventListener('keydown',function(e){if(e.key==='ArrowRight')show(i+1);if(e.key==='ArrowLeft')show(i-1)});[].forEach.call(document.querySelectorAll('.nx'),function(b){b.addEventListener('click',function(){show(i+1)})})})()</script>"
	return `<!doctype html><html><head><title>${title}</title><style>html,body{margin:0;height:100%}.slide{position:absolute;inset:0;opacity:0;visibility:hidden}.slide.active{opacity:1;visibility:visible}</style></head><body>${sections}${script}</body></html>`
}

async function mockDecks(page: Page, workspaceId: string) {
	await page.route('**/api/files**', async (route) => {
		if (route.request().method() !== 'GET') return route.fallback()
		const url = new URL(route.request().url())
		const file = (deck: (typeof DECK_PAGES)[number], index: number) => {
			const stamp = new Date(Date.UTC(2026, 9, 21 - index, 5)).toISOString()
			return {
				id: deck.id,
				workspaceId,
				name: `${deck.title}.html`,
				description: null,
				kind: 'briefing',
				mimeType: 'text/html',
				sizeBytes: 400,
				storageKey: `files/${deck.id}`,
				createdBy: '00000000-0000-4000-8000-0000000000aa',
				createdAt: stamp,
				updatedAt: stamp,
			}
		}
		if (url.pathname.endsWith('/api/files')) {
			if (url.searchParams.get('kind') !== 'briefing') return route.fallback()
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify(DECK_PAGES.map(file)),
			})
		}
		const index = DECK_PAGES.findIndex((deck) => url.pathname.endsWith(`/api/files/${deck.id}`))
		const deck = DECK_PAGES[index]
		if (!deck) return route.fallback()
		return route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				...file(deck, index),
				content: deckHtml(deck.title, deck.slides),
				encoding: 'utf8',
				url: '',
			}),
		})
	})
	await page.route('**/api/for-you*', async (route) => {
		if (route.request().method() !== 'GET') return route.fallback()
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ items: [] }),
		})
	})
}

test.describe('For You v4 — the story-style briefing viewer', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`one pager walks every slide of every briefing @ ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			await mockDecks(page, account.workspaceId)
			await page.goto(`/${account.workspaceId}`)
			await page.getByTestId('briefing-card').first().click()
			const viewer = page.getByTestId('briefing-viewer')
			const deck = viewer.frameLocator('iframe')
			const next = viewer.getByRole('button', { name: 'Next', exact: true })
			const previous = viewer.getByRole('button', { name: 'Previous', exact: true })

			// The deck's own pager is gone: the viewer's is the only one.
			await expect(deck.locator('.slide.active h2')).toHaveText('First deck slide 1')
			await expect(deck.locator('.foot .nav:visible')).toHaveCount(0)
			await expect(viewer.getByText('1 / 3')).toBeVisible()
			await expect(previous).toBeDisabled()

			// Slide two is visible, not blank (the page is shown through the class active).
			await next.click()
			await expect(deck.locator('.slide.active h2')).toHaveText('First deck slide 2')
			await expect(deck.locator('.slide.active h2')).toBeVisible()
			await expect(viewer.getByText('2 / 3')).toBeVisible()

			// A key inside the frame moves one slide, not two (the deck's own keys are off).
			await deck.locator('body').click({ position: { x: 4, y: 4 } })
			await page.keyboard.press('ArrowRight')
			await expect(deck.locator('.slide.active h2')).toHaveText('First deck slide 3')
			await expect(viewer.getByText('3 / 3')).toBeVisible()

			// Past the last slide: the first slide of the next briefing.
			await next.click()
			await expect(deck.locator('.slide.active h2')).toHaveText('Second deck slide 1')
			await expect(viewer.getByText('1 / 2')).toBeVisible()
			await expect(viewer.getByRole('button', { name: /^Briefing 2:/ })).toHaveAttribute(
				'aria-current',
				'true',
			)

			// And back: the last slide of the briefing before.
			await previous.click()
			await expect(deck.locator('.slide.active h2')).toHaveText('First deck slide 3')

			// A click on a far segment opens that briefing on its first slide.
			await viewer.getByRole('button', { name: /^Briefing 2:/ }).click()
			await expect(deck.locator('.slide.active h2')).toHaveText('Second deck slide 1')
			await expect(next).toBeEnabled()
			await next.click()
			await expect(next).toBeDisabled()

			await assertNoHorizontalOverflow(page, vp.label)
		})
	}
})
