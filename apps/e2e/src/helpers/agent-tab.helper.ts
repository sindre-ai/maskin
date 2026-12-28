import { type Page, expect } from '@playwright/test'

/** Tab order: Overview (where the page opens), Setup, Triggers, Items, Computer. */
export type AgentTab = 'overview' | 'setup' | 'triggers' | 'items' | 'computer'

const TAB_LABEL: Record<AgentTab, RegExp> = {
	overview: /^Overview/,
	setup: /^Setup/,
	triggers: /^Triggers/,
	items: /^Items/,
	computer: /^Computer/,
}

/**
 * Open a tab on the agent detail page. Clicks the tab by role, so it works on
 * touch viewports too, and is a no-op when the tab is already selected.
 */
export async function openAgentTab(page: Page, tab: AgentTab): Promise<void> {
	const trigger = page.getByRole('tab', { name: TAB_LABEL[tab] })
	await expect(trigger).toBeVisible()
	if ((await trigger.getAttribute('aria-selected')) !== 'true') await trigger.click()
	await expect(trigger).toHaveAttribute('aria-selected', 'true')
}
