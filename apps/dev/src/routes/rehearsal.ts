import type { Database } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { createApiError } from '../lib/errors'
import {
	type RehearsalVerdict,
	recordRehearsalVerdict,
	rehearsalSummary,
} from '../lib/rehearsal/verdict'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType?: string
		workspaceRole?: string | null
	}
}

const app = new Hono<Env>()

const verdictSchema = z.object({
	decision_event_id: z.number().int().positive(),
	verdict: z.enum(['good', 'edit', 'reject']),
	edited_text: z.string().max(100_000).optional(),
	reason: z.string().max(2_000).optional(),
})

/**
 * POST /api/rehearsal/verdict
 *
 * The owner's one-tap verdict on a rehearsed output: good, edit or reject, with the edited text
 * and an optional reason. It lands in the eval set as a case of source rehearsal, beside the
 * checker's shadow verdict. Only a person who is an owner or admin gives it: an agent may not
 * judge its own rehearsal, and a viewer or plain member cannot judge one either.
 * A good verdict never releases a floor action; nothing here reaches the send gate.
 */
app.post('/verdict', async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	if (c.get('actorType') === 'agent') {
		return c.json(createApiError('FORBIDDEN', 'Only a person can judge a rehearsed run.'), 403)
	}
	const role = c.get('workspaceRole')
	if (role !== 'owner' && role !== 'admin') {
		return c.json(
			createApiError('FORBIDDEN', 'Only an owner or admin judges a rehearsed run.'),
			403,
		)
	}
	const parsed = verdictSchema.safeParse(await c.req.json().catch(() => null))
	if (!parsed.success) {
		return c.json(createApiError('BAD_REQUEST', 'Send a decision event and a verdict.'), 400)
	}
	const body = parsed.data
	if (body.verdict === 'edit' && !body.edited_text?.trim()) {
		return c.json(createApiError('BAD_REQUEST', 'An edit needs the edited text.'), 400)
	}
	let caseId: string | null
	try {
		caseId = await recordRehearsalVerdict(db, {
			workspaceId,
			decisionEventId: body.decision_event_id,
			actorId: c.get('actorId'),
			verdict: body.verdict as RehearsalVerdict,
			editedText: body.edited_text ?? null,
			reason: body.reason ?? null,
		})
	} catch (err) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				err instanceof Error ? err.message : 'The verdict was not saved.',
			),
			400,
		)
	}
	if (!caseId) {
		return c.json(
			createApiError('NOT_FOUND', 'No rehearsed run waits for a verdict under that decision.'),
			404,
		)
	}
	return c.json({ case_id: caseId })
})

const switchSchema = z.object({
	flow_id: z.string().uuid(),
	on: z.boolean(),
})

/**
 * POST /api/rehearsal/switch
 *
 * Turns a flow's rehearsal on or off. Stored on the flow itself (metadata `rehearsal`), so it is
 * one control and reversible, read by the gate on every write. Only a person flips it: an agent
 * may not put the flow it runs under into rehearsal, the same rule as the mandate rows.
 */
app.post('/switch', async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	if (c.get('actorType') === 'agent') {
		return c.json(
			createApiError('FORBIDDEN', 'Only a person can turn a flow into rehearsal or out of it.'),
			403,
		)
	}
	const role = c.get('workspaceRole')
	if (role !== 'owner' && role !== 'admin') {
		return c.json(
			createApiError('FORBIDDEN', 'Only an owner or admin turns a flow into rehearsal.'),
			403,
		)
	}
	const parsed = switchSchema.safeParse(await c.req.json().catch(() => null))
	if (!parsed.success) {
		return c.json(createApiError('BAD_REQUEST', 'Send a flow id and on: true or false.'), 400)
	}
	const { flow_id: flowId, on } = parsed.data
	const [flow] = await db
		.select({ id: objects.id })
		.from(objects)
		.where(
			and(eq(objects.id, flowId), eq(objects.workspaceId, workspaceId), eq(objects.type, 'loop')),
		)
		.limit(1)
	if (!flow) return c.json(createApiError('NOT_FOUND', 'Flow not found.'), 404)
	await db
		.update(objects)
		.set({
			metadata: sql`jsonb_set(coalesce(${objects.metadata}, '{}'::jsonb), '{rehearsal}', to_jsonb(${on}::boolean), true)`,
			updatedAt: new Date(),
		})
		.where(eq(objects.id, flowId))
	return c.json({ flow_id: flowId, rehearsal: on })
})

/**
 * GET /api/rehearsal/summary[?flow_id=...]
 *
 * The rehearsal count and false pass rate per kind, for one flow or every flow. Counts and rates
 * only, never the message text. The page reads it; the send gate never does.
 */
app.get('/summary', async (c) => {
	const db = c.get('db')
	const workspaceId = c.req.header('x-workspace-id')
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	const flowId = c.req.query('flow_id') ?? null
	const kinds = await rehearsalSummary(db, { workspaceId, flowId })
	return c.json({ kinds })
})

export default app
