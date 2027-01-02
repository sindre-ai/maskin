import { PROTECTION_IDS, type ProtectionId, decideByDate } from '@mandat/api'
import type { Database } from '@maskin/db'
import { accessProtections, sessions, workspaces } from '@maskin/db/schema'
import { and, eq, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { createApiError } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { logger } from '../lib/logger'
import {
	CANCEL_WINDOW_CHOICES,
	SEND_CAP_CHOICES,
	SPEND_CAP_CHOICES,
	loadActivityToday,
	setAgentLimits,
} from '../lib/mandates/agent-limits'
import {
	applyDayOneProtections,
	isDayOneLocked,
	loadProtectionModes,
	resumeAgent,
	seedShadowProtections,
	setProtectionMode,
	stopAgent,
	wouldHaveStoppedCounts,
} from '../lib/mandates/resolver'
import { isWorkspaceHumanAdminOrOwner, isWorkspaceMember } from '../lib/workspace-auth'
import type { SessionManager } from '../services/session-manager'

type Env = {
	Variables: {
		db: Database
		actorId: string
		sessionManager?: SessionManager
	}
}

/**
 * Pause and Resume of one agent, Stop and Resume of the whole workspace, and the switches of the new
 * protections. Person only: an agent can neither pause another agent nor switch a protection off.
 * Neither changes a grant, so Resume restores the earlier rungs. A Pause of one agent holds what
 * leaves the company or changes things, and the agent keeps running and reading: its sessions are
 * not stopped, and it still uses tokens. A Stop of the whole workspace also stops every running
 * session through the existing stop-session path, as it was built.
 *
 * Not the agent Pause of a chat or a run (routes/sessions.ts), which stops the agent from running.
 */
const app = new Hono<Env>()

const stopSchema = z.object({
	/** The agent to stop or resume. Left out: the whole workspace. */
	agent_id: z.string().uuid().nullable().optional(),
})

async function personOnly(
	c: import('hono').Context<Env>,
): Promise<{ db: Database; workspaceId: string; actorId: string } | Response> {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId)
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	const actorId = c.get('actorId')
	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId))) {
		return c.json(
			createApiError('FORBIDDEN', 'Only a human admin or owner can stop or resume an agent.'),
			403,
		)
	}
	return { db, workspaceId, actorId }
}

app.post('/stop', async (c) => {
	const who = await personOnly(c)
	if (who instanceof Response) return who
	const parsed = stopSchema.safeParse(await c.req.json().catch(() => ({})))
	if (!parsed.success)
		return c.json(createApiError('BAD_REQUEST', 'Send an agent id or nothing.'), 400)
	const agentId = parsed.data.agent_id ?? null
	const stop = await stopAgent(who.db, {
		workspaceId: who.workspaceId,
		agentId,
		stoppedBy: who.actorId,
	})
	// Only the Stop of the whole workspace stops running sessions, through the existing stop-session
	// path. A Pause of one agent leaves its sessions running: they are held, not ended. A session
	// that cannot be stopped is named, not hidden: the stop itself already holds every write.
	const sessionManager = c.get('sessionManager')
	const failed: string[] = []
	if (sessionManager && agentId === null) {
		const running = await who.db
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					eq(sessions.workspaceId, who.workspaceId),
					inArray(sessions.status, ['pending', 'starting', 'running']),
				),
			)
		for (const s of running) {
			try {
				await sessionManager.stopSession(s.id)
			} catch (err) {
				failed.push(s.id)
				logger.warn('Could not stop a session of a stopped agent', {
					workspaceId: who.workspaceId,
					error: err instanceof Error ? err.name : 'unknown',
				})
			}
		}
	}
	return c.json({
		stopped: true,
		stop_id: stop.stopId,
		already_stopped: stop.alreadyStopped,
		failed,
	})
})

app.post('/resume', async (c) => {
	const who = await personOnly(c)
	if (who instanceof Response) return who
	const parsed = stopSchema.safeParse(await c.req.json().catch(() => ({})))
	if (!parsed.success)
		return c.json(createApiError('BAD_REQUEST', 'Send an agent id or nothing.'), 400)
	const agentId = parsed.data.agent_id ?? null
	const result = await resumeAgent(who.db, {
		workspaceId: who.workspaceId,
		agentId,
		resumedBy: who.actorId,
	})
	return c.json({ resumed: result.resumed })
})

const protectionSchema = z.object({
	protection: z.enum(PROTECTION_IDS),
	mode: z.enum(['shadow', 'on']),
})

/** What a switch flip tells analytics: counts and ids only, never a name or text. */
function reportSwitch(
	actorId: string,
	workspaceId: string,
	protection: string,
	oldMode: string | null,
	newMode: string,
) {
	void capturePosthogEvent('grant_changed', actorId, {
		workspace_id: workspaceId,
		capability: `protection:${protection}`,
		old_rung: oldMode,
		new_rung: newMode,
	})
}

/** The switches: for each protection, its mode, its decide-by date and the 30-day count. */
app.get('/protections', async (c) => {
	const who = await personOnly(c)
	if (who instanceof Response) return who
	const [workspace] = await who.db
		.select({ createdAt: workspaces.createdAt })
		.from(workspaces)
		.where(eq(workspaces.id, who.workspaceId))
		.limit(1)
	await seedShadowProtections(who.db, {
		workspaceId: who.workspaceId,
		startedAt: workspace?.createdAt ?? new Date(),
	})
	const counts = await wouldHaveStoppedCounts(who.db, who.workspaceId)
	await applyDayOneProtections(who.db, { workspaceId: who.workspaceId, counts })
	const rows = await who.db
		.select()
		.from(accessProtections)
		.where(eq(accessProtections.workspaceId, who.workspaceId))
	const byId = new Map(rows.map((r) => [r.protection, r]))
	return c.json({
		protections: PROTECTION_IDS.map((id: ProtectionId) => {
			const row = byId.get(id)
			const mode = id === 'stopped' ? 'on' : (row?.mode ?? 'shadow')
			return {
				protection: id,
				mode,
				shadow_started_at: row?.shadowStartedAt ?? null,
				decide_by: row ? row.decideBy : null,
				would_have_stopped_30_days: counts[id] ?? 0,
				// Who last set it and when, so a switch back to counting only is noted. Null: never set by a person.
				set_by: row?.setBy ?? null,
				set_at: row?.setBy ? row.setAt : null,
				// On from day one, or Stop itself: nothing to switch back.
				locked: id === 'stopped' || (row ? isDayOneLocked(row) : false),
			}
		}),
	})
})

app.put('/protections', async (c) => {
	const who = await personOnly(c)
	if (who instanceof Response) return who
	const parsed = protectionSchema.safeParse(await c.req.json().catch(() => null))
	if (!parsed.success) {
		return c.json(createApiError('BAD_REQUEST', 'Send a protection and a mode.'), 400)
	}
	if (parsed.data.protection === 'stopped') {
		return c.json(
			createApiError('BAD_REQUEST', 'Stop is a person’s own command, it has no switch.'),
			400,
		)
	}
	const [current] = await who.db
		.select()
		.from(accessProtections)
		.where(
			and(
				eq(accessProtections.workspaceId, who.workspaceId),
				eq(accessProtections.protection, parsed.data.protection),
			),
		)
		.limit(1)
	if (current && isDayOneLocked(current) && parsed.data.mode === 'shadow') {
		return c.json(
			createApiError('BAD_REQUEST', 'This protection is on from day one and has no switch back.'),
			400,
		)
	}
	const before = await setProtectionMode(who.db, {
		workspaceId: who.workspaceId,
		protection: parsed.data.protection,
		mode: parsed.data.mode,
		setBy: who.actorId,
	})
	if (before !== parsed.data.mode) {
		reportSwitch(who.actorId, who.workspaceId, parsed.data.protection, before, parsed.data.mode)
	}
	return c.json({ ok: true, decide_by_if_new: decideByDate(new Date()) })
})

/** Turn all on: every protection that is still counting only goes on, in one tap. */
app.post('/protections/turn-all-on', async (c) => {
	const who = await personOnly(c)
	if (who instanceof Response) return who
	const turned: string[] = []
	const modes = await loadProtectionModes(who.db, who.workspaceId)
	for (const protection of PROTECTION_IDS) {
		// A protection already on is left alone, so one that is on from day one keeps its note.
		if (protection === 'stopped' || modes[protection] === 'on') continue
		const before = await setProtectionMode(who.db, {
			workspaceId: who.workspaceId,
			protection,
			mode: 'on',
			setBy: who.actorId,
		})
		if (before !== 'on') {
			turned.push(protection)
			reportSwitch(who.actorId, who.workspaceId, protection, before, 'on')
		}
	}
	return c.json({ ok: true, turned_on: turned.length })
})

const choice = <T extends readonly number[]>(values: T) =>
	z.number().refine((n): n is T[number] => values.includes(n), 'Pick one of the offered values')

const limitsSchema = z.object({
	send_cap: choice(SEND_CAP_CHOICES).nullable().optional(),
	spend_cap: z
		.union([choice(SPEND_CAP_CHOICES), z.literal('none')])
		.nullable()
		.optional(),
	cancel_window_minutes: choice(CANCEL_WINDOW_CHOICES).nullable().optional(),
})

/** Whether an agent belongs to this workspace. The ids in the path are never trusted on their own. */
async function agentInWorkspace(db: Database, agentId: string, workspaceId: string) {
	return (
		z.string().uuid().safeParse(agentId).success &&
		(await isWorkspaceMember(db, agentId, workspaceId))
	)
}

/**
 * Activity today for one agent: the counts against its daily caps, what waits to go out (each with
 * a Cancel while it waits) and what was counted. Any member of the workspace may read it. Ids,
 * kinds and counts only, never message text.
 */
app.get('/agents/:agentId/activity-today', async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	if (!(await isWorkspaceMember(db, c.get('actorId'), workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	const agentId = c.req.param('agentId')
	if (!(await agentInWorkspace(db, agentId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Agent not found'), 404)
	}
	return c.json(await loadActivityToday(db, { workspaceId, agentId }))
})

/**
 * The limits of one agent: send cap 10, 20 or 50, spend cap 500, 2000 or none, cancel window 1, 5 or
 * 15 minutes. Person only. A field left out stays as it is, null puts it back to its default.
 */
app.put('/agents/:agentId/limits', async (c) => {
	const who = await personOnly(c)
	if (who instanceof Response) return who
	const agentId = c.req.param('agentId')
	if (!(await agentInWorkspace(who.db, agentId, who.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Agent not found'), 404)
	}
	const parsed = limitsSchema.safeParse(await c.req.json().catch(() => null))
	if (!parsed.success) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				'Send a send cap of 10, 20 or 50, a spend cap of 500, 2000 or none, or a cancel window of 1, 5 or 15 minutes.',
			),
			400,
		)
	}
	await setAgentLimits(who.db, {
		workspaceId: who.workspaceId,
		agentId,
		setBy: who.actorId,
		limits: parsed.data,
	})
	await recordEvent(who.db, {
		workspaceId: who.workspaceId,
		actorId: who.actorId,
		action: 'agent_limits_set',
		entityType: 'actor',
		entityId: agentId,
		data: { limits: parsed.data },
	})
	return c.json(await loadActivityToday(who.db, { workspaceId: who.workspaceId, agentId }))
})

export default app
