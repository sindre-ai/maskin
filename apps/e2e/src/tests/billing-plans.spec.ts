import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

const BASE = 'http://localhost:5173'

// The app's theme defaults to 'light' (not 'system'), so page.emulateMedia
// alone has no effect — the FOUC script in index.html reads localStorage
// 'maskin-theme' before first paint. Set it explicitly via addInitScript so
// dark mode actually renders. See apps/e2e/src/tests/visual.spec.ts.
async function setTheme(page: Page, theme: 'light' | 'dark') {
	await page.addInitScript((t) => localStorage.setItem('maskin-theme', t), theme)
}

async function mockUsage(
	page: Page,
	usage: {
		plan: 'trial' | 'starter' | 'standard' | 'pro' | 'team' | 'ultra' | 'enterprise'
		status: 'active' | 'past_due' | 'canceled' | 'incomplete'
		usd_cents_used: number
		hard_cap_usd_cents: number | null
		period_resets_in_ms: number | null
		credit_balance_cents?: number
		credit_topup_available?: boolean
		stripe_customer_id?: string | null
	},
) {
	await page.route('**/api/billing/usage*', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				period_start: null,
				stripe_customer_id: null,
				stripe_subscription_id: null,
				credit_balance_cents: 0,
				credit_topup_available: true,
				...usage,
			}),
		})
	})
}

test.describe('Billing plans — Settings UI', () => {
	test('the expired-trial banner waits until the credit balance is spent', async ({
		page,
		account,
	}) => {
		const endedTrial = {
			plan: 'trial' as const,
			status: 'active' as const,
			usd_cents_used: 100,
			hard_cap_usd_cents: 714,
			period_resets_in_ms: 0,
		}

		// An ended trial that still holds paid credits is not expired: the balance keeps it running.
		await mockUsage(page, { ...endedTrial, credit_balance_cents: 500 })
		await page.goto(`/${account.workspaceId}/settings/billing`)
		await expect(page.getByTestId('usage-banner').getByText('Free')).toBeVisible()
		await expect(page.getByText(/trial has expired/i)).toHaveCount(0)

		// Spent: the banner appears.
		await page.unroute('**/api/billing/usage*')
		await mockUsage(page, { ...endedTrial, credit_balance_cents: 0 })
		await page.reload()
		await expect(page.getByText(/trial has expired/i).first()).toBeVisible()
	})

	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`renders usage banner and upgrade CTAs for a fresh trial account — ${vp.label}`, async ({
			page,
			account,
		}) => {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			await page.goto(`/${account.workspaceId}/settings/billing`)

			// Scoped to the banner — the plan comparison grid renders its own
			// "FREE" card label, which an unscoped getByText also matches.
			await expect(page.getByTestId('usage-banner').getByText('Free')).toBeVisible()
			await expect(page.getByRole('button', { name: 'Upgrade to Starter' })).toBeVisible()
			await expect(page.getByRole('button', { name: 'Upgrade to Pro' })).toBeVisible()
			await expect(page.getByRole('button', { name: 'Upgrade to Ultra' })).toBeVisible()
			// Team is legacy and is no longer sold.
			await expect(page.getByRole('button', { name: 'Upgrade to Team' })).toHaveCount(0)
		})
	}

	test('Hide plans / Compare plans toggles the plan comparison grid', async ({ page, account }) => {
		await page.goto(`/${account.workspaceId}/settings/billing`)

		// Trial (non paid+active) starts with the comparison grid expanded.
		await expect(page.getByRole('button', { name: 'Upgrade to Pro' })).toBeVisible()
		await page.getByRole('button', { name: 'Hide plans' }).click()
		await expect(page.getByRole('button', { name: 'Upgrade to Pro' })).not.toBeVisible()

		await page.getByRole('button', { name: 'Compare plans' }).click()
		await expect(page.getByRole('button', { name: 'Upgrade to Pro' })).toBeVisible()
	})

	test('upgrade click redirects to the mocked Stripe checkout url', async ({ page, account }) => {
		const mockCheckoutUrl = `${BASE}/${account.workspaceId}/settings/billing?billing=mock-checkout`
		await page.route('**/api/billing/checkout', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ url: mockCheckoutUrl, session_id: 'cs_test_mock' }),
			})
		})

		await page.goto(`/${account.workspaceId}/settings/billing`)
		await page.getByRole('button', { name: 'Upgrade to Pro' }).click()

		await page.waitForURL((url) => url.toString().includes('billing=mock-checkout'))
	})

	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`Manage in Stripe asks the server for a portal session and follows it — ${vp.label}`, async ({
			page,
			account,
		}) => {
			await mockUsage(page, {
				plan: 'pro',
				status: 'active',
				usd_cents_used: 200,
				hard_cap_usd_cents: 5_886,
				period_resets_in_ms: 20 * 24 * 60 * 60 * 1000,
				stripe_customer_id: 'cus_mock',
			})

			const mockPortalUrl = `${BASE}/${account.workspaceId}/settings/billing?portal=mock`
			let askedForPortal = false
			await page.route('**/api/billing/portal', async (route) => {
				askedForPortal = true
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ url: mockPortalUrl }),
				})
			})

			await page.setViewportSize({ width: vp.width, height: vp.height })
			await page.goto(`/${account.workspaceId}/settings/billing`)

			await page
				.getByTestId('usage-banner')
				.getByRole('button', { name: /Manage in Stripe/ })
				.click()

			await page.waitForURL((url) => url.toString().includes('portal=mock'))
			expect(askedForPortal).toBe(true)
		})
	}

	test('usage banner switches to warning tokens in a near-cap/past_due state, in both light and dark mode', async ({
		page,
		account,
	}) => {
		await mockUsage(page, {
			plan: 'pro',
			status: 'past_due',
			usd_cents_used: 300,
			hard_cap_usd_cents: 5_886,
			period_resets_in_ms: 5 * 24 * 60 * 60 * 1000,
		})

		const borderColors: Record<'light' | 'dark', string> = { light: '', dark: '' }

		for (const theme of ['light', 'dark'] as const) {
			await setTheme(page, theme)
			await page.goto(`/${account.workspaceId}/settings/billing`)

			await expect(page.getByText('Past due')).toBeVisible()

			const banner = page.getByTestId('usage-banner')
			await expect(banner).toBeVisible()
			borderColors[theme] = await banner.evaluate((el) => getComputedStyle(el).borderColor)
			// Warning-state banner is never fully transparent / neutral.
			expect(borderColors[theme]).not.toBe('')
			expect(borderColors[theme]).not.toMatch(/rgba\(0, 0, 0, 0\)/)
		}

		// --warning differs between light (#d97706) and dark (#f59e0b) — the
		// rendered border color must follow, proving the token (not a hardcoded
		// value) drives the warning state in both modes.
		expect(borderColors.light).not.toBe(borderColors.dark)
	})

	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`hides Buy usage credits when top-up is unavailable — ${vp.label}`, async ({
			page,
			account,
		}) => {
			await mockUsage(page, {
				plan: 'pro',
				status: 'active',
				usd_cents_used: 200,
				hard_cap_usd_cents: 5_886,
				period_resets_in_ms: 20 * 24 * 60 * 60 * 1000,
				credit_balance_cents: 0,
				credit_topup_available: false,
			})

			await page.setViewportSize({ width: vp.width, height: vp.height })
			await page.goto(`/${account.workspaceId}/settings/billing`)

			await expect(page.getByText('Pro — 995 kr/user/mo')).toBeVisible()
			await expect(page.getByRole('button', { name: 'Buy usage credits' })).toHaveCount(0)
		})
	}

	for (const vp of SHIP_GATE_VIEWPORTS) {
		test(`buy usage credits dialog opens, submits, and redirects to the mocked Stripe checkout url — ${vp.label}`, async ({
			page,
			account,
		}) => {
			await mockUsage(page, {
				plan: 'pro',
				status: 'active',
				usd_cents_used: 200,
				hard_cap_usd_cents: 5_886,
				period_resets_in_ms: 20 * 24 * 60 * 60 * 1000,
				credit_balance_cents: 0,
			})

			const mockCheckoutUrl = `${BASE}/${account.workspaceId}/settings/billing?billing=mock-credit-checkout`
			await page.route('**/api/billing/credits/checkout', async (route) => {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ url: mockCheckoutUrl, session_id: 'cs_credit_mock' }),
				})
			})

			await page.setViewportSize({ width: vp.width, height: vp.height })
			await page.goto(`/${account.workspaceId}/settings/billing`)

			await expect(page.getByText('Pro — 995 kr/user/mo')).toBeVisible()
			// Reachable/tappable at every ship-gate viewport, including 375px —
			// ResponsiveDialog becomes a bottom sheet below 768px for exactly this.
			await page.getByRole('button', { name: 'Buy usage credits' }).click()
			await expect(page.getByRole('dialog')).toBeVisible()

			// exact — otherwise the dialog's "Buy 799 kr" submit also matches.
			await page.getByRole('button', { name: '799 kr', exact: true }).click()
			await page.getByRole('button', { name: 'Buy 799 kr' }).click()

			await page.waitForURL((url) => url.toString().includes('billing=mock-credit-checkout'))
		})
	}
})
