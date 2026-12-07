import { describe, expect, it } from 'vitest'
import {
	getActorData,
	getSkillData,
	getTriggerData,
} from '../../../lib/marketplace-loops/loop-data'
import { loopSettingsSchema } from '../../../lib/marketplace-loops/loop-settings'
import {
	SUPPLIER_WATCH_ACTOR_IDS,
	SUPPLIER_WATCH_LOOP,
	SUPPLIER_WATCH_SKILL_IDS,
	SUPPLIER_WATCH_TRIGGER_IDS,
} from '../../../lib/marketplace-loops/supplier-watch-loop'

describe('Supplier watch flow definition', () => {
	it('uses the correct slug and metadata', () => {
		expect(SUPPLIER_WATCH_LOOP.slug).toBe('supplier-watch-loop')
		expect(SUPPLIER_WATCH_LOOP.name).toBe('Supplier watch')
		expect(SUPPLIER_WATCH_LOOP.useCase).toBe('Operations')
		expect(SUPPLIER_WATCH_LOOP.version).toBe('1.0.0')
		expect(SUPPLIER_WATCH_LOOP.description.length).toBeGreaterThan(0)
	})

	it('is sold as a digital employee with a job, and never pitches approval', () => {
		expect(SUPPLIER_WATCH_LOOP.description).toMatch(/digital employee/)
		expect(SUPPLIER_WATCH_LOOP.description).not.toMatch(/approv|sign off|in control/i)
	})

	it('ships conditions, tags, a checklist and the Products extension, with no targets', () => {
		const settings = loopSettingsSchema.parse(SUPPLIER_WATCH_LOOP.settings)
		expect(settings.tags).toEqual(['Operations'])
		expect(settings.targets).toBeUndefined()
		expect(settings.checklist?.title).toBe('Supplier Manager onboarding checklist')
		expect(settings.checklist?.driverSourceItemId).toBe(SUPPLIER_WATCH_ACTOR_IDS[0])
		// The Supplier Manager asks for suppliers first, then products and the ERP or PIM.
		expect(settings.checklist?.items.slice(0, 2).map((i) => i.title)).toEqual([
			'Get supplier list',
			'Get product list or ERP and PIM link',
		])
		const [products] = settings.extensions ?? []
		expect(settings.extensions).toHaveLength(1)
		expect(products?.id).toBe('products')
		expect(products?.objectTypes[0]?.type).toBe('product')
		expect(products?.objectTypes[0]?.statuses).toEqual([
			'active',
			'changing',
			'end_of_life',
			'archived',
		])
		expect(products?.objectTypes[0]?.relationshipTypes).toEqual([
			'supplied_by',
			'made_from',
			'described_by',
		])
	})

	it('ships one actor, three triggers and eleven skills, no duplicates', () => {
		expect(SUPPLIER_WATCH_ACTOR_IDS.length).toBe(1)
		expect(SUPPLIER_WATCH_TRIGGER_IDS.length).toBe(3)
		expect(SUPPLIER_WATCH_SKILL_IDS.length).toBe(11)
		expect(new Set(SUPPLIER_WATCH_TRIGGER_IDS).size).toBe(SUPPLIER_WATCH_TRIGGER_IDS.length)
		expect(new Set(SUPPLIER_WATCH_SKILL_IDS).size).toBe(SUPPLIER_WATCH_SKILL_IDS.length)
	})

	it('drives every trigger with the Supplier Manager and leaves the mail sweep off', () => {
		const [actorId] = SUPPLIER_WATCH_ACTOR_IDS
		expect(getActorData(actorId).name).toBe('Supplier Manager')
		const triggers = SUPPLIER_WATCH_TRIGGER_IDS.map(getTriggerData)
		for (const t of triggers) expect(t.targetActorId).toBe(actorId)
		expect(triggers.map((t) => t.name).sort()).toEqual([
			'Owner heartbeat: Supplier watch (daily 06:30 UTC)',
			'Supplier mail sweep, weekdays (06:00, 10:00, 14:00 UTC, off until a mailbox is named)',
			'Weekly supplier sweep (Mondays 05:00 UTC)',
		])
		const mail = triggers.find((t) => /^Supplier mail sweep/.test(t.name))
		expect(mail?.enabled).toBe(false)
		for (const t of triggers.filter((t) => t !== mail)) expect(t.enabled).toBe(true)
		// The agent finds the flow and its pages by name, never by id.
		for (const t of triggers) expect(t.actionPrompt).toMatch(/Supplier watch/)
	})

	it('has the sweep wait for suppliers and products before it reads anything', () => {
		const sweep = SUPPLIER_WATCH_TRIGGER_IDS.map(getTriggerData).find((t) =>
			/^Weekly supplier sweep/.test(t.name),
		)
		expect(sweep?.actionPrompt).toMatch(/Gate first/)
		expect(sweep?.actionPrompt).toMatch(/do not sweep/)
		expect(sweep?.actionPrompt).toMatch(/Supplier watch list page/)
	})

	it('attaches every skill to the Supplier Manager only', () => {
		const names = SUPPLIER_WATCH_SKILL_IDS.map((id) => getSkillData(id).name).sort()
		expect(names).toEqual([
			'ask-an-agent-first',
			'deep-research',
			'drive-to-outcome',
			'for-you-format',
			'gmail-mail',
			'loop-results-view',
			'maskin-way-of-working',
			'onboarding-checklist-on-install',
			'pdf-files',
			'plain-english-voice',
			'web-lookup',
		])
		const actorIds = new Set<string>(SUPPLIER_WATCH_ACTOR_IDS)
		for (const id of SUPPLIER_WATCH_SKILL_IDS) {
			const attached = getSkillData(id).attachedActorIds
			expect(attached.length).toBeGreaterThan(0)
			for (const actorId of attached) expect(actorIds.has(actorId)).toBe(true)
		}
	})

	it('names the skills the prompt loads, and each one ships', () => {
		const names = new Set(SUPPLIER_WATCH_SKILL_IDS.map((id) => getSkillData(id).name))
		const prompts = [
			getActorData(SUPPLIER_WATCH_ACTOR_IDS[0]).systemPrompt,
			...SUPPLIER_WATCH_TRIGGER_IDS.map((id) => getTriggerData(id).actionPrompt ?? ''),
		].join('\n')
		for (const loaded of prompts.match(/\*\*[a-z]+(?:-[a-z]+)+\*\*/g) ?? []) {
			expect(names.has(loaded.replaceAll('*', ''))).toBe(true)
		}
		for (const skill of ['web-lookup', 'pdf-files', 'gmail-mail', 'drive-to-outcome']) {
			expect(prompts).toContain(skill)
			expect(names.has(skill)).toBe(true)
		}
		// Skills left out of the bundle are not loaded by any prompt.
		expect(prompts).not.toMatch(/tag-on-create|value-proposition-wording/)
	})

	// This bundle is a template for any workspace: nothing in it may name the company, people or
	// ids it was derived from, carry a date, or carry a source id.
	it('carries no workspace-specific text and no credentials', () => {
		const text = JSON.stringify([
			SUPPLIER_WATCH_LOOP,
			...SUPPLIER_WATCH_ACTOR_IDS.map(getActorData),
			...SUPPLIER_WATCH_TRIGGER_IDS.map(getTriggerData),
			...SUPPLIER_WATCH_SKILL_IDS.map(getSkillData),
		])
		const forbidden = [
			/sebastian|sebk|magnus/i,
			/vaerksted|skjald|meshfirm|fireflies/i,
			// The product's own name is only allowed inside a skill's name
			/maskin(?!-way-of-working)/i,
			/\bCTO\b|\bCCO\b|chief of staff/i,
			/\bECS\b|cable protection/i,
			/assum/i,
			/\b20\d\d\b/,
			/\b\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/,
			/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}\b/,
			/Copenhagen/,
			/—/,
		]
		for (const pattern of forbidden) expect(text).not.toMatch(pattern)

		const ownIds = new Set<string>([
			...SUPPLIER_WATCH_ACTOR_IDS,
			...SUPPLIER_WATCH_TRIGGER_IDS,
			...SUPPLIER_WATCH_SKILL_IDS,
		])
		const foreignIds = (
			text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []
		)
			.filter((id) => id !== '00000000-0000-0000-0000-000000000000')
			.filter((id) => !ownIds.has(id))
		expect(foreignIds).toEqual([])

		for (const id of SUPPLIER_WATCH_ACTOR_IDS) {
			expect(JSON.stringify(getActorData(id).tools)).not.toContain('mcpServers')
		}
	})

	it('says flow, not loop, in the text a person reads', () => {
		const texts = [
			SUPPLIER_WATCH_LOOP.description,
			...SUPPLIER_WATCH_ACTOR_IDS.map((id) => {
				const a = getActorData(id)
				return `${a.name} ${a.description} ${a.systemPrompt}`
			}),
			...SUPPLIER_WATCH_TRIGGER_IDS.map((id) => getTriggerData(id).actionPrompt ?? ''),
		]
		// Tool and object type names (list_loops, in_loop, set_loop_view) are one word, so they do not match.
		for (const text of texts) expect(text).not.toMatch(/\b[Ll]oops?\b/)
	})
})
