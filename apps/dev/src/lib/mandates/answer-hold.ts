import type { Database } from '@maskin/db'
import { events, capabilityGrants, forYouWithdrawals } from '@maskin/db/schema'
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm'
import {
	FLOW_APPROVAL_TTL_MS,
	FLOW_CALL_ANSWERED_ACTION,
	FLOW_GATE_REFUSED_ACTION,
	recordFlowCallAnswer,
} from '../pilot-hold'
import { isWorkspaceHumanAdminOrOwner } from '../workspace-auth'
import { MandateWriteRefused, loadMandateRows } from './rows'
import { toolRowKind } from './tool-call'

/**
 * A person answers a held call from a host outside Maskin: Approve, Reject, or Approve and make
 * this kind of call automatic for the agent. The same record a reply on the card makes, so the gate
 * reads it the same way: the agent repeats the call and it goes through once.
 *
 * Making it automatic writes the grant and the answer in one transaction, or neither: a refused
 * grant (only a human admin or owner may write one) rolls the answer back, so a card is never
 * answered without the change the person asked for. Automatic means Do on that provider's tools for
 * that agent. The hard floors still win over it.
 *
 * The grants speak for a capability once one exists for the agent (viewGrants), and its old rows
 * are then no longer read. So the agent's own grant at Do is written together with a copy, for this
 * agent only, of every row that still applies to it (caps, audiences, rows for every agent), minus
 * the agent's own scope-wide Ask row, which is the one the person just lifted. Nothing is written
 * for any other agent. If the agent already has a grant for the capability, only its own rung moves.
 */

export type AnswerHoldInput = {
	workspaceId: string
	/** The person answering. The route has already refused an agent. */
	approverId: string
	/** The id of the card (the comment the call was held with). */
	cardEventId: number
	answer: 'approve' | 'reject'
	/** Approve only: also make this kind of call automatic for the agent. */
	makeAutomatic?: boolean
}

export type AnswerHoldResult =
	| { ok: true; answer: 'approve' | 'reject'; automatic: boolean }
	| { ok: false; reason: 'not_found' | 'already_answered' | 'bad_request'; message: string }

/** The provider in front of a tool the agent called: slack__send_message is slack. */
export function providerOfTool(tool: string): string | null {
	const at = tool.indexOf('__')
	return at > 0 ? tool.slice(0, at) : null
}

export async function answerHeldCall(
	db: Database,
	input: AnswerHoldInput,
): Promise<AnswerHoldResult> {
	if (input.makeAutomatic && input.answer !== 'approve') {
		return {
			ok: false,
			reason: 'bad_request',
			message: 'Only an approved call can be made automatic.',
		}
	}
	return db.transaction(async (tx) => {
		const txDb = tx as unknown as Database
		// Two taps at once on one card answer it once.
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`flow-card:${input.cardEventId}`}))`,
		)
		const [refused] = await txDb
			.select({ actorId: events.actorId, entityId: events.entityId, data: events.data })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, input.workspaceId),
					eq(events.action, FLOW_GATE_REFUSED_ACTION),
					sql`${events.data}->>'card_event_id' = ${String(input.cardEventId)}`,
				),
			)
			.orderBy(asc(events.id))
			.limit(1)
		const data = refused?.data as { hash?: string; tool?: string } | null | undefined
		if (!refused || !data?.hash || !data.tool) {
			return { ok: false, reason: 'not_found', message: 'No held call has this card.' } as const
		}
		const [answered] = await txDb
			.select({ id: events.id })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, input.workspaceId),
					eq(events.action, FLOW_CALL_ANSWERED_ACTION),
					sql`${events.data}->>'card_event_id' = ${String(input.cardEventId)}`,
				),
			)
			.limit(1)
		if (answered) {
			return {
				ok: false,
				reason: 'already_answered',
				message: 'This card was already answered.',
			} as const
		}

		const provider = providerOfTool(data.tool)
		if (input.makeAutomatic && !provider) {
			return {
				ok: false,
				reason: 'bad_request',
				message: 'This call has no provider to make automatic.',
			} as const
		}

		await recordFlowCallAnswer(tx, {
			workspaceId: input.workspaceId,
			approverId: input.approverId,
			tap: {
				cardEventId: input.cardEventId,
				flowId: refused.entityId,
				hash: data.hash,
				tool: data.tool,
				requestedBy: refused.actorId,
				answer: input.answer,
				// Make automatic is written below by makeAutomatic in this same transaction.
				automateIntegrationId: null,
			},
		})

		let automatic = false
		if (input.makeAutomatic && provider) {
			// Throws MandateWriteRefused for anyone but a human admin or owner: the answer rolls back.
			await makeAutomatic(txDb, {
				workspaceId: input.workspaceId,
				approverId: input.approverId,
				agentId: refused.actorId,
				capability: toolRowKind(provider),
			})
			automatic = true
		}

		// The card is answered, so it leaves For You.
		await tx
			.insert(forYouWithdrawals)
			.values({
				sourceCommentId: input.cardEventId,
				workspaceId: input.workspaceId,
				withdrawnBy: input.approverId,
				reason: 'Answered',
			})
			.onConflictDoNothing()
		return { ok: true, answer: input.answer, automatic } as const
	})
}

async function makeAutomatic(
	db: Database,
	p: { workspaceId: string; approverId: string; agentId: string; capability: string },
): Promise<void> {
	// Only a human admin or owner may change what an agent does alone: the answer rolls back.
	if (!(await isWorkspaceHumanAdminOrOwner(db, p.approverId, p.workspaceId))) {
		throw new MandateWriteRefused('Only a human admin or owner can make a call automatic')
	}
	const existing = await db
		.select()
		.from(capabilityGrants)
		.where(
			and(
				eq(capabilityGrants.workspaceId, p.workspaceId),
				eq(capabilityGrants.capability, p.capability),
				eq(capabilityGrants.agentId, p.agentId),
			),
		)
	const own = existing.find((g) => !g.narrows)
	const stamp = { setBy: p.approverId, setAt: new Date(), source: 'person' as const }
	if (own) {
		await db
			.update(capabilityGrants)
			.set({ rung: 'do', ...stamp, cause: 'made automatic from a held call' })
			.where(eq(capabilityGrants.id, own.id))
		return
	}
	await db.insert(capabilityGrants).values({
		workspaceId: p.workspaceId,
		agentId: p.agentId,
		capability: p.capability,
		rung: 'do',
		narrows: false,
		...stamp,
		cause: 'made automatic from a held call',
	})
	// What still narrows this agent, copied for it alone. The agent's own row wins over the same
	// scope from a row for every agent, as the gate picks the most specific.
	const rows = (await loadMandateRows(db, p.workspaceId)).filter(
		(r) => r.kind === p.capability && (r.agentId === null || r.agentId === p.agentId),
	)
	const kept = new Map<string, (typeof rows)[number]>()
	for (const r of [...rows].sort(
		(a, b) => Number(a.agentId !== null) - Number(b.agentId !== null),
	)) {
		const liftedAsk =
			r.agentId === p.agentId && r.tier === 'ask' && r.audience === null && r.initiator === null
		const scope = `${r.audience ?? ''}|${r.initiator ?? ''}`
		// A row for every agent at the same scope stays: it still asks, which is the safe side.
		if (!liftedAsk) kept.set(scope, r)
	}
	for (const r of kept.values()) {
		await db.insert(capabilityGrants).values({
			workspaceId: p.workspaceId,
			agentId: p.agentId,
			capability: p.capability,
			rung: r.tier,
			narrows: true,
			audience: r.audience,
			initiator: r.initiator,
			maxAmount: r.maxAmount == null ? null : String(r.maxAmount),
			maxPerDay: r.maxPerDay ?? null,
			setBy: p.approverId,
			source: r.source,
			cause: 'kept from the rule it replaced',
		})
	}
}

/** One call waiting for a person, as JSON for a host that shows the card itself. */
export interface OpenHold {
	/** The card's id: what an answer names. */
	id: string
	agent: string
	tool: string
	/** The card as the agent posted it, in plain words. */
	text: string
	at: string
}

/**
 * The cards still waiting for an answer, newest first, for the whole workspace or one agent. A card
 * counts while its hold is inside the approval window and nobody has answered or replaced it.
 */
export async function listOpenHolds(
	db: Database,
	p: { workspaceId: string; agentId?: string | null; limit?: number },
): Promise<OpenHold[]> {
	const since = new Date(Date.now() - FLOW_APPROVAL_TTL_MS)
	const refusals = await db
		.select({ actorId: events.actorId, createdAt: events.createdAt, data: events.data })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, FLOW_GATE_REFUSED_ACTION),
				gt(events.createdAt, since),
				sql`${events.data}->>'card_event_id' is not null`,
				...(p.agentId ? [eq(events.actorId, p.agentId)] : []),
			),
		)
		.orderBy(desc(events.id))
		.limit(Math.min(p.limit ?? 50, 100) * 4)
	const byCard = new Map<string, { agent: string; tool: string; at: Date }>()
	for (const r of refusals) {
		const d = r.data as { card_event_id?: string; tool?: string }
		if (d.card_event_id && d.tool && !byCard.has(d.card_event_id)) {
			byCard.set(d.card_event_id, { agent: r.actorId, tool: d.tool, at: r.createdAt ?? new Date() })
		}
	}
	const ids = [...byCard.keys()]
	if (ids.length === 0) return []

	// Three plain reads, not a correlated subquery (known-pitfalls: Drizzle columns render unqualified).
	const answered = await db
		.select({ card: sql<string>`${events.data}->>'card_event_id'` })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, p.workspaceId),
				eq(events.action, FLOW_CALL_ANSWERED_ACTION),
				inArray(sql`${events.data}->>'card_event_id'`, ids),
			),
		)
	const withdrawn = await db
		.select({ id: forYouWithdrawals.sourceCommentId })
		.from(forYouWithdrawals)
		.where(
			inArray(
				forYouWithdrawals.sourceCommentId,
				ids.map((id) => Number(id)),
			),
		)
	const closed = new Set([...answered.map((a) => a.card), ...withdrawn.map((w) => String(w.id))])
	const open = ids.filter((id) => !closed.has(id)).slice(0, Math.min(p.limit ?? 50, 100))
	if (open.length === 0) return []

	const cards = await db
		.select({ id: events.id, data: events.data })
		.from(events)
		.where(and(eq(events.workspaceId, p.workspaceId), inArray(events.id, open.map(Number))))
	const textOf = new Map(
		cards.map((c) => [
			String(c.id),
			(c.data as { content?: string } | null | undefined)?.content ?? '',
		]),
	)
	return open.map((id) => {
		const r = byCard.get(id) as { agent: string; tool: string; at: Date }
		return { id, agent: r.agent, tool: r.tool, text: textOf.get(id) ?? '', at: r.at.toISOString() }
	})
}
