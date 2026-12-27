import { INTEGRATION_SKILLS } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import {
	lintMarketplaceLoops,
	referencedSkillNames,
} from '../../../lib/marketplace-loops/loops-lint'
import { MARKETPLACE_SEED_CONFIGS } from '../../../lib/marketplace-loops/seed-configs'

const platformSkillNames = new Set(INTEGRATION_SKILLS.map((s) => s.name))
const bySlug = (slug: string) => {
	const config = MARKETPLACE_SEED_CONFIGS.find((c) => c.loop.slug === slug)
	if (!config) throw new Error(`no template ${slug}`)
	return config
}

describe('referencedSkillNames', () => {
	it('finds a skill named before or after the word skill', () => {
		expect(
			referencedSkillNames(
				'Load the **merge-gate** skill, run the drive-to-outcome skill, see skill named foo-bar.',
			).sort(),
		).toEqual(['drive-to-outcome', 'foo-bar', 'merge-gate'])
	})

	it('ignores plain hyphenated words', () => {
		expect(referencedSkillNames('A follow-up task with a read-only check.')).toEqual([])
	})
})

describe('lintMarketplaceLoops', () => {
	it('passes on every template on main', () => {
		expect(lintMarketplaceLoops({ configs: MARKETPLACE_SEED_CONFIGS, platformSkillNames })).toEqual(
			[],
		)
	})

	it('fails a template whose own type has no close statuses', () => {
		const wiki = bySlug('knowledge-wiki-loop')
		const stripped = {
			...wiki,
			loop: { ...wiki.loop, settings: { ...wiki.loop.settings, closedStatuses: undefined } },
		}
		expect(lintMarketplaceLoops({ configs: [stripped], platformSkillNames })).toEqual([
			expect.stringContaining("object type 'knowledge' has no close statuses"),
		])
	})

	it('fails a template that names a skill it does not ship', () => {
		const meeting = bySlug('meeting-loop')
		const problems = lintMarketplaceLoops({
			configs: [{ ...meeting, skillIds: [] }],
			platformSkillNames,
		})
		expect(problems.some((p) => p.includes("names skill 'meeting-ownership'"))).toBe(true)
	})
})
