import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { TestAPI } from '../helpers/api.helper'
import { headerMenuItem } from '../helpers/chat-header'
import { SHIP_GATE_VIEWPORTS, VIEWPORTS } from '../helpers/viewports'

/**
 * E2E coverage for the v2 Chats surface: the header Display panel, the grouped
 * conversation list, the two-row thread header (focus mode + close), the
 * participants popover, and the new-chat zero state.
 *
 * `chats.spec.ts` keeps the SSE/multi-party path; this spec owns the v2 shell.
 * Requires a live backend — every conversation is created through the real
 * `/api/conversations` routes via TestAPI.
 */

interface SeededChats {
	plain: string
	pinned: string
	archived: string
}

async function seedChats(api: TestAPI, workspaceId: string): Promise<SeededChats> {
	const stamp = Date.now()
	const plain = await api.createConversation(workspaceId, {
		title: `V2 Plain ${stamp}`,
		participant_actor_ids: [],
		initial_message: 'A plain conversation',
	})
	const pinned = await api.createConversation(workspaceId, {
		title: `V2 Pinned ${stamp}`,
		participant_actor_ids: [],
		initial_message: 'A pinned conversation',
	})
	const archived = await api.createConversation(workspaceId, {
		title: `V2 Archived ${stamp}`,
		participant_actor_ids: [],
		initial_message: 'An archived conversation',
	})
	await api.updateConversationMe(pinned.id, workspaceId, { pinned: true })
	await api.updateConversationMe(archived.id, workspaceId, { archived: true })
	return { plain: plain.title, pinned: pinned.title, archived: archived.title }
}

async function expectNoHorizontalOverflow(page: Page) {
	const overflow = await page.evaluate(() => {
		const el = document.scrollingElement
		return el ? el.scrollWidth - el.clientWidth : 0
	})
	// A one-pixel rounding slack; anything more is a real horizontal scrollbar.
	expect(overflow).toBeLessThanOrEqual(1)
}

// The Show choices live in the Display panel's Show section, which opens collapsed. The panel is
// closed again so the next call opens it fresh.
async function openFilter(page: Page, label: string) {
	await page.getByRole('button', { name: /^Display/ }).click()
	const panel = page.getByRole('dialog')
	await panel.getByRole('button', { name: /^Show filter/ }).click()
	await panel.getByRole('button', { name: label, exact: true }).click()
	await page.keyboard.press('Escape')
	await expect(panel).toBeHidden()
}

test.describe('Chats v2 — Show filter', () => {
	test('filters the list, writes the URL, and survives a reload', async ({ page, account }) => {
		const chats = await seedChats(account.api, account.workspaceId)
		const list = page.getByTestId('chat-list-v2')

		await page.goto(`/${account.workspaceId}/chats`)
		await expect(list.getByText(chats.plain)).toBeVisible({ timeout: 15_000 })

		// Archived is one of the two lists the pills do not cover; it opens from the menu.
		await openFilter(page, 'Archived')
		await expect(page).toHaveURL(/[?&]filter=archived/)
		const archivedList = page.getByTestId('conversation-list')
		await expect(archivedList.getByText(chats.archived)).toBeVisible({ timeout: 15_000 })
		await expect(archivedList.getByText(chats.plain)).toBeHidden()

		await page.reload()
		await expect(page).toHaveURL(/[?&]filter=archived/)
		await expect(archivedList.getByText(chats.archived)).toBeVisible({ timeout: 15_000 })
		await expect(archivedList.getByText(chats.plain)).toBeHidden()

		await openFilter(page, 'All')
		await expect(page).not.toHaveURL(/filter=/)
		await expect(page.getByTestId('chat-list-v2').getByText(chats.plain)).toBeVisible({
			timeout: 15_000,
		})
	})

	test('shows the filter-specific empty copy when nothing matches', async ({ page, account }) => {
		await page.goto(`/${account.workspaceId}/chats`)
		await expect(page.getByTestId('chat-list-v2')).toBeVisible({ timeout: 15_000 })

		await openFilter(page, 'Archived')
		await expect(page.getByText('Nothing archived yet')).toBeVisible({ timeout: 15_000 })
		// A new chat is never archived: offering one here would send the reader
		// somewhere this filter still cannot show.
		await expect(page.getByRole('link', { name: 'Start a new one →' })).toHaveCount(0)
		await expect(page.getByRole('link', { name: 'View all chats →' })).toBeVisible()
	})
})

test.describe('Chats v2 — grouped list', () => {
	test('labels the group a fresh conversation lands in', async ({ page, account }) => {
		const chats = await seedChats(account.api, account.workspaceId)
		const list = page.getByTestId('chat-list-v2')

		await page.goto(`/${account.workspaceId}/chats`)
		await expect(list.getByText(chats.plain)).toBeVisible({ timeout: 15_000 })
		// Grouped by date: the pinned chat sits in Pinned and a fresh one lands in Today.
		await expect(list.getByRole('heading', { name: 'Pinned' })).toBeVisible()
		await expect(list.getByText('Today', { exact: true })).toBeVisible()
	})
})

test.describe('Chats v2 — layout', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`list, thread and back navigation work at ${vp.label}`, async ({ page, account }) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const chats = await seedChats(account.api, account.workspaceId)
			const list = page.getByTestId('chat-list-v2')

			await page.goto(`/${account.workspaceId}/chats`)
			await expect(list.getByText(chats.plain)).toBeVisible({ timeout: 15_000 })
			await expectNoHorizontalOverflow(page)

			await list.getByText(chats.plain).click({ position: { x: 8, y: 6 } })
			await expect(page.getByRole('heading', { name: chats.plain })).toBeVisible({
				timeout: 15_000,
			})
			await expectNoHorizontalOverflow(page)

			if (vp.width < 1024) {
				// Below lg the list and the thread take turns: the thread replaces the list.
				await expect(list).toBeHidden()
				await page.getByRole('button', { name: 'Back to conversations' }).click()
			} else {
				// Both panes are visible side by side.
				await expect(list).toBeVisible()
				await (await headerMenuItem(page, 'Close conversation')).click()
			}

			await expect(page).toHaveURL(new RegExp(`/${account.workspaceId}/chats/?(\\?.*)?$`))
			await expect(list.getByText(chats.plain)).toBeVisible({ timeout: 15_000 })
			await expectNoHorizontalOverflow(page)
		})
	}

	test('a conversation shows one header, not the list header above it', async ({
		page,
		account,
	}) => {
		const chats = await seedChats(account.api, account.workspaceId)
		for (const vp of SHIP_GATE_VIEWPORTS) {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			await page.goto(`/${account.workspaceId}/chats`)
			const list = page.getByTestId('chat-list-v2')
			await list.getByText(chats.plain).click({ position: { x: 8, y: 6 } })
			await expect(page.getByTestId('thread-header')).toBeVisible({ timeout: 15_000 })
			// The shared bar carried the list's title, count and New chat above the thread's own
			// header while the list was off screen. With a thread open it draws nothing.
			await expect(page.locator('header').first()).toBeHidden()
		}
	})

	test('the message toolbar sits above the message, never over its text', async ({
		page,
		account,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 })
		const chats = await seedChats(account.api, account.workspaceId)
		await page.goto(`/${account.workspaceId}/chats`)
		await page
			.getByTestId('chat-list-v2')
			.getByText(chats.plain)
			.click({ position: { x: 8, y: 6 } })

		const thread = page.getByTestId('thread-messages')
		const text = thread.getByText('A plain conversation', { exact: true }).first()
		await expect(text).toBeVisible({ timeout: 15_000 })
		await text.hover()

		const bar = page.getByRole('toolbar', { name: 'Message actions' })
		await expect(bar).toBeVisible()
		const barBox = await bar.boundingBox()
		const textBox = await text.boundingBox()
		expect(barBox).not.toBeNull()
		expect(textBox).not.toBeNull()
		// The bar ends at the bubble's top edge or above it, so it never covers the words.
		expect((barBox?.y ?? 0) + (barBox?.height ?? 0)).toBeLessThanOrEqual((textBox?.y ?? 0) + 1)
		// And it is not clipped by the top of the transcript, even on the first message.
		expect(barBox?.y ?? -1).toBeGreaterThanOrEqual(0)
	})

	test('the shared nav row stays on one line at 375px', async ({ page, account }) => {
		await page.setViewportSize(VIEWPORTS.mobile)
		await seedChats(account.api, account.workspaceId)

		await page.goto(`/${account.workspaceId}/chats`)
		await expect(page.getByTestId('chat-list-v2')).toBeVisible({ timeout: 15_000 })

		// The title and New share the nav row: wrapping drops New to a second line,
		// which is what this asserts against. The header has no search button.
		await expect(page.getByRole('button', { name: 'Search or run a command' })).toHaveCount(0)
		const title = await page.getByRole('heading', { name: 'Chats', exact: true }).boundingBox()
		const newButton = await page.getByRole('button', { name: 'New chat' }).first().boundingBox()
		expect(title).not.toBeNull()
		expect(newButton).not.toBeNull()
		expect(Math.abs((newButton?.y ?? 0) - (title?.y ?? 0))).toBeLessThan(24)

		// The Display button stays named for assistive tech and inside the viewport.
		const filter = page.getByRole('button', { name: /^Display/ })
		await expect(filter).toBeVisible()
		const box = await filter.boundingBox()
		expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(VIEWPORTS.mobile.width)
	})

	test('focus mode hides the list and restores it', async ({ page, account }) => {
		await page.setViewportSize(VIEWPORTS.tabletLandscape)
		const chats = await seedChats(account.api, account.workspaceId)
		const list = page.getByTestId('chat-list-v2')

		await page.goto(`/${account.workspaceId}/chats`)
		await list.getByText(chats.plain).click({ position: { x: 8, y: 6 } })
		await expect(page.getByRole('heading', { name: chats.plain })).toBeVisible({ timeout: 15_000 })
		await expect(list).toBeVisible()

		await (await headerMenuItem(page, 'Hide conversation list')).click()
		await expect(page).toHaveURL(/[?&]wide=true/)
		await expect(list).toBeHidden()

		await (await headerMenuItem(page, 'Show conversation list')).click()
		await expect(list).toBeVisible()
		await expect(page).not.toHaveURL(/wide=true/)
	})
})

test.describe('Chats v2 — Display panel', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`the Display panel opens at ${vp.label}`, async ({ page, account }) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const chats = await seedChats(account.api, account.workspaceId)
			await page.goto(`/${account.workspaceId}/chats`)
			await expect(page.getByTestId('chat-list-v2').getByText(chats.plain)).toBeVisible({
				timeout: 15_000,
			})
			const button = page.getByRole('button', { name: /^Display/ })
			const box = await button.boundingBox()
			expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(vp.width)
			await button.click()
			const panel = page.getByRole('dialog')
			await expect(panel.getByText('Group by', { exact: true })).toBeVisible()
			await panel.getByRole('button', { name: /^Show filter/ }).click()
			await expect(panel.getByRole('button', { name: 'Archived', exact: true })).toBeVisible()
		})
	}
})

test.describe('Chats v2 — list title and column', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`the Chats title sits at the shared top-left of the page at ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const chats = await seedChats(account.api, account.workspaceId)
			const list = page.getByTestId('chat-list-v2')

			await page.goto(`/${account.workspaceId}/chats`)
			await expect(list.getByText(chats.plain)).toBeVisible({ timeout: 15_000 })

			// Exactly one "Chats" heading: the nav row's below md, the list column's from md (v3).
			const title = page.getByRole('heading', { name: 'Chats', exact: true })
			await expect(title).toHaveCount(1)
			await expect(title).toBeVisible()
			const size = await title.evaluate((el) => window.getComputedStyle(el).fontSize)
			expect(size).toBe(vp.width >= 1024 ? '34px' : vp.width >= 768 ? '28px' : '24px')
			const box = await title.boundingBox()
			const listBox = await list.boundingBox()
			// Below md it shares the shared top edge, 20px from the top of the viewport. From md
			// it heads the list column, under the nav row.
			if (vp.width < 768) expect(Math.abs((box?.y ?? 0) - 20)).toBeLessThanOrEqual(3)

			// Section headers are present, and the list sits below the title row.
			await expect(list.getByText('Today', { exact: true })).toBeVisible()
			expect((listBox?.y ?? 0) >= (box?.y ?? 0) + (box?.height ?? 0) - 1).toBe(true)
			await expectNoHorizontalOverflow(page)

			// Selecting a chat opens the pane. With the thread open the title stays in
			// the column from lg up; below lg the thread replaces the list.
			await list.getByText(chats.plain).click({ position: { x: 8, y: 6 } })
			await expect(page.getByRole('heading', { name: chats.plain })).toBeVisible({
				timeout: 15_000,
			})
			await expectNoHorizontalOverflow(page)
			if (vp.width >= 1024) {
				await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible()
				const column = await list.boundingBox()
				// The column is 280px from lg and 400px from xl (1280), minus its 1px divider.
				expect(Math.round(column?.width ?? 0)).toBe(vp.width >= 1280 ? 399 : 279)
				// The composer stays reachable beside the wider column.
				await expect(page.getByLabel('Message this conversation')).toBeVisible()
			} else {
				await expect(list).toBeHidden()
				await expect(page.getByLabel('Message this conversation')).toBeVisible()
			}
		})
	}

	for (const scheme of ['light', 'dark'] as const) {
		test(`the Chats title and section headers are legible in ${scheme} mode`, async ({
			page,
			account,
		}) => {
			await page.emulateMedia({ colorScheme: scheme })
			const chats = await seedChats(account.api, account.workspaceId)
			await page.goto(`/${account.workspaceId}/chats`)
			await expect(page.getByTestId('chat-list-v2').getByText(chats.plain)).toBeVisible({
				timeout: 15_000,
			})
			const title = page.getByRole('heading', { name: 'Chats', exact: true })
			await expect(title).toBeVisible()
			const colors = await title.evaluate((el) => {
				const style = window.getComputedStyle(el)
				return {
					color: style.color,
					background: window.getComputedStyle(document.body).backgroundColor,
				}
			})
			expect(colors.color).not.toBe(colors.background)
		})
	}
})

test.describe('Chats v2 — participants popover', () => {
	for (const vp of [VIEWPORTS.mobile, VIEWPORTS.tabletLandscape]) {
		test(`every row is reachable without hover at ${vp.label}`, async ({ page, account }) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const agent = await account.api.createAgentActor(`V2 Chat Agent ${Date.now()}`)
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)
			const conversation = await account.api.createConversation(account.workspaceId, {
				title: `V2 Participants ${Date.now()}`,
				participant_actor_ids: [],
				initial_message: 'Who is in here?',
			})

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			await page.getByRole('button', { name: /participants? — manage/ }).click()

			await expect(page.getByText('People · 1')).toBeVisible({ timeout: 10_000 })
			await expect(page.getByPlaceholder('Add a person or an agent')).toBeVisible()
			await expect(page.getByRole('button', { name: 'Leave chat' })).toBeVisible()
			await expect(page.getByRole('button', { name: 'Copy link to this chat' })).toBeVisible()
			// Deliberately absent — see participants-popover.tsx: a mailto link
			// promises access to someone who is not in the workspace.
			await expect(page.getByRole('button', { name: /Invite/ })).toHaveCount(0)
			await expect(
				page.getByText('People see the whole thread. Agents you add start working from it.'),
			).toBeVisible()
			// The owner's sub-line names their relationship to the chat.
			await expect(page.getByText('You · owner of this chat')).toBeVisible()

			await page.getByPlaceholder('Add a person or an agent').fill(agent.name)
			await page.getByRole('option', { name: new RegExp(agent.name) }).click()
			// The added agent moves up into the Agents group.
			await expect(page.getByText(agent.name).first()).toBeVisible({ timeout: 10_000 })
		})
	}
})

test.describe('Chats v2 — new chat form', () => {
	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`the new chat page has a To field with chips, suggestions and the composer at ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			const agent = await account.api.createAgentActor(`Recent Agent ${Date.now()}`)
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)

			await page.goto(`/${account.workspaceId}/chats/new`)
			await expect(page.getByRole('region', { name: 'To' })).toBeVisible({ timeout: 15_000 })
			await expectNoHorizontalOverflow(page)

			// The message box takes focus on open, and nothing is suggested until To is focused.
			const first = page.getByLabel('First message')
			await expect(first).toHaveText('')
			await expect(first).toBeFocused()
			await expect(page.getByRole('listbox')).toHaveCount(0)

			// Focusing To shows Suggested; picking an agent turns it into a chip.
			const to = page.getByRole('combobox', { name: 'Add a person or agent' })
			await to.click()
			await expect(page.getByRole('listbox')).toBeVisible()
			await to.fill(agent.name)
			await page.getByRole('option', { name: new RegExp(agent.name) }).click()
			const chip = page.getByRole('button', { name: `Remove ${agent.name}` })
			await expect(chip).toBeVisible()
			await expectNoHorizontalOverflow(page)

			// Removing the chip takes the recipient back out; the route stays put, nothing is sent.
			await chip.click()
			await expect(chip).toHaveCount(0)
			await expect(page).toHaveURL(/\/chats\/new/)
		})
	}
})

test.describe('Chats v2 — light and dark', () => {
	for (const scheme of ['light', 'dark'] as const) {
		test(`the list, the unread dot and the own-message plate stay visible in ${scheme} mode`, async ({
			page,
			account,
		}) => {
			await page.emulateMedia({ colorScheme: scheme })
			const chats = await seedChats(account.api, account.workspaceId)
			const list = page.getByTestId('chat-list-v2')

			await page.goto(`/${account.workspaceId}/chats`)
			await expect(list.getByText(chats.plain)).toBeVisible({ timeout: 15_000 })

			await list.getByText(chats.plain).click({ position: { x: 8, y: 6 } })
			await expect(page.getByRole('heading', { name: chats.plain })).toBeVisible({
				timeout: 15_000,
			})

			const messageText = `Ink plate in ${scheme} ${Date.now()}`
			const composer = page.getByLabel('Message this conversation')
			await composer.fill(messageText)
			await composer.press('Enter')

			const bubble = page.getByTestId('thread-messages').getByText(messageText)
			await expect(bubble).toBeVisible({ timeout: 15_000 })
			// `bg-primary`/`text-primary-foreground` — the pair that inverts
			// correctly in both schemes, unlike `bg-accent` (known-pitfalls).
			const readPlate = () =>
				bubble.evaluate((el: HTMLElement) => {
					const parent = el.parentElement as HTMLElement
					const style = window.getComputedStyle(parent)
					return { background: style.backgroundColor, color: style.color }
				})
			// The optimistic bubble is swapped for the saved one; a read taken mid-swap sees a
			// detached element with no computed style. Poll the whole assertion, so one stale read
			// cannot fail it and a real missing plate still does.
			await expect
				.poll(async () => {
					const plate = await readPlate().catch(() => ({ background: '', color: '' }))
					return (
						plate.background !== '' &&
						plate.background !== 'rgba(0, 0, 0, 0)' &&
						plate.background !== plate.color
					)
				})
				.toBe(true)
		})
	}
})

test.describe('Chats v2 — citation pill', () => {
	for (const scheme of ['light', 'dark'] as const) {
		test(`the citation pill's type dot, title and status word stay legible in ${scheme} mode`, async ({
			page,
			account,
		}) => {
			// The pill draws status as a bare coloured word on `bg-card`, with no
			// pill of its own to sit against. A status the workspace configured
			// itself falls back to the default colour, and that fallback used to be
			// light text sized for a dark pill — invisible on white. This is the
			// known-pitfalls "token used without its foreground pair" shape, and it
			// only ever shows up in one scheme, so both are asserted.
			await page.emulateMedia({ colorScheme: scheme })
			const stamp = Date.now()

			// A status outside the workspace's configured list is a 400 at
			// `POST /objects`, so the uncoloured status has to be configured
			// before it can be cited — that is what a workspace that renamed
			// its own statuses looks like.
			await account.api.updateWorkspace(account.workspaceId, {
				settings: {
					statuses: { bet: ['active'], task: ['awaiting_legal'] },
				},
			})

			const known = await account.api.createObject(account.workspaceId, {
				type: 'bet',
				title: `Retry window ${stamp}`,
				status: 'active',
			})
			const custom = await account.api.createObject(account.workspaceId, {
				type: 'task',
				title: `Legal review ${stamp}`,
				// Deliberately outside `statusColors` — statuses are workspace-
				// configurable, so the fallback is a real user-facing path.
				status: 'awaiting_legal',
			})

			// The citation pill is an *incoming* message affordance: the viewer's
			// own messages lift their context out as `You attached` chips instead,
			// so the cited message has to come from another actor.
			const agent = await account.api.createAgentActor(`Citing Agent ${stamp}`)
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)
			const conversation = await account.api.createConversation(account.workspaceId, {
				title: `V2 Citations ${stamp}`,
				participant_actor_ids: [agent.id],
				initial_message: 'Opening the thread',
			})
			const agentApi = new TestAPI(agent.api_key)
			await agentApi.postConversationMessage(conversation.id, account.workspaceId, {
				content: 'Both of these are blocked on the same thing.',
				metadata: {
					context_objects: [
						{ id: known.id, title: known.title, type: known.type },
						{ id: custom.id, title: custom.title, type: custom.type },
					],
				},
			})

			await page.goto(`/${account.workspaceId}/chats/${conversation.id}`)
			const transcript = page.getByTestId('thread-messages')
			await expect(transcript.getByText('Referenced')).toBeVisible({ timeout: 15_000 })

			for (const object of [known, custom]) {
				const pill = transcript.getByRole('link', { name: new RegExp(object.title) })
				await expect(pill).toBeVisible()

				// Every painted part of the pill must clear 3:1 against the pill's own
				// background — the status word included, which is the part that has no
				// background of its own to guarantee it.
				const contrast = await pill.evaluate((el: HTMLElement) => {
					const luminance = (colour: string) => {
						const [r, g, b] = (colour.match(/[\d.]+/g) ?? ['0', '0', '0']).map(Number)
						const channel = (v: number) => {
							const s = v / 255
							return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
						}
						return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
					}
					const ratio = (a: string, b: string) => {
						const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m)
						return (x + 0.05) / (y + 0.05)
					}
					const background = window.getComputedStyle(el).backgroundColor
					// The status word is the last element child; the title is the span
					// carrying the object's name.
					const parts = Array.from(el.children) as HTMLElement[]
					return parts.map((part) => ({
						// The type dot carries no text — `bg-current` paints it from
						// `color`, so the same read covers it.
						text: part.textContent?.trim() || 'the type dot',
						ratio: ratio(window.getComputedStyle(part).color, background),
					}))
				})

				expect(contrast.length).toBeGreaterThan(0)
				for (const part of contrast) {
					expect(
						part.ratio,
						`"${part.text}" in ${scheme} mode against the pill background`,
					).toBeGreaterThan(3)
				}
			}

			await expectNoHorizontalOverflow(page)
		})
	}
})
