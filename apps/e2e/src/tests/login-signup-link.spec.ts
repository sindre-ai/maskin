import { expect, test } from '@playwright/test'
import { SHIP_GATE_VIEWPORTS, VIEWPORTS } from '../helpers/viewports'

/**
 * A block email lands on /login?redirect=... . The footer used to hide the
 * sign-up link whenever a redirect was present, so a recipient without an
 * account had no way in. The link stays in both states, carries the redirect
 * through to signup, and the admin sentence sits under it as a second line.
 */

const BLOCK_PATH = '/ws-1?surface=email&block=abc'
const LOGIN_WITH_REDIRECT = `/login?redirect=${encodeURIComponent(BLOCK_PATH)}`
const ADMIN_LINE = 'Ask your admin for an invite'

function redirectParam(href: string | null): string | null {
	return href ? new URL(href, 'http://localhost').searchParams.get('redirect') : null
}

test.describe('Login footer', () => {
	for (const viewport of SHIP_GATE_VIEWPORTS) {
		test(`a block link keeps the sign-up link at ${viewport.label}`, async ({ page }) => {
			await page.setViewportSize({ width: viewport.width, height: viewport.height })
			await page.goto(LOGIN_WITH_REDIRECT)

			const signUp = page.getByRole('link', { name: 'Sign up' })
			await expect(signUp).toBeVisible()
			expect(redirectParam(await signUp.getAttribute('href'))).toBe(BLOCK_PATH)
			await expect(page.getByText(ADMIN_LINE)).toBeVisible()
		})
	}

	test('the sign-up link carries the redirect through to signup', async ({ page }) => {
		await page.setViewportSize({ width: VIEWPORTS.desktop.width, height: VIEWPORTS.desktop.height })
		await page.goto(LOGIN_WITH_REDIRECT)

		await page.getByRole('link', { name: 'Sign up' }).click()

		await expect(page).toHaveURL(/\/signup/)
		expect(new URL(page.url()).searchParams.get('redirect')).toBe(BLOCK_PATH)
	})

	test('a plain login shows sign-up with no admin line', async ({ page }) => {
		await page.goto('/login')

		await expect(page.getByRole('link', { name: 'Sign up' })).toBeVisible()
		await expect(page.getByText(ADMIN_LINE)).toHaveCount(0)
	})
})
