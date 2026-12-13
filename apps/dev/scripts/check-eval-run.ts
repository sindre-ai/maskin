// Builds the replay set from past approvals, edits and rejections, judges the cases the checker
// has not looked at yet (up to the daily cap per kind), and prints per kind: cases, agreement,
// false passes, false blocks, and the false pass rate against the bar. Exits 2 when a scored
// kind misses the bar, so a pipeline can refuse to move that row.
//
// Run:
//   DATABASE_URL=... WORKSPACE_ID=<uuid> [SINCE_DAYS=90] [JUDGE=1] [DAILY_CAP=40] \
//     pnpm --filter @maskin/dev exec tsx scripts/check-eval-run.ts
//
// JUDGE=1 spends model calls through the workspace's own checker route (lib/outcome-checker.ts),
// at most DAILY_CAP per kind per day. Without it the run only builds the set and reports what is
// already judged. Prints counts and rates only, never message text.

import { createDb } from '@maskin/db'
import { checkEvalCases } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { buildPastDraftCases } from '../src/lib/check/draft-history'
import { judgePendingCases } from '../src/lib/check/judge'
import { type EvalCase, barDecision, formatReport, scoreByKind } from '../src/lib/check/scoring'
import { callCheckerModel } from '../src/lib/outcome-checker'

const databaseUrl = process.env.DATABASE_URL
const workspaceId = process.env.WORKSPACE_ID
if (!databaseUrl || !workspaceId) {
	console.error('DATABASE_URL and WORKSPACE_ID are required')
	process.exit(1)
}
const sinceDays = Number(process.env.SINCE_DAYS ?? 90)
const cap = process.env.DAILY_CAP ? Number(process.env.DAILY_CAP) : undefined

const db = createDb(databaseUrl)

const added = await buildPastDraftCases(db, {
	workspaceId,
	since: new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000),
})
console.log(`Added ${added} past cases from the last ${sinceDays} days.`)

if (process.env.JUDGE === '1') {
	const { judged, skippedForCap } = await judgePendingCases(db, {
		workspaceId,
		checker: callCheckerModel(db),
		cap,
	})
	console.log(`Judged ${judged} cases; ${skippedForCap} stored as over the daily cap.`)
}

const rows = await db
	.select()
	.from(checkEvalCases)
	.where(eq(checkEvalCases.workspaceId, workspaceId))
const cases: EvalCase[] = rows.map((r) => ({
	kind: r.kind,
	source: r.source as EvalCase['source'],
	personVerdict: r.personVerdict as EvalCase['personVerdict'],
	meaningChanged: r.meaningChanged,
	checkerVerdict: r.checkerVerdict as EvalCase['checkerVerdict'],
}))
const scores = scoreByKind(cases)
console.log(formatReport(scores))

const missed = scores.filter((s) => s.scored && !barDecision(s).allowed)
if (missed.length > 0) {
	console.error(`Over the bar or unjudged: ${missed.map((s) => s.kind).join(', ')}`)
	process.exit(2)
}
process.exit(0)
