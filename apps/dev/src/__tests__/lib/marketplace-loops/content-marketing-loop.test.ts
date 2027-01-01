import { describe, expect, it } from 'vitest'
import {
	CONTENT_MARKETING_ACTOR_IDS,
	CONTENT_MARKETING_CONTENT_EXTENSION,
	CONTENT_MARKETING_LOOP,
	CONTENT_MARKETING_SKILL_IDS,
	CONTENT_MARKETING_TRIGGER_IDS,
	CONTENT_MARKETING_VIEW_IDS,
} from '../../../lib/marketplace-loops/content-marketing-loop'
import {
	getActorData,
	getSkillData,
	getTriggerData,
	getViewData,
} from '../../../lib/marketplace-loops/loop-data'
import { loopSettingsSchema } from '../../../lib/marketplace-loops/loop-settings'
import { LOOP_ID_TOKEN } from '../../../lib/marketplace-loops/view-snapshot'

// Names of the page's own script helpers carry the product name; the text a person reads does not.
function viewText(id: string) {
	const v = getViewData(id)
	return `${v.name} ${v.html
		.replace(/maskin[-.:](sources|query|open|propose|refresh)/g, '')
		.replaceAll(LOOP_ID_TOKEN, '')}`
}

// House skills are copies of the ones other bundles and every fresh workspace already carry. They
// name roles that do not ship here and talk about flows in general, so they get the checks that
// matter for leaking (ids, people, company, dates), not the wording checks the rest gets.
const HOUSE_SKILLS = [
	'ask-an-agent-first',
	'drive-to-outcome',
	'maskin-way-of-working',
	'onboarding-checklist-on-install',
	'plain-english-voice',
	'results-view-refresh',
]

function houseSkillTexts() {
	return CONTENT_MARKETING_SKILL_IDS.map(getSkillData)
		.filter((s) => HOUSE_SKILLS.includes(s.name ?? ''))
		.map((s) => `${s.name} ${s.description} ${s.content}`)
}

function publishedTexts() {
	return [
		CONTENT_MARKETING_LOOP.name,
		CONTENT_MARKETING_LOOP.body,
		CONTENT_MARKETING_LOOP.settings.entryCondition,
		CONTENT_MARKETING_LOOP.settings.closeCondition,
		...(CONTENT_MARKETING_LOOP.settings.targets ?? []).map((t) => `${t.label} ${t.source}`),
		...(CONTENT_MARKETING_LOOP.settings.checklist?.items ?? []).map((i) => `${i.title} ${i.body}`),
		CONTENT_MARKETING_LOOP.settings.checklist?.title ?? '',
		CONTENT_MARKETING_LOOP.settings.checklist?.body ?? '',
		JSON.stringify(CONTENT_MARKETING_CONTENT_EXTENSION),
		...CONTENT_MARKETING_ACTOR_IDS.map((id) => {
			const a = getActorData(id)
			return `${a.name} ${a.description} ${a.systemPrompt}`
		}),
		...CONTENT_MARKETING_TRIGGER_IDS.map((id) => {
			const t = getTriggerData(id)
			return `${t.name} ${t.actionPrompt}`
		}),
		...CONTENT_MARKETING_SKILL_IDS.map(getSkillData)
			.filter((s) => !HOUSE_SKILLS.includes(s.name ?? ''))
			.map((s) => `${s.name} ${s.description} ${s.content}`),
		...CONTENT_MARKETING_VIEW_IDS.map(viewText),
	]
}

describe('Content Marketing Flow definition', () => {
	it('uses the correct slug and metadata', () => {
		expect(CONTENT_MARKETING_LOOP.slug).toBe('content-marketing-loop')
		expect(CONTENT_MARKETING_LOOP.name).toBe('Content Marketing Flow')
		expect(CONTENT_MARKETING_LOOP.useCase).toBe('Marketing')
		expect(CONTENT_MARKETING_LOOP.version).toBe('1.0.3')
		expect(CONTENT_MARKETING_LOOP.body.length).toBeGreaterThan(0)
	})

	it('ships four agents, ten triggers, eight skills and three views, no duplicates', () => {
		expect(CONTENT_MARKETING_ACTOR_IDS.map((id) => getActorData(id).name)).toEqual([
			'Social Content Lead',
			'Content Researcher',
			'Content Editor',
			'Social Content Creator',
		])
		expect(CONTENT_MARKETING_TRIGGER_IDS.length).toBe(10)
		expect(CONTENT_MARKETING_SKILL_IDS.length).toBe(8)
		expect(CONTENT_MARKETING_VIEW_IDS.length).toBe(3)
		expect(new Set(CONTENT_MARKETING_ACTOR_IDS).size).toBe(4)
		expect(new Set(CONTENT_MARKETING_TRIGGER_IDS).size).toBe(10)
		expect(new Set(CONTENT_MARKETING_SKILL_IDS).size).toBe(8)
	})

	it('ships entry condition, close condition, tags, the content type, a checklist and one owner-less target', () => {
		const settings = loopSettingsSchema.parse(CONTENT_MARKETING_LOOP.settings)
		expect(settings.entryCondition).toMatch(/metadata\.flow = social_post/)
		expect(settings.closeCondition).toMatch(/7 day numbers read/)
		expect(settings.tags).toEqual(['Marketing'])
		expect(settings.targets?.map((t) => t.label)).toEqual(['Posts live'])
		expect(settings.targets?.[0]).not.toHaveProperty('ownerActorId')
		expect(settings.extensions?.map((e) => e.objectTypes.map((t) => t.type))).toEqual([['content']])
		expect(settings.checklist?.items.length).toBe(5)
		expect(settings.checklist?.driverSourceItemId).toBe(CONTENT_MARKETING_ACTOR_IDS[0])
	})

	it('does not send Facebook through a saved login in the checklist or the flow body', () => {
		const channels = CONTENT_MARKETING_LOOP.settings.checklist?.items.find(
			(i) => i.title === 'Connect the posting channels',
		)
		expect(channels?.body).toMatch(/Facebook is not posted through a saved login/)
		expect(channels?.body).toMatch(/handed to the account owner/)
		expect(channels?.body).not.toMatch(/Instagram and Facebook through a saved login/)
		expect(CONTENT_MARKETING_LOOP.body).not.toMatch(/Instagram and Facebook\)/)
	})

	it('ships the content type with every status and field the prompts use', () => {
		const type = CONTENT_MARKETING_CONTENT_EXTENSION.objectTypes[0]
		expect(type?.statuses).toEqual([
			'new',
			'planning',
			'in_progress',
			'in_review',
			'approved',
			'published',
			'live',
			'archived',
		])
		const fields = new Map((type?.fields ?? []).map((f) => [f.name, f]))
		for (const name of [
			'flow',
			'platform',
			'account',
			'content_type',
			'scheduled_date',
			'post_time',
			'post_url',
			'live_at',
			'impressions',
			'clicks',
			'engagement_7d',
			'read_2d_at',
			'read_7d_at',
			'learning',
		]) {
			expect(fields.has(name)).toBe(true)
		}
		// Accounts are named by the installer, so the field is free text, not a list of our own.
		expect(fields.get('account')?.type).toBe('text')
		expect(fields.get('content_type')?.values).toEqual([
			'linkedin_post',
			'youtube_video',
			'instagram_post',
			'facebook_post',
		])
		// Every field a prompt writes is defined above.
		const prompts = CONTENT_MARKETING_TRIGGER_IDS.map((id) => getTriggerData(id).actionPrompt).join(
			' ',
		)
		for (const written of prompts.match(/metadata\.[a-z_0-9]+/g) ?? []) {
			const field = written.replace('metadata.', '')
			if (field === 'flow' || fields.has(field)) continue
			expect(['ship_attempt_at', 'kind']).toContain(field)
		}
	})

	it('has the ten triggers, each on the right agent, with the schedules in UTC', () => {
		const rows = CONTENT_MARKETING_TRIGGER_IDS.map((id) => {
			const t = getTriggerData(id)
			return [t.name, getActorData(t.targetActorId).name, t.type] as const
		})
		expect(rows).toEqual([
			['Monday weekly briefing (07:30 UTC)', 'Social Content Lead', 'cron'],
			['Monday turn ideas into post proposals (07:45 UTC)', 'Social Content Lead', 'cron'],
			['Monday pick posts for next week (08:30 UTC)', 'Social Content Lead', 'cron'],
			['Split a planned post into tasks', 'Social Content Lead', 'event'],
			['Measure live posts (weekdays 09:00 UTC)', 'Social Content Lead', 'cron'],
			['Sunday find post ideas (08:00 UTC)', 'Content Researcher', 'cron'],
			['Check a finished post task', 'Content Editor', 'event'],
			['Approve a finished post', 'Content Editor', 'event'],
			[
				'Publish posts due today (07:05, 09:05, 10:05 and 11:05 UTC)',
				'Social Content Creator',
				'cron',
			],
			['Remove an archived post from the flow', 'Social Content Creator', 'event'],
		])
		for (const id of CONTENT_MARKETING_TRIGGER_IDS) expect(getTriggerData(id).enabled).toBe(true)
	})

	it('keeps the event triggers on social posts only', () => {
		for (const id of CONTENT_MARKETING_TRIGGER_IDS) {
			const t = getTriggerData(id)
			if (t.type !== 'event') continue
			const config = t.config as { filter: Record<string, string>; entity_type: string }
			expect(config.filter['metadata.flow']).toBe('social_post')
			expect(['content', 'task']).toContain(config.entity_type)
		}
	})

	it('wires every trigger to a shipped agent and every skill to shipped agents only', () => {
		const actorIds = new Set<string>(CONTENT_MARKETING_ACTOR_IDS)
		for (const id of CONTENT_MARKETING_TRIGGER_IDS) {
			expect(actorIds.has(getTriggerData(id).targetActorId)).toBe(true)
		}
		for (const id of CONTENT_MARKETING_SKILL_IDS) {
			const attached = getSkillData(id).attachedActorIds
			expect(attached.length).toBeGreaterThan(0)
			for (const actorId of attached) expect(actorIds.has(actorId)).toBe(true)
		}
	})

	it('ships the two flow skills on every agent and the house skills it needs', () => {
		const byName = new Map(CONTENT_MARKETING_SKILL_IDS.map((id) => [getSkillData(id).name, id]))
		expect([...byName.keys()].sort()).toEqual([
			'ask-an-agent-first',
			'drive-to-outcome',
			'maskin-way-of-working',
			'onboarding-checklist-on-install',
			'plain-english-voice',
			'results-view-refresh',
			'social-content-process',
			'social-post-craft',
		])
		for (const name of ['social-content-process', 'social-post-craft']) {
			const skill = getSkillData(byName.get(name) as string)
			expect(skill.content).toContain(`name: ${name}`)
			expect(skill.attachedActorIds.length).toBeGreaterThan(0)
		}
	})

	it('finds the flow by its shipped name in every prompt that looks it up', () => {
		const name = CONTENT_MARKETING_LOOP.name
		for (const id of CONTENT_MARKETING_TRIGGER_IDS) {
			const prompt = getTriggerData(id).actionPrompt ?? ''
			if (prompt.includes('list_loops')) expect(prompt).toContain(`the flow named ${name}`)
		}
		for (const id of CONTENT_MARKETING_ACTOR_IDS) {
			expect(getActorData(id).systemPrompt).toContain('Content Marketing Flow')
		}
		const process = CONTENT_MARKETING_SKILL_IDS.map(getSkillData).find(
			(s) => s.name === 'social-content-process',
		)
		expect(process?.content).toContain(`the flow named ${name}`)
	})

	it('keeps every post move in the process the prompts rely on', () => {
		const prompts = Object.fromEntries(
			CONTENT_MARKETING_TRIGGER_IDS.map((id) => {
				const t = getTriggerData(id)
				return [t.name, t.actionPrompt ?? '']
			}),
		)
		expect(prompts['Approve a finished post']).toMatch(/AND the same platform/)
		expect(prompts['Approve a finished post']).toMatch(/You never change the date yourself/)
		expect(prompts['Monday pick posts for next week (08:30 UTC)']).toMatch(
			/at most one post per day per account per platform/i,
		)
		const publish = prompts['Publish posts due today (07:05, 09:05, 10:05 and 11:05 UTC)'] ?? ''
		expect(publish).toMatch(/Post by hand/)
		expect(publish).toMatch(/Never edit the text, never post twice/)
		const measure = prompts['Measure live posts (weekdays 09:00 UTC)'] ?? ''
		expect(measure).toContain('Posts live')
		expect(measure).toMatch(/delete_relationship/)
		expect(prompts['Monday weekly briefing (07:30 UTC)']).toMatch(/results-data/)
	})

	it('keeps the published text free of workspace-specific names, ids, channels, dates and counts', () => {
		for (const text of publishedTexts()) {
			expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)
			expect(text).not.toMatch(/—|–|assum/i)
			expect(text).not.toMatch(/`/)
			// people, company and sibling brands (the product name is only allowed in a skill name)
			expect(text).not.toMatch(/maskin(?!-way-of-working)|vaerksted|skjald|meshfirm/i)
			expect(text).not.toMatch(/sebastian|sebk|magnus|krumhausen|\bSeb\b/i)
			// the source workspace's agents, accounts, language, tools and sibling flows
			expect(text).not.toMatch(
				/\b(CTO|CCO|CPO|Chief of Staff|Design Studio|Copywriter|Video Producer|Prospector|Strategist|Sales Coach)\b|(?<!Social )\bContent Lead\b|\bposthog\b|\bubersuggest\b/i,
			)
			expect(text).not.toMatch(
				/sebk_personal|magnus_personal|maskin_page|maskin_youtube|Danish|Nordic|SEO/,
			)
			expect(text).not.toMatch(/@[a-z0-9-]+\.(io|com|dk)\b|\bhttps?:\/\/(?!www\.w3\.org)/i)
			expect(text).not.toMatch(
				/#[a-z][a-z0-9-]+-(maskin|app|feedback)|\bC0[A-Z0-9]{8,}\b|\bU0[A-Z0-9]{7,}\b/,
			)
			// dates, years, months and counts
			expect(text).not.toMatch(/\b20[2-3]\d\b/)
			expect(text).not.toMatch(
				/\b\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/i,
			)
			// the value proposition line is never used, and approval is not what the text sells
			expect(text).not.toMatch(/agents do the work, you approve|you approve/i)
		}
	})

	it('keeps the house skill copies free of ids, people, company text and dates', () => {
		for (const text of houseSkillTexts()) {
			expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)
			expect(text).not.toMatch(/—|–|`/)
			expect(text).not.toMatch(/maskin(?!-way-of-working)|vaerksted|skjald|meshfirm/i)
			expect(text).not.toMatch(/sebastian|sebk|magnus|krumhausen/i)
			expect(text).not.toMatch(/\b20[2-3]\d\b/)
			expect(text).not.toMatch(
				/\b\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/i,
			)
		}
	})

	it('says flow, not loop, in the text a person reads', () => {
		// Tool and object type names (list_loops, in_loop) are one word, so they do not match.
		for (const text of publishedTexts()) expect(text).not.toMatch(/\b[Ll]oops?\b/)
	})

	it('keeps tool access free of connected servers', () => {
		for (const id of CONTENT_MARKETING_ACTOR_IDS) {
			expect(JSON.stringify(getActorData(id).tools)).not.toContain('mcpServers')
		}
	})

	it('ships the tabs in order: Calendar, Ideas, Results', () => {
		expect(CONTENT_MARKETING_VIEW_IDS.map((id) => getViewData(id).name)).toEqual([
			'Calendar',
			'Ideas',
			'Results',
		])
		expect(CONTENT_MARKETING_VIEW_IDS.map((id) => getViewData(id).position)).toEqual([0, 1, 2])
	})

	it('ships Calendar and Ideas as live lists of content that start empty', () => {
		for (const name of ['Calendar', 'Ideas']) {
			const view = CONTENT_MARKETING_VIEW_IDS.map(getViewData).find((v) => v.name === name)
			expect(view?.html).toContain('"type":"content"')
			expect(view?.html).toContain('maskin.query')
			// no account list of our own: the page builds its filters from the rows it reads
			expect(view?.html).not.toMatch(/_personal|_page|_youtube/)
		}
	})

	it('ships Results as a starter page scoped to this flow with every list empty', () => {
		const view = CONTENT_MARKETING_VIEW_IDS.map(getViewData).find((v) => v.name === 'Results')
		expect(view?.html).toContain(`"scope": "${LOOP_ID_TOKEN}"`)
		const data = /<script id="results-data" type="application\/json">([\s\S]*?)<\/script>/.exec(
			view?.html ?? '',
		)?.[1]
		expect(data).toBeTruthy()
		const parsed = JSON.parse(data as string)
		expect(parsed.items).toEqual([])
		expect(parsed.monitor).toEqual([])
		expect(parsed.recent).toEqual([])
		expect(parsed.considered).toMatch(/^0 posts read/)
	})

	it('carries no id other than its own in the views', () => {
		const ownIds = new Set<string>(CONTENT_MARKETING_VIEW_IDS)
		for (const id of CONTENT_MARKETING_VIEW_IDS) {
			const found =
				getViewData(id).html.match(
					/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
				) ?? []
			for (const f of found) expect(ownIds.has(f)).toBe(true)
		}
	})
})
