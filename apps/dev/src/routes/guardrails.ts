import { OpenAPIHono, createRoute } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors, workspaceMembers, workspaces } from '@maskin/db/schema'
import {
	type Guardrails,
	guardrailsSchema,
	storedDailyBudgetSchema,
	toPercentBudget,
} from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { resolveWorkspaceCapCents } from '../lib/daily-budget'
import { createApiError, validationFailureHook } from '../lib/errors'
import { describeAgentAccess } from '../lib/integrations/agent-access-view'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'

// Autonomy and guardrails, first slice: one read of the limits that exist today. It stores
// nothing and checks nothing; each value comes from where it already lives and is read the way
// the code that enforces it reads it. A limit that nothing enforces says so (the daily target
// only reports), so a screen built on this never shows a promise the app does not keep.

type Env = {
	Variables: {
		db: Database
		actorId: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const route = createRoute({
	method: 'get',
	path: '/',
	tags: ['Agents'],
	summary: 'What each agent may do without asking',
	description:
		'The workspace’s daily target, and for each agent how many integrations it has at each access level (Read, Draft, Full). The access level also decides whether the agent may send. Any member can read it. Read only: change access on the Integrations page.',
	request: { headers: workspaceIdHeader },
	responses: {
		200: {
			content: { 'application/json': { schema: guardrailsSchema } },
			description: 'The limits in force',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'No workspace' },
	},
})

app.openapi(route, async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	const [[workspace], agentRows] = await Promise.all([
		db
			.select({
				settings: workspaces.settings,
				enterpriseGranted: workspaces.enterpriseGranted,
				billingOwnerId: workspaces.billingOwnerId,
			})
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.limit(1),
		db
			.select({ id: actors.id, name: actors.name })
			.from(workspaceMembers)
			.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
			.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.type, 'agent')))
			.orderBy(actors.name),
	])
	if (!workspace) return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)

	// The target is shown in percent of the plan like everywhere else; one saved in tokens or
	// dollars before that is converted on read, the same way GET /api/billing/daily-budget does.
	const stored = storedDailyBudgetSchema.safeParse(
		(workspace.settings as { daily_budget?: unknown } | null)?.daily_budget,
	)
	const budget = stored.success
		? toPercentBudget(stored.data, resolveWorkspaceCapCents(workspace)).budget
		: null

	const agents = await Promise.all(
		agentRows.map(async (agent) => {
			const view = await describeAgentAccess(db, workspaceId, agent.id)
			const count = (level: 'read_write' | 'draft' | 'read' | 'none') =>
				view.integrations.filter((i) => i.access === level).length
			return {
				agent_id: agent.id,
				name: agent.name,
				access: {
					read_write: count('read_write'),
					draft: count('draft'),
					read: count('read'),
					none: count('none'),
					credentials: view.credentials.filter((cred) => cred.has_access).length,
				},
			}
		}),
	)

	const body: Guardrails = {
		workspace: {
			daily_budget: budget
				? {
						unit: budget.unit,
						amount: budget.amount,
						stop_share: budget.stop_share,
						timezone: budget.timezone,
					}
				: null,
			// dailyBudgetSchema says it too: nothing reads stop_share, the target only reports.
			daily_budget_enforced: false,
		},
		agents,
	}
	return c.json(body, 200)
})

export default app
