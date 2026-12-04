import type { Database } from '@maskin/db'
import { objects, relationships } from '@maskin/db/schema'
import { OBJECT_DIFF_FIELDS, computeChanges } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'
import { recordEvent } from '../lib/events/record-event'
import { logger } from '../lib/logger'
import { startSession } from './session-lifecycle'

/**
 * Startup checklist for a newly created agent: one parent task and six child tasks, driver is the
 * new agent. Same shape as the flow install checklist (loop-checklist-provisioning.ts): each task
 * is created at backlog and then moved to todo so the moves are real status changes.
 *
 * A move to todo wakes no agent but the Developer, so the agent is started on the list by
 * startAgentChecklistSession right after.
 *
 * Idempotent: a repeat call for the same agent finds the parent task and creates nothing.
 */

export const AGENT_CHECKLIST_PARENT_TITLE = 'Startup checklist'

/** One action per child, in the order the agent works them. Titles are 8 words or fewer. */
export const AGENT_CHECKLIST_ITEMS: Array<{ title: string; body: string }> = [
	{
		title: 'Check name, description and prompt',
		body: 'The name says the job, the description is one line, the system prompt is short. Fix what is off.',
	},
	{
		title: 'Attach the skills for the job',
		body: 'Attach the skills this job needs, including maskin-way-of-working.',
	},
	{
		title: 'Connect tools and check they work',
		body: 'The tools and integrations this job needs are connected and return data. Say plainly which are missing.',
	},
	{
		title: 'File knowledge pages for my work',
		body: 'Pages for how I work, what I do, my area of expertise and examples of my work. File each under the knowledge rules. Every claim carries its source or ASSUMED.',
	},
	{
		title: 'Name context gaps and source them',
		body: 'Name what you still need to know. Source each gap in this order: yourself (workspace pages, settings, connected tools, the company site, online search), the Researcher (one request per gap), other agents, a person last. Mark guesses ASSUMED.',
	},
	{
		title: 'Post my first message',
		body: 'Post one message in your 1-1 chat with the person: one concrete first step, or up to three tasks to pick from. Never a bare question and never "How can I help?". A gap question rides in the same message as the proposed first task. The platform has already said hello, so do not repeat it.',
	},
]

export const AGENT_CHECKLIST_PARENT_BODY =
	'You were just created. Work this list: each child task is one action. Do what you can yourself, then close each child. Read the onboarding-checklist-on-install skill first. Set this task done when every child is done.'

export async function provisionAgentChecklist(params: {
	db: Database
	workspaceId: string
	/** Who the new tasks are created by: the person the agent was made for. */
	createdBy: string
	agentId: string
	/** The 1-1 chat the hello went into, kept so the done event can find the first message. */
	conversationId: string
}): Promise<{ created: number; parentTaskId: string | null }> {
	const { db, workspaceId, createdBy, agentId, conversationId } = params

	const rows = [
		{ title: AGENT_CHECKLIST_PARENT_TITLE, content: AGENT_CHECKLIST_PARENT_BODY, parent: true },
		...AGENT_CHECKLIST_ITEMS.map((i) => ({ title: i.title, content: i.body, parent: false })),
	]

	return db.transaction(async (tx) => {
		// Two creates racing for one agent: the second waits here, then sees the first's tasks.
		await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`agent-checklist:${agentId}`}))`)
		const [existing] = await tx
			.select({ id: objects.id })
			.from(objects)
			.where(
				and(
					eq(objects.workspaceId, workspaceId),
					eq(objects.type, 'task'),
					sql`${objects.metadata}->>'agent_onboarding_agent_id' = ${agentId}`,
				),
			)
			.limit(1)
		if (existing) return { created: 0, parentTaskId: null }

		const created = await tx
			.insert(objects)
			.values(
				rows.map((row) => ({
					workspaceId,
					type: 'task',
					title: row.title,
					content: row.content,
					status: 'backlog',
					driver: agentId,
					createdBy,
					metadata: {
						// Checklist children are worked by the agent, not classified by intake.
						source: 'other',
						agent_onboarding_agent_id: agentId,
						agent_onboarding_role: row.parent ? 'parent' : 'item',
						...(row.parent ? { agent_onboarding_conversation_id: conversationId } : {}),
					},
				})),
			)
			.returning()

		for (const task of created) {
			await recordEvent(tx, {
				workspaceId,
				actorId: createdBy,
				action: 'created',
				entityType: 'task',
				entityId: task.id,
				data: task,
			})
		}

		const parent = created.find(
			(t) =>
				(t.metadata as { agent_onboarding_role?: string } | null)?.agent_onboarding_role ===
				'parent',
		)
		if (!parent) throw new Error('agent checklist insert returned no rows')

		await tx
			.insert(relationships)
			.values(
				created
					.filter((t) => t.id !== parent.id)
					.map((child) => ({
						sourceId: parent.id,
						targetId: child.id,
						type: 'breaks_into',
						sourceType: 'object',
						targetType: 'object',
						createdBy,
					})),
			)
			.onConflictDoNothing()

		for (const task of created) {
			const [moved] = await tx
				.update(objects)
				.set({ status: 'todo', updatedAt: new Date() })
				.where(eq(objects.id, task.id))
				.returning()
			if (!moved) continue
			await recordEvent(tx, {
				workspaceId,
				actorId: createdBy,
				action: 'status_changed',
				entityType: 'task',
				entityId: task.id,
				data: {
					changes: computeChanges(
						task as unknown as Record<string, unknown>,
						moved as unknown as Record<string, unknown>,
						OBJECT_DIFF_FIELDS,
					),
				},
			})
		}

		return { created: created.length, parentTaskId: parent.id }
	})
}

export function buildAgentChecklistStartPrompt(parentTaskId: string): string {
	return [
		'You were just created. Nobody has started you on your startup checklist yet. You drive it.',
		'',
		`Checklist parent task ID: ${parentTaskId}`,
		'',
		'Load the onboarding-checklist-on-install skill and work the checklist now: read the parent task and the six child tasks it breaks into, do each one, and move each child as you go.',
		'Fill your own gaps in this order: yourself (workspace pages, settings, connected tools, the company site, online search), the Researcher, other agents, a person last.',
		'The last child is your first message in your 1-1 chat: one concrete first step or up to three tasks to pick from, never a bare question.',
	].join('\n')
}

/**
 * Starts the new agent on its checklist. One start per agent: the idempotency key is the agent
 * id, so a repeat call finds the first session. Best effort and never throws: the tasks exist
 * either way. Returns whether a session was started.
 */
export async function startAgentChecklistSession(
	input: {
		workspaceId: string
		/** The person the agent was made for. */
		humanId: string
		agentId: string
		parentTaskId: string
	},
	deps: { start?: typeof startSession } = {},
): Promise<boolean> {
	const start = deps.start ?? startSession
	try {
		await start({
			workspaceId: input.workspaceId,
			actorId: input.agentId,
			callerKind: 'internal',
			actionPrompt: buildAgentChecklistStartPrompt(input.parentTaskId),
			config: { idempotencyKey: `agent-checklist-start:${input.agentId}` },
			createdBy: input.humanId,
			initiatedFromObjectId: input.parentTaskId,
			await: 'none',
		})
		return true
	} catch (err) {
		logger.warn('Could not start the new agent on its startup checklist', {
			agentId: input.agentId,
			error: String(err),
		})
		return false
	}
}
