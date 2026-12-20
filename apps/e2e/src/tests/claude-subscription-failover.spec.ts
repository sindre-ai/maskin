import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { grantEnterprise } from '../helpers/plan.helper'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

const BASE = 'http://localhost:5173'

async function importClaudeOAuth(
	apiKey: string,
	workspaceId: string,
	tokens: {
		accessToken: string
		refreshToken: string
		expiresAt: number
		subscriptionType?: string
		slot?: string
	},
) {
	const res = await fetch(`${BASE}/api/claude-oauth/import`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${apiKey}`,
			'X-Workspace-Id': workspaceId,
		},
		body: JSON.stringify(tokens),
	})
	if (!res.ok) {
		throw new Error(`Claude OAuth import failed: ${res.status} ${await res.text()}`)
	}
	return res.json()
}

async function getWorkspaceSettings(apiKey: string, workspaceId: string) {
	const res = await fetch(`${BASE}/api/workspaces`, {
		headers: { Authorization: `Bearer ${apiKey}` },
	})
	const list = (await res.json()) as Array<{ id: string; settings: Record<string, unknown> }>
	const ws = list.find((w) => w.id === workspaceId)
	if (!ws) throw new Error(`Workspace ${workspaceId} not found`)
	return ws.settings
}

/**
 * A reload of the keys page re-runs the auth guard and the feature-flag load
 * before it even asks for subscription status, so the slot cards can take
 * longer than Playwright's 5s default to mount on a loaded CI runner. Every
 * flake this spec has produced was that wait expiring with no card rendered
 * yet ("element(s) not found"), never a wrong value — so wait for the first
 * card explicitly and let the assertions that follow stay strict.
 */
async function reloadKeysPage(page: Page) {
	await page.reload()
	// 30s rather than 15s: the same reload on a loaded CI runner has been
	// observed to take longer than that (shard 2 e2e wall-clock incidents,
	// PR #1633's verify-e2e run), and the timeout is what turned into a
	// flake-storm the shard couldn't recover from within its 15-min budget.
	await expect(page.getByTestId('slot-primary')).toBeVisible({ timeout: 30_000 })
}

const seedPrimary = {
	accessToken: 'e2e-primary-access',
	refreshToken: 'e2e-primary-refresh',
	expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
	subscriptionType: 'max-5x',
}

// An already-failed-over state (both slots connected, active_slot flipped to
// backup with a specific classified reason + timestamp) is only ever
// produced by a live session-start failover (apps/dev/src/lib/claude-failover.ts)
// under a row lock — there's no write path a test can seed it through
// directly. PATCH /api/workspaces/:id intentionally rejects `claude_oauth`
// (apps/dev/src/routes/workspaces.ts) so an unlocked merge can't clobber that
// locked state. Mock the status boundary instead, same pattern as
// foryou-sparse-composer.spec.ts's `mockUnreadCount`.
async function mockFailedOverStatus(page: Page) {
	const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000
	await page.route('**/api/claude-oauth/status*', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				connected: true,
				valid: true,
				subscription_type: 'pro',
				expires_at: expiresAt,
				slots: {
					primary: {
						slot: 'primary',
						position: 0,
						subscription_type: 'max-5x',
						expires_at: expiresAt,
						fingerprint: 'e2eprim1',
						failure_at: Date.now() - 2 * 60 * 1000,
						failure_reason: 'quota_exhausted_weekly',
					},
					backup: {
						slot: 'backup',
						position: 1,
						subscription_type: 'pro',
						expires_at: expiresAt,
						fingerprint: 'e2ebckp1',
					},
				},
				chain: ['primary', 'backup'],
				slots_remaining: 8,
				active_slot: 'backup',
				last_primary_failure_at: Date.now() - 2 * 60 * 1000,
				last_classified_reason: 'quota_exhausted_weekly',
			}),
		})
	})
}

// A workspace whose only Claude credential was rejected for auth is the case
// the failover resolver now stamps (apps/dev/src/lib/claude-failover.ts). A
// real stamp needs a live 401 from Anthropic, which the E2E stack bypasses, so
// mock the status boundary. `valid: false` is the endpoint's "cannot refresh
// it now" signal the page uses to tell a current failure from a stale record.
async function mockLoneDeadStatus(page: Page) {
	const expiresAt = Date.now() - 60 * 1000
	await page.route('**/api/claude-oauth/status*', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({
				connected: true,
				valid: false,
				subscription_type: 'max-5x',
				expires_at: expiresAt,
				slots: {
					primary: {
						slot: 'primary',
						position: 0,
						subscription_type: 'max-5x',
						expires_at: expiresAt,
						fingerprint: 'e2elone1',
						failure_at: Date.now() - 2 * 60 * 1000,
						failure_reason: 'auth_failed',
					},
				},
				chain: ['primary'],
				slots_remaining: 9,
				active_slot: 'primary',
			}),
		})
	})
}

test.describe('Claude subscription failover — settings UI', () => {
	// These tests seed subscriptions over the API, drive the paste flow and
	// reload the settings page — more steps than Playwright's 30s default test
	// timeout comfortably covers on a loaded CI runner, and the reload wait
	// above needs room to actually elapse rather than starving the budget.
	test.describe.configure({ timeout: 60_000 })

	test('AC-U3: surfaces failover banner, classified reason, and Unhealthy primary when failed over', async ({
		page,
		account,
	}) => {
		await grantEnterprise(account.apiKey, account.workspaceId)
		await mockFailedOverStatus(page)

		await page.goto(`/${account.workspaceId}/settings/keys`)

		// The banner is the customer's signal that something happened.
		const banner = page.getByTestId('failover-banner')
		await expect(banner).toBeVisible()
		await expect(banner).toContainText('Running on backup')
		await expect(banner).toContainText('weekly usage limit')

		// Primary card shows Unhealthy + reason line (T3 copy)
		const primary = page.getByTestId('slot-primary')
		await expect(primary).toContainText('Unhealthy')
		await expect(primary).toContainText('Weekly usage limit reached')

		// Backup is the active slot — In use chip lives there
		const backup = page.getByTestId('slot-backup')
		await expect(backup).toContainText('In use')
		await expect(primary).not.toContainText('In use')

		// Ship-gate viewports — surface must be reachable on each
		for (const vp of SHIP_GATE_VIEWPORTS) {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			await expect(page.getByTestId('failover-banner')).toBeVisible()
			await expect(page.getByTestId('slot-primary')).toBeVisible()
			await expect(page.getByTestId('slot-backup')).toBeVisible()
		}
	})

	test('surfaces a dead lone credential as Unhealthy with the exhausted banner', async ({
		page,
		account,
	}) => {
		await grantEnterprise(account.apiKey, account.workspaceId)
		await mockLoneDeadStatus(page)

		await page.goto(`/${account.workspaceId}/settings/keys`)

		const banner = page.getByTestId('exhausted-banner')
		await expect(banner).toContainText('Every Claude login is failing')
		const primary = page.getByTestId('slot-primary')
		await expect(primary).toContainText('Unhealthy')
		await expect(primary).toContainText('Authentication failed')
		await expect(primary).toContainText('In use')
		await expect(primary).not.toContainText('Connected')
		await expect(primary.getByRole('button', { name: 'Replace' })).toBeVisible()

		// Ship-gate viewports — the warning must be reachable on each.
		for (const vp of SHIP_GATE_VIEWPORTS) {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			await expect(page.getByTestId('exhausted-banner')).toBeVisible()
			await expect(page.getByTestId('slot-primary')).toBeVisible()
		}
	})

	test('AC-U5: backup designation persists across reload', async ({ page, account }) => {
		await grantEnterprise(account.apiKey, account.workspaceId)
		// Seed a primary so the "Add a backup" CTA renders. The slot field on the
		// import body is what the customer designation flows through.
		await importClaudeOAuth(account.apiKey, account.workspaceId, {
			...seedPrimary,
			slot: 'primary',
		})

		await page.goto(`/${account.workspaceId}/settings/keys`)

		// Sanity: only the primary is connected, and the dashed card invites the
		// next subscription in the chain.
		await expect(page.getByTestId('slot-add')).toContainText('Add another subscription')

		// Open the paste flow from the dashed add card
		await page.getByRole('button', { name: 'Import another subscription' }).click()
		const pasteFlow = page.getByTestId('paste-flow')
		await expect(pasteFlow).toBeVisible()

		// It defaults to appending, which lands in the backup position here
		await expect(page.getByRole('radio', { name: 'Add as Backup' })).toHaveAttribute(
			'aria-checked',
			'true',
		)

		await page.getByPlaceholder(/Paste the contents/).fill(
			JSON.stringify({
				claudeAiOauth: {
					accessToken: 'e2e-paste-access',
					refreshToken: 'e2e-paste-refresh',
					expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
					subscriptionType: 'pro',
				},
			}),
		)
		// Scoped to the paste flow — "Import backup credentials" (the button that
		// opened this flow) stays mounted underneath and also matches the broad
		// 'Import' substring, so an unscoped locator resolves to two elements.
		await pasteFlow.getByRole('button', { name: 'Import' }).click()

		// Backup slot should now render in connected state with a Disconnect action.
		// SlotCard renders "Connected" for a healthy slot ("Unhealthy" only when
		// a failure reason is recorded against it) — see keys.tsx's
		// `isUnhealthy` check.
		const backup = page.getByTestId('slot-backup')
		await expect(backup).toContainText('Connected', { timeout: 10_000 })

		// AC-U5: reload — designation persists. Assert the POSITION labels, not
		// health: a background session-start in this workspace can reject the
		// seeded tokens and stamp `auth_failed` on a slot mid-test, flipping its
		// card to "Unhealthy". That is a true rendering of the credential's
		// state and irrelevant to what this test is about, which is that the
		// second subscription is still designated the backup after a reload.
		await reloadKeysPage(page)
		await expect(page.getByTestId('slot-primary')).toContainText('Primary')
		await expect(page.getByTestId('slot-backup')).toContainText('Backup')

		// And the storage shape on disk has the backup slot populated (not the
		// primary key being overwritten with the just-pasted tokens).
		const settings = (await getWorkspaceSettings(account.apiKey, account.workspaceId)) as {
			claude_oauth?: { primary?: unknown; backup?: { encryptedAccessToken: string } }
		}
		expect(settings.claude_oauth?.primary).toBeDefined()
		expect(settings.claude_oauth?.backup).toBeDefined()
	})
})
