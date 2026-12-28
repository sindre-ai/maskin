// Checks the marketplace flow templates: every object type a template works on has close
// statuses, and every skill a template's prompts name is shipped or seeded. Exits 1 and prints one
// line per problem when a check fails. The same check runs as a unit test in CI.
//
// Run: pnpm loops:lint

import { INTEGRATION_SKILLS } from '@maskin/shared'
import { lintMarketplaceLoops } from '../src/lib/marketplace-loops/loops-lint'
import { MARKETPLACE_SEED_CONFIGS } from '../src/lib/marketplace-loops/seed-configs'

const problems = lintMarketplaceLoops({
	configs: MARKETPLACE_SEED_CONFIGS,
	platformSkillNames: new Set(INTEGRATION_SKILLS.map((s) => s.name)),
})

if (problems.length > 0) {
	for (const problem of problems) console.error(problem)
	console.error(`${problems.length} problem(s) in ${MARKETPLACE_SEED_CONFIGS.length} templates.`)
	process.exit(1)
}
console.log(`${MARKETPLACE_SEED_CONFIGS.length} templates pass.`)
