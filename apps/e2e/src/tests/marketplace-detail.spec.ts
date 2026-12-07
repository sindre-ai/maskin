import { expect, test } from '../fixtures/auth.fixture'

// Covers the marketplace item subpages: clicking an item card opens a
// read-only detail page for a single item within a bundle. The dev bootstrap
// seeds bundle loops (actor + trigger + skill items), so the marketplace grid
// has individual item cards without extra setup. The flow page itself
// (/marketplace/<id>) redirects to the install page, so it is not covered here.

test.describe('Marketplace detail pages', () => {
	test('opens an item detail page from the Agents section and shows its flow link', async ({
		page,
		account,
	}) => {
		await page.setViewportSize({ width: 1024, height: 768 })
		await page.goto(`/${account.workspaceId}/marketplace`)

		const agentsSection = page.getByRole('region', { name: 'Agents' })
		await expect(agentsSection).toBeVisible({ timeout: 20000 })

		const firstItemCard = agentsSection.locator('article').first()
		const itemName = (await firstItemCard.locator('h3').first().textContent())?.trim()
		expect(itemName).toBeTruthy()

		await firstItemCard.getByRole('link').click()

		await expect(page).toHaveURL(/\/marketplace\/[^/]+\/[^/]+$/)
		await expect(page.getByRole('heading', { name: itemName ?? '', level: 1 })).toBeVisible({
			timeout: 20000,
		})
		// Scoped to `main` — the global chat panel's "Pick an agent" selector
		// also displays the bare text "Agent" as its current value, and an
		// unscoped getByText matches both.
		await expect(page.getByRole('main').getByText(/^AGENT$/i)).toBeVisible()

		await expect(page.getByRole('link', { name: /^Part of / })).toBeVisible()
	})

	test('clicking non-interactive card content still opens the detail page, but Install installs in place', async ({
		page,
		account,
	}) => {
		await page.setViewportSize({ width: 1024, height: 768 })
		await page.goto(`/${account.workspaceId}/marketplace`)

		const agentsSection = page.getByRole('region', { name: 'Agents' })
		await expect(agentsSection).toBeVisible({ timeout: 20000 })

		const card = agentsSection
			.locator('article')
			.filter({ has: page.getByRole('button', { name: /^add$/i }) })
			.first()
		await expect(card).toBeVisible()
		const itemName = (await card.locator('h3').first().textContent())?.trim()
		expect(itemName).toBeTruthy()

		// The type-chip text has no click handler of its own — clicking it must
		// still fall through to the card's link, proving the whole card (not
		// just the title) is clickable. Real mouse coordinates are used (rather
		// than locator.click()) since the chip itself is pointer-events:none and
		// would fail Playwright's "receives events" actionability check even
		// though a real click there lands on the card's link underneath. Raw
		// `page.mouse.click` operates in viewport coordinates and — unlike
		// locator.click() — never auto-scrolls, so the first "not yet installed"
		// card must be scrolled into view first: with enough marketplace items
		// already installed in this workspace, it can sit below the fold.
		// The description is inert text under the row's full-bleed overlay link,
		// so clicking it must open the detail page.
		const chip = card.locator('p').first()
		await chip.scrollIntoViewIfNeeded()
		const chipBox = await chip.boundingBox()
		if (!chipBox) throw new Error('missing chip bounding box')
		await page.mouse.click(chipBox.x + chipBox.width / 2, chipBox.y + chipBox.height / 2)

		await expect(page).toHaveURL(/\/marketplace\/[^/]+\/[^/]+$/)
		await expect(page.getByRole('heading', { name: itemName ?? '', level: 1 })).toBeVisible({
			timeout: 20000,
		})

		await page.goBack()
		await expect(agentsSection).toBeVisible({ timeout: 20000 })

		// Re-scope by the item's name rather than reusing `card`: that locator
		// filters on "has an Install button", and once the click below flips the
		// button to "Installed" the same filter stops matching this card — a
		// live re-evaluation would silently jump to the next not-yet-installed
		// card instead of observing this one's new state.
		const stableCard = agentsSection
			.locator('article')
			.filter({ has: page.getByRole('heading', { name: itemName ?? '', level: 3 }) })

		// The Install button is the one part of the card that must NOT
		// navigate — it installs the item in place instead of opening it.
		await stableCard.getByRole('button', { name: /^add$/i }).click()
		await expect(stableCard.getByText('Added')).toBeVisible()
		await expect(page).toHaveURL(new RegExp(`/${account.workspaceId}/marketplace$`))
	})
})
