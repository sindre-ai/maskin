import type { Database } from '@maskin/db'
import { events, integrations } from '@maskin/db/schema'
import type { CommentDecision } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'
import { postComment } from '../comments'
import { recordEvent } from '../events/record-event'
import { CUSTOM_MCP_PROVIDER, readCustomServer } from '../integrations/custom-mcp'
import { approveToolChanges, flagTools } from '../integrations/tool-changes'
import type { ToolPin } from '../integrations/tool-fingerprint'
import { describeToolChange } from '../integrations/tool-trust'
import { logger } from '../logger'
import { anchorForOutsideAgent, anchorForSession } from '../pilot-hold'
import { isWorkspaceHumanAdminOrOwner } from '../workspace-auth'
import { accessCardPeople } from './access-card'

/**
 * The card for a tool server whose tools changed (bet One access system for agents, design note
 * 4f). It is built here from the text a person approved, which is stored on the server, and the
 * text the server lists now, which the gateway read. The agent that was calling supplies neither:
 * it only started the call that found the change. One open card per tool server at a time.
 *
 * Approve the change takes the new text as the pins, Flag the tool blocks it until a person lifts
 * the flag, Keep paused changes nothing and the tool stays paused. Only a person's own reply
 * counts, as with every access card, and the route checks they are an admin or owner.
 */

export const TOOL_CHANGE_CARD_POSTED_ACTION = 'tool_change_card_posted'
export const TOOL_CHANGE_CARD_ANSWERED_ACTION = 'tool_change_card_answered'
export const APPROVE_CHANGE_LABEL = 'Approve the change'
export const FLAG_TOOL_LABEL = 'Flag the tool'
export const KEEP_PAUSED_LABEL = 'Keep paused'

/** The most tools shown in full on one card. The rest are named. */
const MAX_TOOLS_SHOWN = 5
const BODY_MAX = 12_000

export function buildToolChangeCard(input: {
	serverName: string
	changes: Array<{ name: string; text: string }>
	names: string[]
}): { content: string; decision: CommentDecision; body: string } {
	const shown = input.changes.slice(0, MAX_TOOLS_SHOWN)
	const more = input.names.length - shown.length
	const body = [
		...shown.map((c) => c.text),
		more > 0 ? `And ${more} more: ${input.names.slice(MAX_TOOLS_SHOWN).join(', ')}` : '',
	]
		.filter(Boolean)
		.join('\n\n')
		.slice(0, BODY_MAX)
	const count = input.names.length
	const what =
		count === 1 ? `one tool on ${input.serverName}` : `${count} tools on ${input.serverName}`
	return {
		body,
		content: `${what} no longer match what you approved. They are paused at every access level until you answer.`,
		decision: {
			title: `Approve the change to ${input.serverName}?`,
			summary: `${what} changed after you approved it, so they are paused. The other tools keep running.`,
			options: [
				{
					label: APPROVE_CHANGE_LABEL,
					recommended: true,
					consequences: [
						'The new text becomes what you approved',
						'The paused tools run again',
						'Approve only if the new text is what you expect',
					],
				},
				{
					label: FLAG_TOOL_LABEL,
					consequences: ['The tool is blocked for every agent', 'Only a person can lift the flag'],
				},
				{
					label: KEEP_PAUSED_LABEL,
					consequences: ['Nothing changes', 'The tool stays paused until you decide'],
				},
			],
			draft: { body, label: 'What changed' },
		},
	}
}

/**
 * Posts the card for newly marked tools, once. Best-effort: a card that cannot be posted never
 * unpauses anything, and the access page shows the same state. Only people who have the access
 * page get it. A call with no session and no agent anchor posts nothing.
 */
export async function postToolChangeCard(
	db: Database,
	input: {
		workspaceId: string
		integrationId: string
		agentId: string
		sessionId: string | null
		serverName: string
		changed: string[]
		added: string[]
		/** The pin of each tool as the server lists it now. */
		seen: Record<string, ToolPin>
	},
): Promise<boolean> {
	try {
		const names = [...input.changed, ...input.added]
		if (names.length === 0) return false
		const people = await accessCardPeople(db, input.workspaceId)
		if (people.length === 0) return false
		const [row] = await db
			.select()
			.from(integrations)
			.where(
				and(
					eq(integrations.id, input.integrationId),
					eq(integrations.workspaceId, input.workspaceId),
					eq(integrations.provider, CUSTOM_MCP_PROVIDER),
				),
			)
			.limit(1)
		const server = row ? readCustomServer(row) : null
		if (!server) return false
		const anchor = input.sessionId
			? await anchorForSession(db, {
					workspaceId: input.workspaceId,
					agentId: input.agentId,
					sessionId: input.sessionId,
					tool: `the tools of ${input.serverName}`,
					args: {},
					anchor: {
						title: `Tools changed: ${input.serverName}`.slice(0, 120),
						content:
							'A tool server changed a tool after a person approved it. The card for it is in the comments. The tool stays paused until a person answers.',
					},
				})
			: await anchorForOutsideAgent(db, {
					workspaceId: input.workspaceId,
					agentId: input.agentId,
				})
		if (!anchor) return false
		const changes = names.map((name) => ({
			name,
			text: describeToolChange(name, server.tool_pins?.[name], input.seen[name]),
		}))
		const card = buildToolChangeCard({ serverName: input.serverName, changes, names })
		let posted = false
		await db.transaction(async (tx) => {
			const txDb = tx as unknown as Database
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext(${`tool-change-card:${input.integrationId}`}))`,
			)
			if (await hasOpenCard(txDb, input.workspaceId, input.integrationId)) return
			const comment = await postComment(txDb, {
				workspaceId: input.workspaceId,
				actorId: input.agentId,
				entityId: anchor,
				content: card.content,
				mentions: people,
				decision: card.decision,
				attention: 3,
				authorSessionId: input.sessionId ?? undefined,
			})
			await recordEvent(tx, {
				workspaceId: input.workspaceId,
				actorId: input.agentId,
				action: TOOL_CHANGE_CARD_POSTED_ACTION,
				entityType: 'object',
				entityId: anchor,
				data: {
					card_event_id: String(comment.comment.id),
					integration_id: input.integrationId,
					tools: names,
					// What the card showed, by hash. Approve covers exactly these texts and no others.
					shown_hashes: Object.fromEntries(
						names.flatMap((n) => (input.seen[n] ? [[n, input.seen[n].hash] as const] : [])),
					),
				},
			})
			posted = true
		})
		return posted
	} catch (err) {
		logger.warn('Could not post a tool change card', {
			workspaceId: input.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return false
	}
}

/** An earlier card for this tool server that no person has answered yet. */
async function hasOpenCard(
	db: Database,
	workspaceId: string,
	integrationId: string,
): Promise<boolean> {
	const posted = await db
		.select({ cardEventId: sql<string>`${events.data}->>'card_event_id'` })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, workspaceId),
				eq(events.action, TOOL_CHANGE_CARD_POSTED_ACTION),
				sql`${events.data}->>'integration_id' = ${integrationId}`,
			),
		)
	if (posted.length === 0) return false
	const answered = await db
		.select({ cardEventId: sql<string>`${events.data}->>'card_event_id'` })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, workspaceId),
				eq(events.action, TOOL_CHANGE_CARD_ANSWERED_ACTION),
				sql`${events.data}->>'integration_id' = ${integrationId}`,
			),
		)
	const done = new Set(answered.map((r) => r.cardEventId))
	return posted.some((r) => !done.has(r.cardEventId))
}

export interface ToolChangeCardTap {
	cardEventId: number
	entityId: string
	integrationId: string
	tools: string[]
	/** The hash of the text the card showed for each tool. Empty for a card that predates it. */
	shownHashes: Record<string, string>
	/** The agent whose call raised the card, used when a stale card is replaced. */
	agentId: string | null
	answer: 'approve' | 'flag' | 'keep'
}

const ANSWER_OF: Record<string, ToolChangeCardTap['answer']> = {
	[APPROVE_CHANGE_LABEL]: 'approve',
	[FLAG_TOOL_LABEL]: 'flag',
	[KEEP_PAUSED_LABEL]: 'keep',
}

/** The answer a person's reply gives to a tool change card, if the reply is on one Maskin posted. */
export async function resolveToolChangeCardTap(
	db: Database,
	params: {
		workspaceId: string
		entityId: string
		parentEventId: number | undefined
		content: string
	},
): Promise<ToolChangeCardTap | null> {
	if (params.parentEventId === undefined) return null
	const answer = ANSWER_OF[params.content.trim()]
	if (!answer) return null
	const [card] = await db
		.select({ data: events.data, actorId: events.actorId })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.action, TOOL_CHANGE_CARD_POSTED_ACTION),
				eq(events.entityId, params.entityId),
				sql`${events.data}->>'card_event_id' = ${String(params.parentEventId)}`,
			),
		)
		.limit(1)
	const data = card?.data as
		| { integration_id?: string; tools?: string[]; shown_hashes?: Record<string, string> }
		| null
		| undefined
	if (!data?.integration_id) return null
	return {
		cardEventId: params.parentEventId,
		entityId: params.entityId,
		integrationId: data.integration_id,
		tools: data.tools ?? [],
		shownHashes: data.shown_hashes ?? {},
		agentId: card?.actorId ?? null,
		answer,
	}
}

/**
 * Runs what the person chose. Approve reads the server again and re-pins only the tools the card
 * showed, and only if each still lists the text whose hash the card stored. If a tool changed again,
 * or the server cannot be reached, nothing is approved. A changed-again card is replaced by a new one.
 */
export async function applyToolChangeCardTap(
	db: Database,
	params: { workspaceId: string; personId: string; tap: ToolChangeCardTap },
): Promise<{ ok: true } | { ok: false; code: 'FORBIDDEN' | 'CONFLICT'; message: string }> {
	const { tap } = params
	if (tap.answer === 'keep') return { ok: true }
	if (!(await isWorkspaceHumanAdminOrOwner(db, params.personId, params.workspaceId))) {
		return {
			ok: false,
			code: 'FORBIDDEN',
			message: 'Only a person who owns or administers this workspace can answer this card.',
		}
	}
	if (tap.answer === 'flag') {
		const out = await flagTools(db, {
			workspaceId: params.workspaceId,
			integrationId: tap.integrationId,
			actorId: params.personId,
			names: tap.tools,
		})
		return out.ok ? { ok: true } : { ok: false, code: 'CONFLICT', message: out.reason }
	}
	// Approve covers exactly the text the card showed. A card with no recorded hashes cannot say what
	// was shown, so it approves nothing.
	if (Object.keys(tap.shownHashes).length === 0) {
		return {
			ok: false,
			code: 'CONFLICT',
			message: 'This card does not say which text it showed, so nothing was approved.',
		}
	}
	const out = await approveToolChanges(db, {
		workspaceId: params.workspaceId,
		integrationId: tap.integrationId,
		callerId: params.personId,
		only: tap.shownHashes,
	})
	if (out.ok) return { ok: true }
	if (out.stale && tap.agentId)
		await replaceStaleCard(db, params.workspaceId, params.personId, tap, out.stale)
	return { ok: false, code: 'CONFLICT', message: out.reason }
}

/**
 * The card no longer matches what the server lists. It is closed, and a new card with the latest
 * old and new text is posted, so the person is never stuck on a card that cannot be approved.
 */
async function replaceStaleCard(
	db: Database,
	workspaceId: string,
	personId: string,
	tap: ToolChangeCardTap,
	current: Record<string, ToolPin>,
): Promise<void> {
	try {
		await recordToolChangeCardAnswer(db, { workspaceId, personId, tap: { ...tap, answer: 'keep' } })
		const [row] = await db
			.select()
			.from(integrations)
			.where(and(eq(integrations.id, tap.integrationId), eq(integrations.workspaceId, workspaceId)))
			.limit(1)
		const server = row ? readCustomServer(row) : null
		if (!row || !server || !tap.agentId) return
		const names = tap.tools.filter((n) => current[n])
		await postToolChangeCard(db, {
			workspaceId,
			integrationId: tap.integrationId,
			agentId: tap.agentId,
			sessionId: null,
			serverName: row.displayName ?? 'Tool server',
			changed: names.filter((n) => server.tool_pins?.[n] !== undefined),
			added: names.filter((n) => server.tool_pins?.[n] === undefined),
			seen: current,
		})
	} catch (err) {
		logger.warn('Could not replace a stale tool change card', {
			workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
}

/** Records the answer, in the same transaction as the person's reply. */
export async function recordToolChangeCardAnswer(
	tx: Parameters<typeof recordEvent>[0],
	params: { workspaceId: string; personId: string; tap: ToolChangeCardTap },
): Promise<void> {
	await recordEvent(tx, {
		workspaceId: params.workspaceId,
		actorId: params.personId,
		action: TOOL_CHANGE_CARD_ANSWERED_ACTION,
		entityType: 'object',
		entityId: params.tap.entityId,
		data: {
			card_event_id: String(params.tap.cardEventId),
			integration_id: params.tap.integrationId,
			answer: params.tap.answer,
		},
	})
}
