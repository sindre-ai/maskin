import type { Database } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import type { ProtokolDecisionPayload } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'

/**
 * The receiving end of the Protokol link. It does one thing: create or update `knowledge` objects whose
 * `metadata.doc_type` is `decision_record` and `metadata.source` is `protokol`, matched on Protokol's own record id
 * inside one workspace. It reads no other row and writes no other type or doc type, so a link cannot reach anything
 * else in the workspace (CTO condition, 10 Dec 2026; knowledge objects chosen by Sebastian, 26 Dec 2026).
 *
 * Record fields follow the Decision ledger spec: what, decider, assumptions, reversal criteria, review date,
 * outcome, allowed by, source, plus the two Protokol fields colour and factors. Records from Protokol are always
 * `self_reported`: the person or the model chose to log them, the server did not witness the decision.
 */

export const PROTOKOL_DECISION_TYPE = 'knowledge'
export const PROTOKOL_DOC_TYPE = 'decision_record'
export const PROTOKOL_SOURCE = 'protokol'

/**
 * Knowledge pages only have draft, validated and deprecated. A record logged in Protokol is the person's own and
 * nobody here has checked it, so it stays a draft; one the person reversed is deprecated. The Protokol status itself
 * is kept in `metadata.decision_status`.
 */
export function knowledgeStatusFor(
	status: ProtokolDecisionPayload['status'],
): 'draft' | 'deprecated' {
	return status === 'reversed' ? 'deprecated' : 'draft'
}

const TITLE_MAX = 120

export interface UpsertProtokolDecisionResult {
	objectId: string
	action: 'created' | 'updated'
}

function titleFrom(what: string): string {
	const oneLine = what.replace(/\s+/g, ' ').trim()
	return oneLine.length > TITLE_MAX ? `${oneLine.slice(0, TITLE_MAX - 1)}…` : oneLine
}

/** The metadata a record carries. Everything is a category or the text the person logged. */
export function decisionMetadata(payload: ProtokolDecisionPayload): Record<string, unknown> {
	return {
		doc_type: PROTOKOL_DOC_TYPE,
		summary: titleFrom(payload.what),
		provenance:
			'Logged by a person in Protokol and sent after they linked this workspace. Self-reported.',
		source: PROTOKOL_SOURCE,
		self_reported: true,
		decision_status: payload.status,
		external_id: payload.record_id,
		format_version: payload.format_version,
		decider: payload.decider,
		assumptions: payload.assumptions,
		reversal_criteria: payload.reversal_criteria ?? null,
		review_date: payload.review_date ?? null,
		outcome: payload.outcome ?? null,
		allowed_by: payload.allowed_by ?? null,
		colour: payload.colour,
		factors: payload.factors,
	}
}

/** Exact-id lookup, limited to Protokol decisions in this workspace. */
async function findProtokolDecision(
	db: Pick<Database, 'select'>,
	workspaceId: string,
	recordId: string,
) {
	const [existing] = await db
		.select({ id: objects.id })
		.from(objects)
		.where(
			and(
				eq(objects.workspaceId, workspaceId),
				eq(objects.type, PROTOKOL_DECISION_TYPE),
				sql`${objects.metadata}->>'doc_type' = ${PROTOKOL_DOC_TYPE}`,
				sql`${objects.metadata}->>'source' = ${PROTOKOL_SOURCE}`,
				sql`${objects.metadata}->>'external_id' = ${recordId}`,
			),
		)
		.limit(1)
	return existing ?? null
}

/**
 * Insert-or-update by Protokol record id. Runs in a transaction behind an advisory lock on (workspace, record), so
 * a retry racing the original delivery cannot create the same decision twice.
 */
export async function upsertProtokolDecision(
	db: Database,
	args: { workspaceId: string; systemActorId: string; payload: ProtokolDecisionPayload },
): Promise<UpsertProtokolDecisionResult> {
	const { workspaceId, systemActorId, payload } = args
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`protokol:${workspaceId}:${payload.record_id}`}, 0))`,
		)
		const existing = await findProtokolDecision(tx, workspaceId, payload.record_id)
		const values = {
			title: titleFrom(payload.what),
			content: payload.what,
			status: knowledgeStatusFor(payload.status),
			metadata: decisionMetadata(payload),
		}
		if (existing) {
			await tx
				.update(objects)
				.set({ ...values, updatedAt: new Date() })
				.where(eq(objects.id, existing.id))
			return { objectId: existing.id, action: 'updated' as const }
		}
		const [created] = await tx
			.insert(objects)
			.values({ workspaceId, type: PROTOKOL_DECISION_TYPE, ...values, createdBy: systemActorId })
			.returning({ id: objects.id })
		if (!created) throw new Error('Insert returned no row')
		return { objectId: created.id, action: 'created' as const }
	})
}
