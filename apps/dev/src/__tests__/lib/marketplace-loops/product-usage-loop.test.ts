import { PRODUCT_USAGE_SETUP_MARKER, PRODUCT_USAGE_SETUP_SECTION } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import {
	getActorData,
	getSkillData,
	getTriggerData,
	getViewData,
} from '../../../lib/marketplace-loops/loop-data'
import { loopSettingsSchema } from '../../../lib/marketplace-loops/loop-settings'
import {
	PRODUCT_USAGE_ACTOR_IDS,
	PRODUCT_USAGE_LOOP,
	PRODUCT_USAGE_SKILL_IDS,
	PRODUCT_USAGE_TRIGGER_IDS,
	PRODUCT_USAGE_VIEW_IDS,
} from '../../../lib/marketplace-loops/product-usage-loop'
import { LOOP_ID_TOKEN } from '../../../lib/marketplace-loops/view-snapshot'

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

function shippedText() {
	return [
		PRODUCT_USAGE_LOOP,
		...PRODUCT_USAGE_ACTOR_IDS.map(getActorData),
		...PRODUCT_USAGE_TRIGGER_IDS.map(getTriggerData),
		...PRODUCT_USAGE_SKILL_IDS.map(getSkillData),
	]
}

describe('Product Usage flow definition', () => {
	it('uses the correct slug and metadata', () => {
		expect(PRODUCT_USAGE_LOOP.slug).toBe('product-usage-loop')
		expect(PRODUCT_USAGE_LOOP.name).toBe('Product Analytics')
		expect(PRODUCT_USAGE_LOOP.useCase).toBe('Discovery')
		expect(PRODUCT_USAGE_LOOP.version).toBe('1.2.0')
		expect(PRODUCT_USAGE_LOOP.description.length).toBeGreaterThan(0)
	})

	it('ships one actor, three triggers and two skills, no duplicates', () => {
		expect(PRODUCT_USAGE_ACTOR_IDS.length).toBe(1)
		expect(getActorData(PRODUCT_USAGE_ACTOR_IDS[0] as string).name).toBe('Product Analyst')
		expect(PRODUCT_USAGE_TRIGGER_IDS.map((id) => getTriggerData(id).name).sort()).toEqual([
			'Daily anomaly check (06:30 UTC)',
			'Owner heartbeat (Tue to Fri 07:56 UTC)',
			'Weekly product read and bet check (Monday 07:00 UTC)',
		])
		expect(PRODUCT_USAGE_SKILL_IDS.map((id) => getSkillData(id).name).sort()).toEqual([
			'drive-to-outcome',
			'onboarding-checklist-on-install',
		])
		expect(new Set(PRODUCT_USAGE_TRIGGER_IDS).size).toBe(PRODUCT_USAGE_TRIGGER_IDS.length)
		expect(new Set(PRODUCT_USAGE_SKILL_IDS).size).toBe(PRODUCT_USAGE_SKILL_IDS.length)
	})

	it('wires every trigger to the published actor and every skill to published actors only', () => {
		const actorIds = new Set<string>(PRODUCT_USAGE_ACTOR_IDS)
		for (const id of PRODUCT_USAGE_TRIGGER_IDS) {
			expect(actorIds.has(getTriggerData(id).targetActorId)).toBe(true)
		}
		for (const id of PRODUCT_USAGE_SKILL_IDS) {
			const { attachedActorIds } = getSkillData(id)
			expect(attachedActorIds.length).toBeGreaterThan(0)
			for (const actorId of attachedActorIds) expect(actorIds.has(actorId)).toBe(true)
		}
	})

	it('ships entry condition, close condition, a tag and three targets with no numbers and no owner', () => {
		const settings = loopSettingsSchema.parse(PRODUCT_USAGE_LOOP.settings)
		expect(settings.entryCondition).toBeTruthy()
		expect(settings.closeCondition).toMatch(/no product analytics tool connected/)
		expect(settings.tags).toEqual(['Product'])
		expect(settings.targets?.map((t) => t.label)).toEqual([
			'Activation rate',
			'Insight follow-through',
			'Areas readable',
		])
		for (const target of settings.targets ?? []) {
			expect(target).not.toHaveProperty('ownerActorId')
			expect(target.actual).toBe(0)
			expect(target.target).toBe(0)
			expect(target.source).toMatch(/Target not set/)
			expect(target.label.split(/\s+/).length).toBeLessThanOrEqual(3)
		}
		const heartbeat = PRODUCT_USAGE_TRIGGER_IDS.map(getTriggerData).find((t) =>
			t.name.startsWith('Owner heartbeat'),
		)
		expect(heartbeat?.actionPrompt).toContain('Update the targets that have numbers')
	})

	it('ships an eight-item install checklist driven by the Product Analyst', () => {
		const settings = loopSettingsSchema.parse(PRODUCT_USAGE_LOOP.settings)
		expect(settings.checklist?.items).toHaveLength(8)
		expect(settings.checklist?.driverSourceItemId).toBe(PRODUCT_USAGE_ACTOR_IDS[0])
		for (const item of settings.checklist?.items ?? []) {
			expect(item.title.split(/\s+/).length).toBeLessThanOrEqual(8)
		}
		expect(JSON.stringify(settings.checklist)).not.toMatch(/chief of staff/i)
	})

	// With no analytics tool connected the Monday read must say so once and stop, and the
	// heartbeat must not start a read of its own in that case.
	it('says so once and stops when no product analytics tool is connected', () => {
		const monday = PRODUCT_USAGE_TRIGGER_IDS.map(getTriggerData).find((t) =>
			t.name.startsWith('Weekly product read'),
		)
		const prompt = monday?.actionPrompt ?? ''
		expect(prompt).toMatch(/If no product analytics tool is connected/)
		expect(prompt).toMatch(/does not already say so, post one line/)
		expect(prompt).toMatch(/Then stop\. File nothing and read no other source/)
		const daily = PRODUCT_USAGE_TRIGGER_IDS.map(getTriggerData).find((t) =>
			t.name.startsWith('Daily anomaly check'),
		)
		expect(daily?.actionPrompt).toMatch(/If no product analytics tool is connected/)
		const heartbeat = PRODUCT_USAGE_TRIGGER_IDS.map(getTriggerData).find((t) =>
			t.name.startsWith('Owner heartbeat'),
		)
		expect(heartbeat?.actionPrompt).toMatch(
			/If no product analytics tool is connected, say so once/,
		)
		expect(getActorData(PRODUCT_USAGE_ACTOR_IDS[0] as string).systemPrompt).toMatch(
			/If no product analytics tool is connected/,
		)
	})

	it('does not name a tool, a volume band or a platform of the source workspace', () => {
		const text = JSON.stringify(shippedText())
		expect(text).not.toMatch(/5k|20k|iphone|\bios\b|tracking plan bet/i)
		// PostHog appears only as one example in a list of tools the installer may connect.
		expect(text.match(/posthog/gi)?.length ?? 0).toBeLessThanOrEqual(2)
	})

	// This bundle is a template for any workspace: nothing in it may name the company,
	// people or agents it was derived from, carry a date or count, or carry a source id.
	it('carries no workspace-specific text', () => {
		const text = JSON.stringify(shippedText())
		const forbidden = [
			/sebastian|sebk|magnus/i,
			/vaerksted|skjald|meshfirm/i,
			/maskin/i,
			/\bCTO\b|\bCCO\b|\bCPO\b|chief of staff/i,
			/briefing-deck-format|results-view-refresh|\bhead of growth\b/i,
			/view-analytics-(dashboard|health|friction|journey|pulse|features)/i,
			/\beu\.posthog|\bposthog\.com|\b(1128232|191282)\b/i,
			/assumed (target|number)|assumed:/i,
			/—/,
			/\b(Customer Success|Content Lead|Product Marketing|Head of Growth|Prospector|Events Lead|Fundraiser|Skjald PM|Product Designer|Workspace Coach|Design Studio|Product Validator|Code Reviewer|Developer|Planner|Architect|Product Insights Analyst|Signal Analyst|Bet Revalidator|Product Lead|Bet Shaper|Researcher|Product Manager|Linker)\b/,
			/\b20\d\d\b/,
			/\b\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/,
			/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}\b/,
		]
		for (const pattern of forbidden) expect(text).not.toMatch(pattern)

		const ownIds = new Set<string>([
			...PRODUCT_USAGE_ACTOR_IDS,
			...PRODUCT_USAGE_TRIGGER_IDS,
			...PRODUCT_USAGE_SKILL_IDS,
			'00000000-0000-0000-0000-000000000000',
		])
		for (const id of text.match(UUID) ?? []) expect(ownIds.has(id)).toBe(true)
	})

	it('says flow, not loop, in the text a person reads', () => {
		// The slug (product-usage-loop) is an identifier, not text a person reads.
		const { slug: _slug, ...definition } = PRODUCT_USAGE_LOOP
		for (const part of [definition, ...shippedText().slice(1)]) {
			// Tool and object type names (list_loops, in_loop) are one word, so they do not match.
			expect(JSON.stringify(part)).not.toMatch(/\b[Ll]oops?\b/)
		}
	})

	it('keeps tool access free of connected servers', () => {
		for (const id of PRODUCT_USAGE_ACTOR_IDS) {
			expect(JSON.stringify(getActorData(id).tools)).not.toContain('mcpServers')
		}
	})

	it('ships Dashboard and Health as blank pages scoped to the installed flow', () => {
		expect(PRODUCT_USAGE_VIEW_IDS.map((id) => getViewData(id).name)).toEqual([
			'Dashboard',
			'Health',
		])
		const forbidden = [
			/sebastian|sebk|magnus/i,
			/vaerksted|skjald|meshfirm|posthog/i,
			/maskin\.io/i,
			/\bCTO\b|\bCCO\b|chief of staff/i,
			/\b20\d\d\b/,
			/\b\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/,
			/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}\b/,
		]
		for (const id of PRODUCT_USAGE_VIEW_IDS) {
			const view = getViewData(id)
			expect(view.html).toMatch(new RegExp(`"scope":\\s*"${LOOP_ID_TOKEN}"`))
			const data = view.html.match(
				/<script id="view-data" type="application\/json">(.*?)<\/script>/s,
			)
			expect(data).not.toBeNull()
			const parsed = JSON.parse(data?.[1] ?? '{}') as {
				lead: string
				tileGroups?: unknown
				tables: Array<{ rows: unknown[]; empty: string }>
			}
			// Blank: no workspace numbers, every table empty with a line that says what fills it.
			expect(parsed.lead).toMatch(/^No read yet\./)
			expect(parsed.tileGroups).toBeUndefined()
			expect(parsed.tables.length).toBeGreaterThan(0)
			for (const table of parsed.tables) {
				expect(table.rows).toEqual([])
				expect(table.empty.length).toBeGreaterThan(0)
			}
			for (const pattern of forbidden) expect(view.html).not.toMatch(pattern)
			expect(view.html.match(UUID) ?? []).toEqual([])
		}
	})

	// The agents find the flow by its name and read its Setup section, so both must be there.
	it('names the flow Product Analytics everywhere the agents look it up', () => {
		const prompts = [
			getActorData(PRODUCT_USAGE_ACTOR_IDS[0] as string).systemPrompt,
			...PRODUCT_USAGE_TRIGGER_IDS.map((id) => getTriggerData(id).actionPrompt),
		].join('\n')
		expect(prompts).toMatch(/flow named Product Analytics/)
		expect(prompts).not.toMatch(/Product Usage|loop-results-view/)
		expect(PRODUCT_USAGE_LOOP.description).toContain(PRODUCT_USAGE_SETUP_SECTION)
	})

	it('ships Setup as a template with empty lines for the installer to fill', () => {
		const lines = PRODUCT_USAGE_SETUP_SECTION.split('\n').filter((l) => l.startsWith('- '))
		expect(lines.length).toBeGreaterThan(5)
		expect(PRODUCT_USAGE_SETUP_SECTION.startsWith(PRODUCT_USAGE_SETUP_MARKER)).toBe(true)
		expect(lines.some((l) => l.endsWith(':'))).toBe(true)
	})
})
