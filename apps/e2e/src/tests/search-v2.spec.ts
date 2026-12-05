import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

// The search page (bet "Search that narrows as you type"). One flow per ship-gate
// viewport: type a word, Tab turns it into a pill, the status row narrows it, the URL
// carries the state and a reload restores it, a result opens, and the analytics events
// show up.

const TOKEN = 'quokkadrift'

type AnalyticsEvent = Record<string, unknown>

/**
 * Collects the analytics events the app logs while no PostHog key is set. The
 * payload is read from the console message's second argument: msg.text() cuts a
 * logged object to a five-property preview, which drops the later fields.
 */
function collectAnalytics(page: Page): () => AnalyticsEvent[] {
	const events: AnalyticsEvent[] = []
	page.on('console', async (msg) => {
		if (!msg.text().startsWith('[analytics]')) return
		try {
			const payload = await msg.args()[1]?.jsonValue()
			if (payload && typeof payload === 'object') events.push(payload as AnalyticsEvent)
		} catch {
			// The page moved on before the payload could be read.
		}
	})
	return () => events
}

const eventNamed = (events: AnalyticsEvent[], name: string) => events.filter((e) => e.name === name)

for (const vp of SHIP_GATE_VIEWPORTS) {
	test.describe(`Search v2 at ${vp.label}`, () => {
		test.use({ viewport: { width: vp.width, height: vp.height } })

		test('a typed type word becomes a pill, the URL carries it, and a reload restores it', async ({
			page,
			account,
		}) => {
			const events = collectAnalytics(page)

			const agent = await account.api.createAgentActor(`${TOKEN} Agent`)
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)
			await account.api.createObject(account.workspaceId, {
				type: 'insight',
				title: `${TOKEN} Insight`,
				content: `${TOKEN} field notes`,
				status: 'new',
			})

			await page.goto(`/${account.workspaceId}/search`)
			const field = page.getByRole('combobox', { name: 'Search' })
			await expect(field).toBeVisible({ timeout: 15_000 })

			// A type word only offers a suggestion; Tab makes it a pill.
			await field.fill(`${TOKEN} agent`)
			await expect(page.getByRole('button', { name: /^Filter by Agents/ })).toBeVisible()
			await field.press('Tab')
			const pill = page.getByRole('button', { name: 'Remove filter: Agents, typed as agent' })
			await expect(pill).toBeVisible()

			// The URL carries the words and the pill.
			await expect(page).toHaveURL(new RegExp(`q=${TOKEN}`))
			await expect(page).toHaveURL(/types=agent/)

			// Counts sit in the Type rows and come from the endpoint: one agent, one result.
			// Below 1024px the rows live in the Filters sheet; from 1024px they sit in the rail.
			// The results come first, so check them before the sheet (a modal) hides the page.
			await expect(page.getByText(/^1 result for/)).toBeVisible({ timeout: 20_000 })
			await expect(page.getByRole('option', { name: new RegExp(`${TOKEN} Agent`) })).toBeVisible()
			const narrow = vp.width < 1024
			if (narrow) await page.getByRole('button', { name: /^Filters/ }).click()
			const filters = narrow ? page.getByRole('dialog', { name: 'Filters' }) : page
			const typeRows = filters.getByRole('region', { name: 'Type' })
			const agentsRow = typeRows.getByRole('button', { name: 'Agents 1' })
			await expect(agentsRow).toBeVisible()
			await expect(agentsRow).toContainText('Selected')

			// Rows are 44px high, reachable by keyboard.
			const rowBox = await agentsRow.boundingBox()
			expect(rowBox?.height).toBeGreaterThanOrEqual(44)
			await agentsRow.focus()
			await expect(agentsRow).toBeFocused()

			// The Status rows narrow by group. An idle agent is In progress.
			await filters
				.getByRole('region', { name: 'Status' })
				.getByRole('button', { name: /^In progress/ })
				.click()
			await expect(page).toHaveURL(/statuses=in_progress/)
			if (narrow) await page.keyboard.press('Escape')

			// A reload restores the same view.
			await page.reload()
			await expect(
				page.getByRole('button', { name: 'Remove filter: Agents, typed as agent' }),
			).toHaveCount(0)
			await expect(page.getByRole('button', { name: 'Remove filter: Agents' })).toBeVisible({
				timeout: 15_000,
			})
			await expect(page.getByRole('button', { name: 'Remove filter: In progress' })).toBeVisible()
			await expect(page.getByRole('combobox', { name: 'Search' })).toHaveValue(TOKEN)
			await expect(page.getByRole('option', { name: new RegExp(`${TOKEN} Agent`) })).toBeVisible()

			// Open the result.
			await page.getByRole('option', { name: new RegExp(`${TOKEN} Agent`) }).click()
			await expect(page).toHaveURL(new RegExp(`/agents/${agent.id}`))

			// The events arrived, with the v2 fields and no query text.
			await expect
				.poll(() => eventNamed(events(), 'search_performed').some((e) => e.ui_version === 'v2'))
				.toBe(true)
			await expect
				.poll(() => eventNamed(events(), 'search_filter_changed').length)
				.toBeGreaterThan(0)
			await expect
				.poll(() => eventNamed(events(), 'search_result_opened').some((e) => e.ui_version === 'v2'))
				.toBe(true)
			expect(JSON.stringify(events()).includes(TOKEN)).toBe(false)
		})

		test('Backspace at the start turns the pill back into its word', async ({ page, account }) => {
			await page.goto(`/${account.workspaceId}/search`)
			const field = page.getByRole('combobox', { name: 'Search' })
			await expect(field).toBeVisible({ timeout: 15_000 })

			await field.fill(`${TOKEN} agent`)
			await field.press('Tab')
			await expect(
				page.getByRole('button', { name: 'Remove filter: Agents, typed as agent' }),
			).toBeVisible()

			await field.evaluate((el: HTMLInputElement) => el.setSelectionRange(0, 0))
			await field.press('Backspace')
			await expect(page.getByRole('button', { name: /Remove filter/ })).toHaveCount(0)
			await expect(field).toHaveValue(`${TOKEN} agent`)
		})

		test('a zero-result query with a status word names it and offers the chip', async ({
			page,
			account,
		}) => {
			await page.goto(`/${account.workspaceId}/search?q=nomatchzzz%20active`)
			await expect(page.getByText('“active” is a status.', { exact: false })).toBeVisible({
				timeout: 20_000,
			})
			await expect(page.getByRole('button', { name: 'Filter by In progress' }).last()).toBeVisible()
			// The page has no horizontal scroll at any viewport.
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
			)
			expect(overflow).toBeLessThanOrEqual(0)
		})
	})
}

/**
 * Opens the workspace on a page that is not Search and presses ⌘K. The key is waited
 * for: the launcher's listener exists only once the shell has mounted, which the
 * header's New chat button shows (the header has no search button).
 */
async function openLauncher(page: Page, workspaceId: string) {
	await page.goto(`/${workspaceId}/objects`)
	await expect(page.getByRole('button', { name: /^New/ }).first()).toBeVisible({
		timeout: 20_000,
	})
	await page.keyboard.press('ControlOrMeta+k')
	return page.getByRole('dialog', { name: 'Command palette' })
}

// The same field in the ⌘K launcher: the pills behave as on the page, and Enter on the
// Search row (or ⌘↵) hands the words and the pills to /search.
for (const vp of SHIP_GATE_VIEWPORTS) {
	test.describe(`Search v2 launcher at ${vp.label}`, () => {
		test.use({ viewport: { width: vp.width, height: vp.height } })

		for (const scheme of ['light', 'dark'] as const) {
			test(`the Settings group offers dark mode and the theme rows, and switching sticks, from ${scheme} mode`, async ({
				page,
				account,
			}) => {
				await page.emulateMedia({ colorScheme: scheme })
				await page.addInitScript((value) => localStorage.setItem('maskin-theme', value), scheme)
				const panel = await openLauncher(page, account.workspaceId)
				const field = panel.getByRole('combobox', { name: 'Search or run a command' })

				// Empty field: Settings holds the one dark-mode row, after Commands and before Go to.
				const settings = panel.getByRole('group', { name: 'Settings' })
				await expect(settings).toBeVisible({ timeout: 20_000 })
				await expect(settings.getByRole('option')).toHaveCount(1)
				const toggle = settings.getByRole('option', {
					name: scheme === 'dark' ? /Turn off dark mode/ : /Turn on dark mode/,
				})
				await expect(toggle).toBeVisible()
				await expect(toggle).toContainText('SETTING')
				const labels = await panel
					.getByRole('group')
					.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))
				expect(labels.indexOf('Commands')).toBeLessThan(labels.indexOf('Settings'))
				expect(labels.indexOf('Settings')).toBeLessThan(labels.indexOf('Go to'))

				// Typing finds the theme rows; there is no quiet hours row.
				await field.fill('theme')
				await expect(settings.getByRole('option', { name: /Theme\s*:\s*System/ })).toBeVisible()
				await expect(panel.getByRole('option', { name: /quiet hours/i })).toHaveCount(0)

				// Running the toggle closes the launcher and flips the page.
				await field.fill('')
				await toggle.click()
				await expect(panel).toHaveCount(0)
				const html = page.locator('html')
				if (scheme === 'dark') await expect(html).not.toHaveClass(/dark/)
				else await expect(html).toHaveClass(/dark/)
			})
		}

		test('a typed type word becomes a pill in the launcher and lands on the page as the same pill', async ({
			page,
			account,
		}) => {
			const events = collectAnalytics(page)
			const agent = await account.api.createAgentActor(`${TOKEN} Agent`)
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)

			const panel = await openLauncher(page, account.workspaceId)
			await expect(panel).toBeVisible({ timeout: 15_000 })
			const field = panel.getByRole('combobox', { name: 'Search or run a command' })
			await expect(field).toBeFocused()

			// A type word only offers a suggestion; Tab makes it a pill. The launcher's own
			// Tab trap does not swallow it, and focus stays in the field.
			await field.fill(`${TOKEN} agent`)
			await expect(panel.getByRole('button', { name: /^Filter by Agents/ })).toBeVisible()
			await field.press('Tab')
			await expect(
				panel.getByRole('button', { name: 'Remove filter: Agents, typed as agent' }),
			).toBeVisible()
			await expect(field).toBeFocused()

			// A pill hides Commands and Go to; the endpoint's rows are under Jump to.
			await expect(panel.getByRole('group', { name: 'Commands' })).toHaveCount(0)
			await expect(panel.getByRole('group', { name: 'Go to' })).toHaveCount(0)
			// The Search row shows its match count once the answer for these words and this pill
			// is in. Until then the rows on screen are the previous answer, and Enter ignores them.
			await expect(
				panel.getByRole('option', { name: /Search everything for .*1 match/ }),
			).toBeVisible({
				timeout: 20_000,
			})
			await expect(panel.getByRole('option', { name: new RegExp(`${TOKEN} Agent`) })).toBeVisible()
			await expect(
				panel.getByRole('option', { name: new RegExp(`${TOKEN}.*\\bChat\\b`) }),
			).toHaveCount(0)

			// ⌘↵ hands over: the page opens with the same words and pill.
			await field.press('ControlOrMeta+Enter')
			await expect(page).toHaveURL(new RegExp(`/${account.workspaceId}/search\\?`))
			await expect(page).toHaveURL(new RegExp(`q=${TOKEN}`))
			await expect(page).toHaveURL(/types=agent/)
			await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0)
			await expect(page.getByRole('button', { name: 'Remove filter: Agents' })).toBeVisible({
				timeout: 15_000,
			})
			await expect(page.getByRole('combobox', { name: 'Search' })).toHaveValue(TOKEN)
			await expect(page.getByRole('option', { name: new RegExp(`${TOKEN} Agent`) })).toBeVisible({
				timeout: 20_000,
			})

			// The launcher's events carry its own surface, the v2 marker and no query text.
			await expect
				.poll(() =>
					eventNamed(events(), 'search_performed').some(
						(e) => e.surface === 'command_palette' && e.ui_version === 'v2',
					),
				)
				.toBe(true)
			expect(JSON.stringify(events()).includes(TOKEN)).toBe(false)
		})

		test('Esc clears the words, then the pills, then closes, and Enter opens the top row', async ({
			page,
			account,
		}) => {
			const agent = await account.api.createAgentActor(`${TOKEN} Agent`)
			await account.api.addWorkspaceMember(account.workspaceId, agent.id)

			const panel = await openLauncher(page, account.workspaceId)
			const field = panel.getByRole('combobox', { name: 'Search or run a command' })
			await expect(field).toBeFocused({ timeout: 15_000 })

			await field.fill(`${TOKEN} agent`)
			await field.press('Tab')
			await expect(panel.getByRole('button', { name: /Remove filter: Agents/ })).toBeVisible()
			await field.pressSequentially(' more')

			await field.press('Escape')
			await expect(field).toHaveValue('')
			await expect(panel.getByRole('button', { name: /Remove filter: Agents/ })).toBeVisible()
			await field.press('Escape')
			await expect(panel.getByRole('button', { name: /Remove filter/ })).toHaveCount(0)
			await expect(panel).toBeVisible()
			await field.press('Escape')
			await expect(panel).toHaveCount(0)

			// Enter opens the highlighted result, once the answer for the typed words is in.
			await page.keyboard.press('ControlOrMeta+k')
			await field.fill(`${TOKEN} agent`)
			await field.press('Tab')
			await expect(
				panel.getByRole('option', { name: /Search everything for .*1 match/ }),
			).toBeVisible({
				timeout: 20_000,
			})
			await expect(panel.getByRole('option', { name: new RegExp(`${TOKEN} Agent`) })).toBeVisible()
			await field.press('Enter')
			await expect(page).toHaveURL(new RegExp(`/agents/${agent.id}`))
		})

		test('an empty launcher leads with Needs you; the header has no search button; ⌘F is left to the browser on pages without a search field', async ({
			page,
			account,
		}) => {
			const task = await account.api.createObject(account.workspaceId, {
				type: 'task',
				title: `${TOKEN} review me`,
				content: 'waiting on a person',
				status: 'todo',
			})
			// The API rejects tasks created past their entry status, so move it after creation.
			await account.api.updateObject(task.id, account.workspaceId, { status: 'in_review' })

			await page.goto(`/${account.workspaceId}/objects`)

			// The header has no search button at any width: the launcher is the keyboard.
			await expect(page.getByRole('button', { name: /^New/ }).first()).toBeVisible({
				timeout: 15_000,
			})
			await expect(page.getByRole('button', { name: 'Search or run a command' })).toHaveCount(0)
			await expect(page.getByRole('textbox', { name: 'Search the workspace' })).toHaveCount(0)

			// ⌘F is not taken on a page without a search field of its own (For you), so the
			// browser's find works there.
			const prevented = () =>
				page.evaluate(() => {
					const event = new KeyboardEvent('keydown', {
						key: 'f',
						ctrlKey: true,
						metaKey: true,
						cancelable: true,
					})
					document.dispatchEvent(event)
					return event.defaultPrevented
				})
			await page.goto(`/${account.workspaceId}`)
			await expect(page.getByRole('button', { name: /^New/ }).first()).toBeVisible({
				timeout: 15_000,
			})
			expect(await prevented()).toBe(false)

			await page.keyboard.press('ControlOrMeta+k')
			const panel = page.getByRole('dialog', { name: 'Command palette' })
			await expect(panel.getByRole('group', { name: 'Needs you' })).toBeVisible({ timeout: 20_000 })
			await expect(
				panel.getByRole('group', { name: 'Needs you' }).getByRole('option', {
					name: new RegExp(`${TOKEN} review me`),
				}),
			).toBeVisible()
			const labels = await panel
				.getByRole('group')
				.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))
			expect(labels.indexOf('Needs you')).toBe(0)
			expect(labels).toEqual(expect.arrayContaining(['Commands', 'Go to', 'Search']))
			expect(labels).not.toContain('Jump to')
			await page.keyboard.press('Escape')
			await expect(panel).toHaveCount(0)

			// On Search the key focuses the page's field.
			await page.goto(`/${account.workspaceId}/search`)
			await expect(page.getByRole('combobox', { name: 'Search' })).toBeVisible({ timeout: 15_000 })
			await page.getByRole('combobox', { name: 'Search' }).evaluate((el) => el.blur())
			await expect(page.getByRole('combobox', { name: 'Search' })).not.toBeFocused()
			expect(await prevented()).toBe(true)
			await expect(page.getByRole('combobox', { name: 'Search' })).toBeFocused()
			await expect(page.getByRole('button', { name: 'Search or run a command' })).toHaveCount(0)
		})

		test('the launcher finds commands by initials and Settings pages, and its Ask row fills a new chat without sending', async ({
			page,
			account,
		}) => {
			const chief = await account.api.createAgentActor('Chief of Staff')
			await account.api.addWorkspaceMember(account.workspaceId, chief.id)

			const panel = await openLauncher(page, account.workspaceId)
			await expect(panel).toBeVisible({ timeout: 15_000 })
			const field = panel.getByRole('combobox', { name: 'Search or run a command' })
			await expect(field).toBeFocused()

			// Two letters find a command by the first letters of its words.
			await field.fill('nc')
			await expect(panel.getByRole('option', { name: /New chat/ })).toBeVisible()

			// A settings page name adds a Settings row to Go to.
			await field.fill('keychain')
			await expect(
				panel
					.getByRole('group', { name: 'Go to' })
					.getByRole('option', { name: /Settings › Keychain/ }),
			).toBeVisible()

			// No match: the module's wording, then an Ask row that only fills the message box.
			const nothing = `${TOKEN} zzqxnothing`
			await field.fill(nothing)
			await expect(panel.getByText(`Nothing matches “${nothing}”.`)).toBeVisible({
				timeout: 20_000,
			})
			await panel.getByRole('option', { name: /Ask Chief of Staff/ }).click()
			await expect(page).toHaveURL(/\/chats\/new/)
			await expect(page.getByLabel('First message')).toHaveValue(nothing)
			// Nothing was sent: the page is still the new-chat page, not a conversation.
			await expect(page).toHaveURL(/\/chats\/new/)
		})
	})
}
