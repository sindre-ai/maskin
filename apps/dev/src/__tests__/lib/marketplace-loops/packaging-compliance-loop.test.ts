import { describe, expect, it } from 'vitest'
import {
	getActorData,
	getSkillData,
	getTriggerData,
} from '../../../lib/marketplace-loops/loop-data'
import { loopSettingsSchema } from '../../../lib/marketplace-loops/loop-settings'
import {
	PACKAGING_COMPLIANCE_ACTOR_IDS,
	PACKAGING_COMPLIANCE_LOOP,
	PACKAGING_COMPLIANCE_SKILL_IDS,
	PACKAGING_COMPLIANCE_TRIGGER_IDS,
} from '../../../lib/marketplace-loops/packaging-compliance-loop'

describe('Packaging compliance flow definition', () => {
	it('uses the correct slug and metadata', () => {
		expect(PACKAGING_COMPLIANCE_LOOP.slug).toBe('packaging-compliance-loop')
		expect(PACKAGING_COMPLIANCE_LOOP.name).toBe('Packaging compliance')
		expect(PACKAGING_COMPLIANCE_LOOP.useCase).toBe('Operations')
		expect(PACKAGING_COMPLIANCE_LOOP.version).toBe('1.0.0')
		expect(PACKAGING_COMPLIANCE_LOOP.body.length).toBeGreaterThan(0)
	})

	it('is sold as a digital employee with a job, and never pitches approval', () => {
		expect(PACKAGING_COMPLIANCE_LOOP.body).toMatch(/digital employee/)
		expect(PACKAGING_COMPLIANCE_LOOP.body).not.toMatch(/approv|sign off|in control/i)
		expect(PACKAGING_COMPLIANCE_LOOP.description).not.toMatch(/approv|sign off|in control/i)
	})

	it('ships conditions and tags, with no targets, checklist or extension', () => {
		const settings = loopSettingsSchema.parse(PACKAGING_COMPLIANCE_LOOP.settings)
		expect(settings.tags).toEqual(['Compliance'])
		expect(settings.entryCondition).toBeTruthy()
		expect(settings.closeCondition).toBeTruthy()
		expect(settings.targets).toBeUndefined()
		expect(settings.checklist).toBeUndefined()
		expect(settings.extensions).toBeUndefined()
	})

	it('ships one actor, one trigger and three skills, no duplicates', () => {
		expect(PACKAGING_COMPLIANCE_ACTOR_IDS.length).toBe(1)
		expect(PACKAGING_COMPLIANCE_TRIGGER_IDS.length).toBe(1)
		expect(PACKAGING_COMPLIANCE_SKILL_IDS.length).toBe(3)
		expect(new Set(PACKAGING_COMPLIANCE_SKILL_IDS).size).toBe(PACKAGING_COMPLIANCE_SKILL_IDS.length)
	})

	it('drives the weekly sweep with the Packaging Compliance Manager, finding the flow by name', () => {
		const [actorId] = PACKAGING_COMPLIANCE_ACTOR_IDS
		expect(getActorData(actorId).name).toBe('Packaging Compliance Manager')
		const [trigger] = PACKAGING_COMPLIANCE_TRIGGER_IDS.map(getTriggerData)
		expect(trigger?.targetActorId).toBe(actorId)
		expect(trigger?.name).toBe('Weekly packaging sweep (Mondays 05:00 UTC)')
		expect(trigger?.type).toBe('cron')
		expect(trigger?.config).toEqual({ expression: '0 5 * * 1' })
		expect(trigger?.enabled).toBe(true)
		expect(trigger?.actionPrompt).toContain(PACKAGING_COMPLIANCE_LOOP.name)
		expect(trigger?.actionPrompt).toContain('list_loops')
		// An empty Rules page means the sweep says so once and stops. It never invents sources.
		expect(trigger?.actionPrompt).toMatch(/Sources list is empty/)
		expect(trigger?.actionPrompt).toMatch(/Never send anything to anyone/)
	})

	it('attaches every skill to the Packaging Compliance Manager only', () => {
		const names = PACKAGING_COMPLIANCE_SKILL_IDS.map((id) => getSkillData(id).name).sort()
		expect(names).toEqual([
			'maskin-way-of-working',
			'packaging-register-and-drafts',
			'packaging-rules-and-deadlines',
		])
		const actorIds = new Set<string>(PACKAGING_COMPLIANCE_ACTOR_IDS)
		for (const id of PACKAGING_COMPLIANCE_SKILL_IDS) {
			const attached = getSkillData(id).attachedActorIds
			expect(attached.length).toBeGreaterThan(0)
			for (const actorId of attached) expect(actorIds.has(actorId)).toBe(true)
		}
	})

	it('names the skills the prompt loads, and each one ships', () => {
		const names = new Set(PACKAGING_COMPLIANCE_SKILL_IDS.map((id) => getSkillData(id).name))
		const prompts = [
			getActorData(PACKAGING_COMPLIANCE_ACTOR_IDS[0]).systemPrompt,
			...PACKAGING_COMPLIANCE_TRIGGER_IDS.map((id) => getTriggerData(id).actionPrompt ?? ''),
		].join('\n')
		for (const skill of [
			'maskin-way-of-working',
			'packaging-register-and-drafts',
			'packaging-rules-and-deadlines',
		]) {
			expect(prompts).toContain(skill)
			expect(names.has(skill)).toBe(true)
		}
		// Skills left out of the bundle are not loaded by any prompt.
		expect(prompts).not.toMatch(/finish-every-session|drive-a-goal-with-tasks/)
	})

	it('keeps every draft a draft: nothing is sent or signed by the agent', () => {
		const prompt = getActorData(PACKAGING_COMPLIANCE_ACTOR_IDS[0]).systemPrompt
		expect(prompt).toMatch(/never send, sign, post or contact anyone/i)
		expect(prompt).toMatch(/DRAFT, NEEDS SIGNATURE/)
		expect(prompt).toMatch(/no legal advice/i)
	})

	it('files every declaration draft with the compliance_declaration kind, never a send kind', () => {
		const skill = PACKAGING_COMPLIANCE_SKILL_IDS.map(getSkillData).find(
			(s) => s.name === 'packaging-register-and-drafts',
		)
		const content = skill?.content ?? ''
		const declarationStep = content.slice(
			content.indexOf('## 5. Declaration draft'),
			content.indexOf('## 6. Report'),
		)
		expect(declarationStep).toMatch(/metadata\.kind\*\* set to \*\*compliance_declaration\*\*/)
		expect(declarationStep).toMatch(/Never use a send kind/)
		// The supplier request is a different draft and keeps no declaration kind.
		const requestStep = content.slice(
			content.indexOf('## 4. Supplier request draft'),
			content.indexOf('## 5. Declaration draft'),
		)
		expect(requestStep).not.toContain('compliance_declaration')
	})

	// This bundle is a template for any workspace: nothing in it may name the company, people or
	// ids it was derived from, carry a date, or carry a source id.
	it('carries no workspace-specific text and no credentials', () => {
		const text = JSON.stringify([
			PACKAGING_COMPLIANCE_LOOP,
			...PACKAGING_COMPLIANCE_ACTOR_IDS.map(getActorData),
			...PACKAGING_COMPLIANCE_TRIGGER_IDS.map(getTriggerData),
			...PACKAGING_COMPLIANCE_SKILL_IDS.map(getSkillData),
		])
		const forbidden = [
			/sebastian|sebk|magnus/i,
			/vaerksted|skjald|meshfirm|fireflies/i,
			/link solutions|honor[eé]|complir/i,
			// The product's own name is only allowed inside a skill's name
			/maskin(?!-way-of-working)/i,
			/\bCTO\b|\bCCO\b|chief of staff/i,
			/assum/i,
			/\b20\d\d\b/,
			/\b\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/,
			/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}\b/,
			/Copenhagen/,
			/—/,
			/https?:\/\//,
			/@[a-z0-9-]+\.[a-z]{2,}/i,
			/\(v0 test\)/i,
		]
		for (const pattern of forbidden) expect(text).not.toMatch(pattern)

		const ownIds = new Set<string>([
			...PACKAGING_COMPLIANCE_ACTOR_IDS,
			...PACKAGING_COMPLIANCE_TRIGGER_IDS,
			...PACKAGING_COMPLIANCE_SKILL_IDS,
		])
		const foreignIds = (
			text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []
		)
			.filter((id) => id !== '00000000-0000-0000-0000-000000000000')
			.filter((id) => !ownIds.has(id))
		expect(foreignIds).toEqual([])

		for (const id of PACKAGING_COMPLIANCE_ACTOR_IDS) {
			expect(JSON.stringify(getActorData(id).tools)).not.toContain('mcpServers')
		}
	})

	it('says flow, not loop, in the text a person reads', () => {
		const texts = [
			PACKAGING_COMPLIANCE_LOOP.body,
			PACKAGING_COMPLIANCE_LOOP.description,
			...PACKAGING_COMPLIANCE_ACTOR_IDS.map((id) => {
				const a = getActorData(id)
				return `${a.name} ${a.description} ${a.systemPrompt}`
			}),
			...PACKAGING_COMPLIANCE_TRIGGER_IDS.map((id) => getTriggerData(id).actionPrompt ?? ''),
		]
		// Tool and object type names (list_loops, in_loop) are one word, so they do not match.
		for (const text of texts) expect(text).not.toMatch(/\b[Ll]oops?\b/)
	})
})
