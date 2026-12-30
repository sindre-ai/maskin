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

/** Tailwind `sm`: the tab strip is drawn from here up. */
const TAB_STRIP_MIN_WIDTH = 640

/**
 * Open a tab on the agent detail page. Clicks the tab by role, so it works on
 * touch viewports too, and is a no-op when the tab is already selected.
 *
 * Below 640px the tab strip is hidden and each tab opens as its own screen, so there the
 * tab is opened through its `?tab=` link instead (Overview is the page without one).
 */
export async function openAgentTab(page: Page, tab: AgentTab): Promise<void> {
	const width = page.viewportSize()?.width ?? TAB_STRIP_MIN_WIDTH
	if (width < TAB_STRIP_MIN_WIDTH) {
		const url = new URL(page.url())
		if (tab === 'overview') url.searchParams.delete('tab')
		else url.searchParams.set('tab', tab)
		if (url.href !== page.url()) await page.goto(url.href)
		return
	}
	const trigger = page.getByRole('tab', { name: TAB_LABEL[tab] })
	await expect(trigger).toBeVisible()
	if ((await trigger.getAttribute('aria-selected')) !== 'true') await trigger.click()
	await expect(trigger).toHaveAttribute('aria-selected', 'true')
}
