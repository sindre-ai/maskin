import { randomUUID } from 'node:crypto'
import type { Database } from '@maskin/db'
import { integrations, objects } from '@maskin/db/schema'
import type { StartCallInput } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { recordEvent } from './events/record-event'
import { getCredential } from './integrations/lookup'
import { type NoCallCheck, checkNoCallDays } from './no-call-days'
import { type PlacedCall, placeAiCall } from './telnyx-calls'

/** Display name of the Telnyx key in the Keychain, the same one the recording sync reads. */
export const TELNYX_KEY_NAME = 'Telnyx'

export type StartCallResult =
	| { ok: true; call: PlacedCall }
	| { ok: false; kind: 'no_call_day'; message: string }
	| { ok: false; kind: 'task_not_found' }
	| { ok: false; kind: 'no_key' }

export interface StartCallDeps {
	now: () => Date
	/** The Telnyx key, read as the calling actor so the Keychain grant check applies; null when none. */
	readKey: (db: Database, workspaceId: string, actorId: string) => Promise<string | null>
	placeAiCall: typeof placeAiCall
}

async function readKey(db: Database, workspaceId: string, actorId: string): Promise<string | null> {
	const [row] = await db
		.select({ id: integrations.id })
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.providerMode, 'byo_apikey'),
				eq(integrations.displayName, TELNYX_KEY_NAME),
				eq(integrations.status, 'active'),
			),
		)
		.limit(1)
	if (!row) return null
	const credential = await getCredential(db, workspaceId, row.id, {
		requestingActorId: actorId,
		outboundTarget: 'api.telnyx.com',
		requestId: `start-call:${randomUUID()}`,
	})
	return credential.value
}

const defaultDeps: StartCallDeps = { now: () => new Date(), readKey, placeAiCall }

function refusalMessage(check: Extract<NoCallCheck, { ok: false }>): string {
	return `No call is placed on ${check.date}: ${check.day.reason}.`
}

/**
 * The one step that places a call. In order, and it stops at the first refusal:
 *  1. no-call days, checked before anything else is read or sent;
 *  2. the call task exists in this workspace;
 *  3. the Telnyx key, read as the caller;
 *  4. the call goes out.
 * Every outcome except "task not found" writes an event on the task, so the refusals can be read back.
 */
export async function startCall(
	db: Database,
	params: { workspaceId: string; actorId: string; input: StartCallInput },
	deps: StartCallDeps = defaultDeps,
): Promise<StartCallResult> {
	const { workspaceId, actorId, input } = params

	const check = checkNoCallDays({ scheduledFor: input.scheduled_for, now: deps.now() })
	if (!check.ok) {
		const message = refusalMessage(check)
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'call_refused',
			entityType: 'task',
			entityId: input.task_id,
			data: { reason: 'no_call_day', date: check.date, scheduled_for: input.scheduled_for ?? null },
		})
		return { ok: false, kind: 'no_call_day', message }
	}

	const [task] = await db
		.select({ id: objects.id })
		.from(objects)
		.where(
			and(
				eq(objects.id, input.task_id),
				eq(objects.workspaceId, workspaceId),
				eq(objects.type, 'task'),
			),
		)
		.limit(1)
	if (!task) return { ok: false, kind: 'task_not_found' }

	const apiKey = await deps.readKey(db, workspaceId, actorId)
	if (!apiKey) return { ok: false, kind: 'no_key' }

	const call = await deps.placeAiCall(apiKey, {
		connectionId: input.connection_id,
		from: input.from,
		to: input.to,
		assistantId: input.assistant_id,
	})
	await recordEvent(db, {
		workspaceId,
		actorId,
		action: 'call_started',
		entityType: 'task',
		entityId: input.task_id,
		// The called number stays out of the event: it is personal data and the task links the person.
		data: { call_sid: call.callSid, status: call.status, assistant_id: input.assistant_id },
	})
	return { ok: true, call }
}
