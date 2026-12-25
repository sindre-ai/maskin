import type { Database } from '@maskin/db'
import { installedLoops, sessions, triggers, workspaceMembers, workspaces } from '@maskin/db/schema'
import { workspaceSettingsSchema } from '@maskin/shared'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { isInternalWorkspace, isTeamActor } from './analytics/team-member'
import { sessionUsageCents } from './llm-routing'
import type { WorkspaceSettings } from './types'

// Bet "New owners never form a weekly habit". For a new outside workspace's first 14 days, the
// scheduled runs of its first flow are not stopped by the sign-up card step and are not skipped as
// idle, inside a spend ceiling. Every other workspace, and every other trigger, keeps the rules as
// they were. Both rules are cost and sign-up guards, so this opens them only for one trigger group
// and one window, and closes again when the window ends or the ceiling is reached.

export const FIRST_ROUTINE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000

/** Spend ceiling for the first flow's scheduled runs: 4 dollars per workspace over the window. */
export const FIRST_ROUTINE_CEILING_CENTS = 400

/**
 * open: the rules are relaxed for this run.
 * ceiling_reached: still inside the window, but the routine has spent its ceiling. Stop it.
 * closed: not a first-routine run, so the usual rules apply.
 */
export type FirstRoutineWindow = 'open' | 'ceiling_reached' | 'closed'

export interface FirstRoutineFacts {
	ageMs: number
	plan: string
	/** Not one of ours: not on the internal list and no team member in it. */
	outside: boolean
	/** The trigger belongs to the workspace's first installed flow. */
	isFirstRoutine: boolean
	spentCents: number
}

/** The decision, apart from the reads, so every branch can be tested without a database. */
export function decideFirstRoutineWindow(facts: FirstRoutineFacts): FirstRoutineWindow {
	if (facts.ageMs < 0 || facts.ageMs >= FIRST_ROUTINE_WINDOW_MS) return 'closed'
	if (facts.plan !== 'trial') return 'closed'
	if (!facts.outside || !facts.isFirstRoutine) return 'closed'
	return facts.spentCents >= FIRST_ROUTINE_CEILING_CENTS ? 'ceiling_reached' : 'open'
}

async function isTeamWorkspace(db: Database, workspaceId: string): Promise<boolean> {
	const members = await db
		.select({ actorId: workspaceMembers.actorId })
		.from(workspaceMembers)
		.where(eq(workspaceMembers.workspaceId, workspaceId))
		.limit(50)
	for (const member of members) {
		if (await isTeamActor(member.actorId, 'human')) return true
	}
	return false
}

/**
 * Reads where a scheduled run of `triggerId` stands against the first-routine window. Cheap checks
 * (age, plan, internal list) come first, so a workspace past day 14 costs one row read. Throws on a
 * database error: callers fail closed, which is the behaviour before this existed.
 */
export async function readFirstRoutineWindow(
	db: Database,
	params: { workspaceId: string; triggerId: string; now?: Date },
): Promise<FirstRoutineWindow> {
	const { workspaceId, triggerId } = params
	const nowMs = (params.now ?? new Date()).getTime()

	const [ws] = await db
		.select({ createdAt: workspaces.createdAt, settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)
	if (!ws?.createdAt) return 'closed'
	const ageMs = nowMs - ws.createdAt.getTime()
	const billing = workspaceSettingsSchema.partial().safeParse(ws.settings ?? {})
	const plan = billing.success ? (billing.data.billing?.plan ?? 'trial') : 'unreadable'
	// Cheap exits before any further read.
	if (
		decideFirstRoutineWindow({
			ageMs,
			plan,
			outside: true,
			isFirstRoutine: true,
			spentCents: 0,
		}) === 'closed'
	) {
		return 'closed'
	}
	if (isInternalWorkspace(workspaceId)) return 'closed'

	// The first routine: the scheduled triggers of the earliest flow installed here.
	const [firstInstall] = await db
		.select({ id: installedLoops.id })
		.from(installedLoops)
		.where(eq(installedLoops.workspaceId, workspaceId))
		.orderBy(asc(installedLoops.installedAt), asc(installedLoops.id))
		.limit(1)
	if (!firstInstall) return 'closed'
	const routineTriggers = await db
		.select({ id: triggers.id, type: triggers.type })
		.from(triggers)
		.where(
			and(
				eq(triggers.workspaceId, workspaceId),
				sql`${triggers.metadata}->>'installed_loop_id' = ${firstInstall.id}`,
			),
		)
	const isFirstRoutine = routineTriggers.some((t) => t.id === triggerId && t.type === 'cron')
	if (!isFirstRoutine) return 'closed'

	if (await isTeamWorkspace(db, workspaceId)) return 'closed'

	const spent = await db
		.select({
			totalCostUsd: sessions.totalCostUsd,
			inputTokens: sessions.inputTokens,
			outputTokens: sessions.outputTokens,
		})
		.from(sessions)
		.where(
			and(
				eq(sessions.workspaceId, workspaceId),
				inArray(
					sessions.triggerId,
					routineTriggers.map((t) => t.id),
				),
			),
		)
	let spentCents = 0
	for (const row of spent) spentCents += sessionUsageCents(row)

	return decideFirstRoutineWindow({
		ageMs,
		plan,
		outside: true,
		isFirstRoutine: true,
		spentCents: Math.ceil(spentCents),
	})
}

/**
 * Whether the sign-up card step may be skipped for this session start. Only a workspace still
 * waiting for its card, and only a run started by a trigger, ever reads the database; every
 * other start answers false at once.
 */
export async function firstRoutineSkipsCardStep(
	db: Database,
	params: { workspaceId: string; wsSettings: WorkspaceSettings; triggerId?: string | null },
): Promise<boolean> {
	if (!params.triggerId) return false
	if (params.wsSettings.billing?.trial_state !== 'awaiting_card') return false
	try {
		const window = await readFirstRoutineWindow(db, {
			workspaceId: params.workspaceId,
			triggerId: params.triggerId,
		})
		return window === 'open'
	} catch {
		// Cannot tell: keep the card step in force.
		return false
	}
}
