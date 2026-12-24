import { PROTECTION_IDS, type ProtectionId, decideByDate } from '@mandat/api'
import type { Database } from '@maskin/db'
import { accessProtections, sessions, workspaces } from '@maskin/db/schema'
import { and, eq, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { createApiError } from '../lib/errors'
import { logger } from '../lib/logger'
import {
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
 * Stop and Resume, and the switches of the new protections. Person only: an agent can neither
 * stop another agent nor switch a protection off. Stop leaves every grant as it is, so Resume
 * restores the earlier rungs; it also stops the agent's running sessions through the existing
 * stop-session path.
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
	// Running sessions of the stopped agents stop through the existing stop-session path. A session
	// that cannot be stopped is named, not hidden: the stop itself already holds every write.
	const sessionManager = c.get('sessionManager')
	const failed: string[] = []
	if (sessionManager) {
		const running = await who.db
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					eq(sessions.workspaceId, who.workspaceId),
					inArray(sessions.status, ['pending', 'starting', 'running']),
					...(agentId ? [eq(sessions.actorId, agentId)] : []),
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
	const rows = await who.db
		.select()
		.from(accessProtections)
		.where(eq(accessProtections.workspaceId, who.workspaceId))
	const counts = await wouldHaveStoppedCounts(who.db, who.workspaceId)
	const byId = new Map(rows.map((r) => [r.protection, r]))
	return c.json({
		protections: PROTECTION_IDS.map((id: ProtectionId) => {
			const row = byId.get(id)
			return {
				protection: id,
				mode: id === 'stopped' ? 'on' : (row?.mode ?? 'shadow'),
				shadow_started_at: row?.shadowStartedAt ?? null,
				decide_by: row ? row.decideBy : null,
				would_have_stopped_30_days: counts[id] ?? 0,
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
	await setProtectionMode(who.db, {
		workspaceId: who.workspaceId,
		protection: parsed.data.protection,
		mode: parsed.data.mode,
		setBy: who.actorId,
	})
	return c.json({ ok: true, decide_by_if_new: decideByDate(new Date()) })
})

export default app
