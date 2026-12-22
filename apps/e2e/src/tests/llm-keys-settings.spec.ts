import { expect, test } from '../fixtures/auth.fixture'
import { grantEnterprise } from '../helpers/plan.helper'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

const BASE = 'http://localhost:5173'

// Obviously fake values, never real credentials.
const SEEDED_KEY = 'sk-ant-fake-e2e-seed-key-1111'
const REPLACEMENT_KEY = 'sk-ant-fake-e2e-new-key-2222'

async function workspaceRow(apiKey: string, workspaceId: string) {
	const res = await fetch(`${BASE}/api/workspaces`, {
		headers: { Authorization: `Bearer ${apiKey}` },
	})
	if (!res.ok) throw new Error(`List workspaces failed: ${res.status} ${await res.text()}`)
	const rows = (await res.json()) as Array<{ id: string } & Record<string, unknown>>
	const row = rows.find((w) => w.id === workspaceId)
	if (!row) throw new Error('Workspace not in list')
	return row
}

async function saveAnthropicKey(apiKey: string, workspaceId: string, value: string | null) {
	const res = await fetch(`${BASE}/api/workspaces/${workspaceId}`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
		body: JSON.stringify({ settings: { llm_keys: { anthropic: value } } }),
	})
	if (!res.ok) throw new Error(`Save key failed: ${res.status} ${await res.text()}`)
}

test.describe('LLM API keys — settings screen', () => {
	test.describe.configure({ timeout: 60_000 })

	test('a saved key shows only its last four characters, at every ship-gate viewport', async ({
		page,
		account,
	}) => {
		await grantEnterprise(account.apiKey, account.workspaceId)
		await saveAnthropicKey(account.apiKey, account.workspaceId, SEEDED_KEY)

		await page.goto(`/${account.workspaceId}/settings/keys`)
		const saved = page.getByTestId('llm-key-saved-anthropic')
		await expect(saved).toBeVisible({ timeout: 30_000 })

		for (const vp of SHIP_GATE_VIEWPORTS) {
			await page.setViewportSize({ width: vp.width, height: vp.height })
			await expect(saved).toBeVisible()
			await expect(saved).toContainText('ends in 1111')
			await expect(saved.getByRole('button', { name: 'Replace' })).toBeVisible()
			await expect(saved.getByRole('button', { name: 'Clear' })).toBeVisible()
		}

		// The key is nowhere in the page, not even in a hidden input.
		expect(await page.content()).not.toContain(SEEDED_KEY)
	})

	test('replacing a key saves the new one; the old one is not shown while doing it', async ({
		page,
		account,
	}) => {
		await grantEnterprise(account.apiKey, account.workspaceId)
		await saveAnthropicKey(account.apiKey, account.workspaceId, SEEDED_KEY)

		await page.goto(`/${account.workspaceId}/settings/keys`)
		const saved = page.getByTestId('llm-key-saved-anthropic')
		await expect(saved).toBeVisible({ timeout: 30_000 })

		await saved.getByRole('button', { name: 'Replace' }).click()
		const input = page.getByLabel('Anthropic API key')
		await expect(input).toHaveValue('')
		await input.fill(REPLACEMENT_KEY)
		await page.getByRole('button', { name: 'Save' }).first().click()

		await expect(page.getByTestId('llm-key-saved-anthropic')).toContainText('ends in 2222')
		expect(await page.content()).not.toContain(REPLACEMENT_KEY)
		const row = await workspaceRow(account.apiKey, account.workspaceId)
		expect(row.llm_key_hints).toMatchObject({ anthropic: '2222' })
		expect(JSON.stringify(row)).not.toContain(REPLACEMENT_KEY)
	})

	test('clearing a key removes it', async ({ page, account }) => {
		await grantEnterprise(account.apiKey, account.workspaceId)
		await saveAnthropicKey(account.apiKey, account.workspaceId, SEEDED_KEY)

		await page.goto(`/${account.workspaceId}/settings/keys`)
		const saved = page.getByTestId('llm-key-saved-anthropic')
		await expect(saved).toBeVisible({ timeout: 30_000 })

		await saved.getByRole('button', { name: 'Clear' }).click()

		await expect(page.getByTestId('llm-key-saved-anthropic')).toHaveCount(0)
		await expect(page.getByLabel('Anthropic API key')).toHaveValue('')
		const row = await workspaceRow(account.apiKey, account.workspaceId)
		expect(row.llm_configured).toMatchObject({ anthropic: false })
	})

	test('saving the custom endpoint without retyping its key keeps the key', async ({
		page,
		account,
	}) => {
		await grantEnterprise(account.apiKey, account.workspaceId)
		const seeded = await fetch(`${BASE}/api/workspaces/${account.workspaceId}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.apiKey}` },
			body: JSON.stringify({
				settings: {
					custom_llm: {
						enabled: false,
						base_url: 'https://llm.example.test',
						api_key: 'fake-e2e-custom-key-3333',
						model: 'model-a',
					},
				},
			}),
		})
		expect(seeded.ok).toBe(true)

		await page.goto(`/${account.workspaceId}/settings/keys`)
		const saved = page.getByTestId('custom-llm-key-saved')
		await expect(saved).toBeVisible({ timeout: 30_000 })
		await expect(saved).toContainText('ends in 3333')

		await page.getByPlaceholder('deepseek/deepseek-v4-flash').fill('model-b')
		// The saved badge is already on screen before the click, so wait for the PATCH itself.
		const saveResponse = page.waitForResponse(
			(res) =>
				res.request().method() === 'PATCH' &&
				res.url().includes(`/api/workspaces/${account.workspaceId}`),
		)
		await page.getByRole('button', { name: 'Save' }).last().click()
		await saveResponse

		await expect(page.getByTestId('custom-llm-key-saved')).toContainText('ends in 3333')
		await expect
			.poll(async () => (await workspaceRow(account.apiKey, account.workspaceId)).settings, {
				timeout: 15_000,
			})
			.toMatchObject({ custom_llm: { model: 'model-b' } })
		const row = await workspaceRow(account.apiKey, account.workspaceId)
		expect(row.llm_configured).toMatchObject({ custom_llm: true })
	})

	test('Enter saves a replacement key; Esc leaves replace mode and focuses Replace', async ({
		page,
		account,
	}) => {
		await grantEnterprise(account.apiKey, account.workspaceId)
		await saveAnthropicKey(account.apiKey, account.workspaceId, SEEDED_KEY)

		await page.goto(`/${account.workspaceId}/settings/keys`)
		const saved = page.getByTestId('llm-key-saved-anthropic')
		await expect(saved).toBeVisible({ timeout: 30_000 })

		// Esc backs out without saving and puts focus back on Replace.
		await saved.getByRole('button', { name: 'Replace' }).click()
		const input = page.getByLabel('Anthropic API key')
		await input.fill(REPLACEMENT_KEY)
		await input.press('Escape')
		await expect(page.getByTestId('llm-key-saved-anthropic')).toContainText('ends in 1111')
		await expect(
			page.getByTestId('llm-key-saved-anthropic').getByRole('button', { name: 'Replace' }),
		).toBeFocused()

		// Enter saves the typed key.
		await page
			.getByTestId('llm-key-saved-anthropic')
			.getByRole('button', { name: 'Replace' })
			.click()
		const again = page.getByLabel('Anthropic API key')
		await expect(again).toHaveValue('')
		await again.fill(REPLACEMENT_KEY)
		await again.press('Enter')
		await expect(page.getByTestId('llm-key-saved-anthropic')).toContainText('ends in 2222')
		const row = await workspaceRow(account.apiKey, account.workspaceId)
		expect(row.llm_key_hints).toMatchObject({ anthropic: '2222' })
	})

	test('Enter in the custom endpoint fields saves; Esc leaves replace mode', async ({
		page,
		account,
	}) => {
		await grantEnterprise(account.apiKey, account.workspaceId)
		const seeded = await fetch(`${BASE}/api/workspaces/${account.workspaceId}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.apiKey}` },
			body: JSON.stringify({
				settings: {
					custom_llm: {
						enabled: false,
						base_url: 'https://llm.example.test',
						api_key: 'fake-e2e-custom-key-3333',
						model: 'model-a',
					},
				},
			}),
		})
		expect(seeded.ok).toBe(true)

		await page.goto(`/${account.workspaceId}/settings/keys`)
		const saved = page.getByTestId('custom-llm-key-saved')
		await expect(saved).toBeVisible({ timeout: 30_000 })

		await saved.getByRole('button', { name: 'Replace' }).click()
		const keyInput = page.getByLabel('Custom endpoint API key')
		await keyInput.fill('fake-e2e-custom-key-4444')
		await keyInput.press('Escape')
		await expect(page.getByTestId('custom-llm-key-saved')).toContainText('ends in 3333')
		await expect(
			page.getByTestId('custom-llm-key-saved').getByRole('button', { name: 'Replace' }),
		).toBeFocused()

		const model = page.getByPlaceholder('deepseek/deepseek-v4-flash')
		await model.fill('model-b')
		await model.press('Enter')
		await expect
			.poll(async () => (await workspaceRow(account.apiKey, account.workspaceId)).settings, {
				timeout: 15_000,
			})
			.toMatchObject({ custom_llm: { model: 'model-b' } })
	})
	test('a saved EU-only setting shows its status and the Bedrock fields at every ship-gate viewport', async ({
		page,
		account,
	}) => {
		await grantEnterprise(account.apiKey, account.workspaceId)
		const seeded = await fetch(`${BASE}/api/workspaces/${account.workspaceId}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.apiKey}` },
			body: JSON.stringify({
				settings: {
					custom_llm: {
						enabled: true,
						eu_only: true,
						aws_region: 'eu-west-3',
						api_key: 'fake-e2e-bedrock-token-5555',
						model: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0',
					},
				},
			}),
		})
		expect(seeded.ok).toBe(true)

		for (const viewport of SHIP_GATE_VIEWPORTS) {
			await page.setViewportSize({ width: viewport.width, height: viewport.height })
			await page.goto(`/${account.workspaceId}/settings/keys`)
			// A saved EU-only setting shows its toggle whether or not the feature flag is on.
			const status = page.getByTestId('eu-only-status')
			await expect(status).toBeVisible({ timeout: 30_000 })
			await expect(status).toContainText('eu-west-3')
			await expect(status).toContainText('model calls only')
			await expect(page.getByLabel('EU-only model calls')).toBeVisible()
			await expect(page.getByLabel('AWS region')).toHaveValue('eu-west-3')
			await expect(page.getByTestId('custom-llm-key-saved')).toContainText('ends in 5555')
		}

		// The token is write-only, like every other saved key.
		const row = await workspaceRow(account.apiKey, account.workspaceId)
		expect(JSON.stringify(row)).not.toContain('fake-e2e-bedrock-token-5555')
		expect(row.settings).toMatchObject({ custom_llm: { eu_only: true, aws_region: 'eu-west-3' } })
	})
})
