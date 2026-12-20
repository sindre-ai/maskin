import { readFileSync } from 'node:fs'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	checkEvalCases,
	checkResults,
	mandates,
	objects,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { buildPastDraftCases } from '../../lib/check/draft-history'
import { judgePendingCases } from '../../lib/check/judge'
import { fillShadowVerdict, recordShadowForApproval } from '../../lib/check/shadow'
import { checkReleaseAtDraft } from '../../lib/mandates/release-rules'
import { decideSendByRules } from '../../lib/mandates/send-rules'
import { recordObjectApproval } from '../../lib/object-delivery'
import { buildObjectPreview } from '../../lib/object-preview'
import type { OutcomeChecker } from '../../lib/outcome-checker'
import { decideSend, decideSendWithCause } from '../../lib/send-gate'
import { ShadowJudgeScheduler } from '../../services/shadow-judge-scheduler'
import {
	insertActor,
	insertObject,
	insertResendSendAccess,
	insertSession,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

/** The send tool the tests judge: Resend's own address email. */
const SEND_TOOL = 'resend_send_email'

const { default: checkRoutes } = await import('../../routes/object-check-results')
const { default: roleRoutes } = await import('../../routes/actor-checker-role')

/**
 * Check before release, against real Postgres: the one tool a checker reports through, the
 * gate that refuses a send with no result for the exact text, and the shadow check that
 * stores a verdict next to a person's answer and releases nothing.
 */

function appFor(actorId: string) {
	const app = new OpenAPIHono<{ Variables: { db: Database; actorId: string } }>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		await next()
	})
	app.route('/api/objects', checkRoutes as never)
	app.route('/api/actors', roleRoutes as never)
	return app
}

async function agentIn(workspaceId: string, name: string, metadata?: Record<string, unknown>) {
	const agent = await insertActor(db, { type: 'agent', name, ...(metadata ? { metadata } : {}) })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: agent.id, role: 'member' })
	return agent
}

async function setup() {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const author = await agentIn(workspace.id, 'Author')
	const checker = await agentIn(workspace.id, 'Reviewer', { roles: ['checker'] })
	const draft = await insertObject(db, workspace.id, author.id, {
		type: 'task',
		status: 'todo',
		content: 'Hi Ada,\n\nThursday works.',
		metadata: { kind: 'email', to: 'Ada Lovelace <ada@example.com>', subject: 'Thursday' },
	})
	if (!draft) throw new Error('draft was not inserted')
	const integrationId = await insertResendSendAccess(db, {
		workspaceId: workspace.id,
		actorId: author.id,
		access: 'read_write',
		createdBy: human,
	})
	return { human, workspace, author, checker, draft, integrationId }
}
type Setup = Awaited<ReturnType<typeof setup>>

const hashOf = (draft: Setup['draft']) => {
	const preview = buildObjectPreview(draft)
	if (!preview) throw new Error('no preview')
	return preview.content_hash
}

const pass = (id: string, source: string) => ({ id, source, result: 'pass', evidence: 'Read it.' })
const goodLines = [
	pass('wording_rules', 'standard'),
	pass('do_not_contact', 'standard'),
	pass('thread_has_inbound', 'source_fact'),
]

const submit = (s: Setup, caller: string, body: unknown, id = s.draft.id) =>
	appFor(caller).request(`/api/objects/${id}/check-result`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	})

const gate = (s: Setup, hash: string, author: string | null = s.author.id) =>
	decideSend(db, {
		workspaceId: s.workspace.id,
		agentId: s.author.id,
		integrationId: s.integrationId,
		tool: SEND_TOOL,
		conversationId: null,
		check: { objectId: s.draft.id, contentHash: hash, authorActorId: author },
	})

describe('submit_check_result route', () => {
	it('stores a pass from the checker, with the two server lines added', async () => {
		const s = await setup()
		const res = await submit(s, s.checker.id, { content_hash: hashOf(s.draft), checks: goodLines })
		expect(res.status).toBe(200)
		const body = (await res.json()) as { verdict: string; checks: { id: string }[] }
		expect(body.verdict).toBe('pass')
		expect(body.checks.map((c) => c.id)).toEqual(
			expect.arrayContaining(['draft_hash_matches', 'checker_not_author']),
		)
	})

	it('refuses an agent that is not the checker, and a person', async () => {
		const s = await setup()
		const other = await agentIn(s.workspace.id, 'Other agent')
		const body = { content_hash: hashOf(s.draft), checks: goodLines }
		expect((await submit(s, other.id, body)).status).toBe(403)
		expect((await submit(s, s.human, body)).status).toBe(403)
		expect(
			await db.select().from(checkResults).where(eq(checkResults.objectId, s.draft.id)),
		).toHaveLength(0)
	})

	it('refuses a checker that wrote the draft', async () => {
		const s = await setup()
		const own = await insertObject(db, s.workspace.id, s.checker.id, {
			type: 'task',
			status: 'todo',
			content: 'Hello.',
			metadata: { kind: 'email', to: 'a@example.com', subject: 'Hi' },
		})
		if (!own) throw new Error('not inserted')
		const res = await submit(
			s,
			s.checker.id,
			{ content_hash: hashOf(own), checks: goodLines },
			own.id,
		)
		expect(res.status).toBe(403)
	})

	it('refuses a hash that is not the text now, unknown check ids and a wrong source', async () => {
		const s = await setup()
		expect((await submit(s, s.checker.id, { content_hash: 'old', checks: goodLines })).status).toBe(
			409,
		)
		const hash = hashOf(s.draft)
		expect(
			(await submit(s, s.checker.id, { content_hash: hash, checks: [pass('made_up', 'law')] }))
				.status,
		).toBe(400)
		expect(
			(
				await submit(s, s.checker.id, {
					content_hash: hash,
					checks: [pass('do_not_contact', 'law')],
				})
			).status,
		).toBe(400)
		expect(
			(
				await submit(s, s.checker.id, {
					content_hash: hash,
					checks: [pass('checker_not_author', 'process')],
				})
			).status,
		).toBe(400)
	})

	it('works the verdict out from the lines, not from the caller', async () => {
		const s = await setup()
		const hash = hashOf(s.draft)
		const unknownLine = { ...pass('consent_opt_out', 'law'), result: 'unknown' }
		const res = await submit(s, s.checker.id, {
			content_hash: hash,
			checks: [...goodLines, unknownLine],
		})
		expect(((await res.json()) as { verdict: string }).verdict).toBe('unknown')
	})
})

describe('the gate and a check result', () => {
	it('refuses with no result, passes with one, and a later edit makes it stale', async () => {
		const s = await setup()
		const hash = hashOf(s.draft)
		expect(await gate(s, hash)).toBe('needs_approval')
		await submit(s, s.checker.id, { content_hash: hash, checks: goodLines })
		expect(await gate(s, hash)).toBe('send_now')

		await db
			.update(objects)
			.set({ content: 'Hi Ada,\n\nFriday instead.' })
			.where(eq(objects.id, s.draft.id))
		const [edited] = await db.select().from(objects).where(eq(objects.id, s.draft.id))
		if (!edited) throw new Error('missing')
		const detail = await decideSendWithCause(db, {
			workspaceId: s.workspace.id,
			agentId: s.author.id,
			integrationId: s.integrationId,
			tool: SEND_TOOL,
			conversationId: null,
			check: { objectId: s.draft.id, contentHash: hashOf(edited), authorActorId: s.author.id },
		})
		expect(detail).toEqual({ decision: 'needs_approval', checkHold: 'stale' })
	})

	it('a fail or an unknown holds the send, and a newer fail withdraws an older pass', async () => {
		const s = await setup()
		const hash = hashOf(s.draft)
		await submit(s, s.checker.id, { content_hash: hash, checks: goodLines })
		expect(await gate(s, hash)).toBe('send_now')
		await new Promise((r) => setTimeout(r, 5))
		await submit(s, s.checker.id, {
			content_hash: hash,
			checks: [{ ...pass('wording_rules', 'standard'), result: 'fail' }],
		})
		expect(await gate(s, hash)).toBe('needs_approval')
	})

	it('does not count a result whose checker is the author, and never loosens a level', async () => {
		const s = await setup()
		const hash = hashOf(s.draft)
		await submit(s, s.checker.id, { content_hash: hash, checks: goodLines })
		expect(await gate(s, hash, s.checker.id)).toBe('needs_approval')

		const setAccess = (access: 'draft' | 'read') =>
			insertResendSendAccess(db, {
				workspaceId: s.workspace.id,
				actorId: s.author.id,
				access,
				createdBy: s.human,
				integrationId: s.integrationId,
			})
		await setAccess('draft')
		expect(await gate(s, hash)).toBe('needs_approval')
		await setAccess('read')
		expect(await gate(s, hash)).toBe('denied')
	})

	it('decides as before for a caller that asks for no check', async () => {
		const s = await setup()
		expect(
			await decideSend(db, {
				workspaceId: s.workspace.id,
				agentId: s.author.id,
				integrationId: s.integrationId,
				tool: SEND_TOOL,
				conversationId: null,
			}),
		).toBe('send_now')
	})

	it('never reads the shadow table', () => {
		const gateSource = readFileSync(new URL('../../lib/check/results.ts', import.meta.url), 'utf8')
		const sendGate = readFileSync(new URL('../../lib/send-gate.ts', import.meta.url), 'utf8')
		expect(gateSource).not.toMatch(/checkEvalCases|check_eval_cases/)
		expect(sendGate).not.toMatch(/checkEvalCases|check_eval_cases/)
	})
})

describe('the rules rows and a check result', () => {
	/** A Check then do row for email, the standing approval the owner gave the checker. */
	const setCheckRow = (s: Setup) =>
		db.insert(mandates).values({
			workspaceId: s.workspace.id,
			kind: 'email',
			tier: 'check_then_do',
			source: 'person',
			setBy: s.human,
		})

	const byRules = (
		s: Setup,
		check?: { objectId: string; contentHash: string; authorActorId: string | null },
	) =>
		decideSendByRules(db, {
			workspaceId: s.workspace.id,
			agentId: s.author.id,
			kind: 'email',
			mode: 'always_allow',
			facts: { inboundInThread: true },
			text: 'Hi Ada, Thursday works.',
			viaDraft: true,
			objectId: s.draft.id,
			...(check ? { check } : {}),
		})

	it('holds a Check then do row with no matching result and releases it with one', async () => {
		const s = await setup()
		await setCheckRow(s)
		const subject = {
			objectId: s.draft.id,
			contentHash: hashOf(s.draft),
			authorActorId: s.author.id,
		}

		const held = await byRules(s, subject)
		expect(held.decision).toBe('needs_approval')
		expect(held.gate?.outcome).toBe('check')
		expect(held.message).toMatch(/No checker has read this text yet/)

		await submit(s, s.checker.id, {
			content_hash: hashOf(s.draft),
			checks: goodLines,
		})
		expect((await byRules(s, subject)).decision).toBe('send_now')
	})

	it('holds a Check then do row when the caller passes no subject at all', async () => {
		const s = await setup()
		await setCheckRow(s)
		const held = await byRules(s)
		expect(held.decision).toBe('needs_approval')
		expect(held.message).toMatch(/No checker has read this text yet/)
	})

	it('holds on a result for text that changed after the check', async () => {
		const s = await setup()
		await setCheckRow(s)
		await submit(s, s.checker.id, { content_hash: hashOf(s.draft), checks: goodLines })
		await db
			.update(objects)
			.set({ content: 'Hi Ada,\n\nFriday instead.' })
			.where(eq(objects.id, s.draft.id))
		const [edited] = await db.select().from(objects).where(eq(objects.id, s.draft.id))
		if (!edited) throw new Error('missing')
		const held = await byRules(s, {
			objectId: s.draft.id,
			contentHash: hashOf(edited),
			authorActorId: s.author.id,
		})
		expect(held.decision).toBe('needs_approval')
		expect(held.message).toMatch(/no longer counts/)
	})

	it('holds on a failed check', async () => {
		const s = await setup()
		await setCheckRow(s)
		await submit(s, s.checker.id, {
			content_hash: hashOf(s.draft),
			checks: [{ ...pass('wording_rules', 'standard'), result: 'fail' }],
		})
		const held = await byRules(s, {
			objectId: s.draft.id,
			contentHash: hashOf(s.draft),
			authorActorId: s.author.id,
		})
		expect(held.decision).toBe('needs_approval')
		expect(held.message).toMatch(/found a problem/)
	})
})

describe('a Check then do row on a Draft send', () => {
	/** The same row the send paths ask through checkReleaseAtDraft on a Draft group. */
	const setCheckRow = (s: Setup) =>
		db.insert(mandates).values({
			workspaceId: s.workspace.id,
			kind: 'email',
			tier: 'check_then_do',
			source: 'person',
			setBy: s.human,
		})

	const atDraft = (
		s: Setup,
		check?: { objectId: string; contentHash: string; authorActorId: string | null },
		sessionId?: string,
	) =>
		checkReleaseAtDraft(db, {
			workspaceId: s.workspace.id,
			agentId: s.author.id,
			kind: 'email',
			facts: { inboundInThread: true },
			text: 'Hi Ada, Thursday works.',
			viaDraft: true,
			objectId: s.draft.id,
			...(sessionId ? { sessionId } : {}),
			...(check ? { check } : {}),
		})

	const subjectOf = (s: Setup) => ({
		objectId: s.draft.id,
		contentHash: hashOf(s.draft),
		authorActorId: s.author.id,
	})

	it('holds with no result, naming the checker tool, and releases with a passing result', async () => {
		const s = await setup()
		await setCheckRow(s)

		const held = await atDraft(s, subjectOf(s))
		expect(held.released).toBe(false)
		// The way out is the checker's tool and the chat approval, never a card a rule settles.
		expect(held.refusal).toMatch(/No checker has read this text yet/)
		expect(held.refusal).toMatch(/submit_check_result/)
		expect(held.refusal).toMatch(/approve_draft_from_chat/)

		await submit(s, s.checker.id, { content_hash: hashOf(s.draft), checks: goodLines })
		const released = await atDraft(s, subjectOf(s))
		expect(released.released).toBe(true)
		expect(released.refusal).toBeNull()
	})

	it('a newer fail withdraws the pass at Draft too', async () => {
		const s = await setup()
		await setCheckRow(s)
		await submit(s, s.checker.id, { content_hash: hashOf(s.draft), checks: goodLines })
		expect((await atDraft(s, subjectOf(s))).released).toBe(true)

		await new Promise((r) => setTimeout(r, 5))
		await submit(s, s.checker.id, {
			content_hash: hashOf(s.draft),
			checks: [{ ...pass('wording_rules', 'standard'), result: 'fail' }],
		})
		const held = await atDraft(s, subjectOf(s))
		expect(held.released).toBe(false)
		expect(held.refusal).toMatch(/found a problem/)
	})

	it('with no Check row keeps the person approval hold, and adds no check refusal', async () => {
		const s = await setup()
		const held = await atDraft(s, subjectOf(s))
		expect(held.released).toBe(false)
		expect(held.refusal).toBeNull()
	})

	it('holds a passing result when the session runs under a flow in pilot, and releases outside it', async () => {
		const s = await setup()
		await setCheckRow(s)
		await submit(s, s.checker.id, { content_hash: hashOf(s.draft), checks: goodLines })

		const flow = await insertObject(db, s.workspace.id, s.human, {
			type: 'loop',
			status: 'pilot',
			content: 'A flow in pilot',
		})
		if (!flow) throw new Error('flow was not inserted')
		// A session woken on the flow itself belongs to that flow (see flowsOfSession).
		const session = await insertSession(db, s.workspace.id, s.author.id, s.human, {
			initiatedFromObjectId: flow.id,
		})
		if (!session) throw new Error('session was not inserted')

		const heldInPilot = await atDraft(s, subjectOf(s), session.id)
		expect(heldInPilot.released).toBe(false)
		expect(heldInPilot.refusal).toBeNull()

		await db.update(objects).set({ status: 'supervised' }).where(eq(objects.id, flow.id))
		const releasedOutside = await atDraft(s, subjectOf(s), session.id)
		expect(releasedOutside.released).toBe(true)
		expect(releasedOutside.refusal).toBeNull()
	})
})

describe('the checker role', () => {
	it('only a human admin sets it, and an agent cannot appoint itself', async () => {
		const s = await setup()
		const other = await agentIn(s.workspace.id, 'Candidate')
		const put = (caller: string, checker: boolean) =>
			appFor(caller).request(`/api/actors/${other.id}/checker-role`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': s.workspace.id },
				body: JSON.stringify({ checker }),
			})
		expect((await put(other.id, true)).status).toBe(403)
		expect((await put(s.human, true)).status).toBe(200)
		const draftBody = { content_hash: hashOf(s.draft), checks: goodLines }
		expect((await submit(s, other.id, draftBody)).status).toBe(200)
		expect((await put(s.human, false)).status).toBe(200)
		expect((await submit(s, other.id, draftBody)).status).toBe(403)
	})
})

describe('the shadow check', () => {
	async function approveAsIs(s: Setup) {
		const preview = buildObjectPreview(s.draft)
		if (!preview) throw new Error('no preview')
		await recordObjectApproval(db, {
			workspaceId: s.workspace.id,
			actorId: s.human,
			objectId: s.draft.id,
			objectType: s.draft.type,
			preview,
			via: 'approval',
		})
		await recordShadowForApproval(db, {
			workspaceId: s.workspace.id,
			objectId: s.draft.id,
			kind: preview.kind,
			actorId: s.human,
		})
	}

	it('stores a case next to the answer, and a shadow pass releases nothing', async () => {
		const s = await setup()
		await approveAsIs(s)
		const [c] = await db
			.select()
			.from(checkEvalCases)
			.where(eq(checkEvalCases.objectId, s.draft.id))
		expect(c?.source).toBe('ask_card')
		expect(c?.personVerdict).toBe('as_is')
		expect(c?.proposedText).toBe('Hi Ada,\n\nThursday works.')
		expect(c?.checkerVerdict).toBeNull()
		if (!c) throw new Error('no case')
		await fillShadowVerdict(db, {
			caseId: c.id,
			workspaceId: s.workspace.id,
			kind: 'email',
			lines: [{ id: 'wording_rules', source: 'standard', result: 'pass', evidence: 'ok' }],
		})
		// Its row can move up later: an old shadow pass still gives the gate no result.
		expect(await gate(s, hashOf(s.draft))).toBe('needs_approval')
	})

	it('reads an edit before the approval as edited, with the text the agent proposed', async () => {
		const s = await setup()
		await db
			.update(objects)
			.set({ content: 'Hi Ada,\n\nFriday works.' })
			.where(eq(objects.id, s.draft.id))
		await db.insert(events).values({
			workspaceId: s.workspace.id,
			actorId: s.human,
			action: 'updated',
			entityType: 'task',
			entityId: s.draft.id,
			data: {
				changes: [
					{ field: 'content', old: 'Hi Ada,\n\nThursday works.', new: 'Hi Ada,\n\nFriday works.' },
				],
			},
		})
		const [fresh] = await db.select().from(objects).where(eq(objects.id, s.draft.id))
		if (!fresh) throw new Error('missing')
		const preview = buildObjectPreview(fresh)
		if (!preview) throw new Error('no preview')
		await recordObjectApproval(db, {
			workspaceId: s.workspace.id,
			actorId: s.human,
			objectId: s.draft.id,
			objectType: 'task',
			preview,
			via: 'approval',
		})
		await recordShadowForApproval(db, {
			workspaceId: s.workspace.id,
			objectId: s.draft.id,
			kind: preview.kind,
			actorId: s.human,
		})
		const [c] = await db
			.select()
			.from(checkEvalCases)
			.where(eq(checkEvalCases.objectId, s.draft.id))
		expect(c?.personVerdict).toBe('edited')
		expect(c?.proposedText).toBe('Hi Ada,\n\nThursday works.')
		expect(c?.finalText).toBe('Hi Ada,\n\nFriday works.')
	})

	it('stores unknown with the reason past the daily cap, never pass', async () => {
		const s = await setup()
		const mk = async (n: number) => {
			const [row] = await db
				.insert(checkEvalCases)
				.values({
					workspaceId: s.workspace.id,
					kind: 'email',
					objectId: crypto.randomUUID(),
					source: 'ask_card',
					proposedText: `text ${n}`,
					personVerdict: 'as_is',
				})
				.returning()
			if (!row) throw new Error('no row')
			return row
		}
		const lines = [
			{ id: 'wording_rules', source: 'standard' as const, result: 'pass' as const, evidence: 'ok' },
		]
		const [a, b] = [await mk(1), await mk(2)]
		const first = await fillShadowVerdict(db, {
			caseId: a.id,
			workspaceId: s.workspace.id,
			kind: 'email',
			lines,
			cap: 1,
		})
		const second = await fillShadowVerdict(db, {
			caseId: b.id,
			workspaceId: s.workspace.id,
			kind: 'email',
			lines,
			cap: 1,
		})
		expect(first).toEqual({ verdict: 'pass', capped: false })
		expect(second).toEqual({ verdict: 'unknown', capped: true })
		const [row] = await db.select().from(checkEvalCases).where(eq(checkEvalCases.id, b.id))
		expect(row?.unknownReason).toBe('daily_cap')
	})
})

describe('the replay set', () => {
	it('builds one case per draft a person approved or rejected, and keeps a stored verdict on re-run', async () => {
		const s = await setup()
		const since = new Date(Date.now() - 86_400_000)
		const approvedPreview = buildObjectPreview(s.draft)
		if (!approvedPreview) throw new Error('no preview')
		await recordObjectApproval(db, {
			workspaceId: s.workspace.id,
			actorId: s.human,
			objectId: s.draft.id,
			objectType: 'task',
			preview: approvedPreview,
			via: 'approval',
		})
		const turnedDown = await insertObject(db, s.workspace.id, s.author.id, {
			type: 'task',
			status: 'discarded',
			content: 'Buy now, 50% off!',
			metadata: { kind: 'email', to: 'b@example.com', subject: 'Offer' },
		})
		if (!turnedDown) throw new Error('not inserted')
		await db.insert(events).values({
			workspaceId: s.workspace.id,
			actorId: s.human,
			action: 'status_changed',
			entityType: 'task',
			entityId: turnedDown.id,
			data: { changes: [{ field: 'status', old: 'todo', new: 'discarded' }] },
		})

		expect(await buildPastDraftCases(db, { workspaceId: s.workspace.id, since })).toBe(2)
		const cases = await db
			.select()
			.from(checkEvalCases)
			.where(eq(checkEvalCases.workspaceId, s.workspace.id))
		expect(cases.map((c) => c.personVerdict).sort()).toEqual(['as_is', 'rejected'])
		expect(cases.every((c) => c.source === 'past_draft' && c.kind === 'email')).toBe(true)

		await db
			.update(checkEvalCases)
			.set({ checkerVerdict: 'pass' })
			.where(
				and(
					eq(checkEvalCases.workspaceId, s.workspace.id),
					eq(checkEvalCases.personVerdict, 'rejected'),
				),
			)
		expect(await buildPastDraftCases(db, { workspaceId: s.workspace.id, since })).toBe(0)
		const [kept] = await db
			.select()
			.from(checkEvalCases)
			.where(
				and(
					eq(checkEvalCases.workspaceId, s.workspace.id),
					eq(checkEvalCases.personVerdict, 'rejected'),
				),
			)
		expect(kept?.checkerVerdict).toBe('pass')
	})
})

describe('judging the shadow cases on a schedule', () => {
	const yesForAll: OutcomeChecker = async ({ lines }) => ({
		model: 'test',
		verdicts: new Map(lines.map((l) => [l.id, { mark: 'yes' as const, reason: 'ok' }])),
	})

	async function caseRow(
		s: Setup,
		n: number,
		extra: Partial<typeof checkEvalCases.$inferInsert> = {},
	) {
		const [row] = await db
			.insert(checkEvalCases)
			.values({
				workspaceId: s.workspace.id,
				kind: 'email',
				objectId: crypto.randomUUID(),
				source: 'ask_card',
				proposedText: `text ${n}`,
				personVerdict: 'as_is',
				...extra,
			})
			.returning()
		if (!row) throw new Error('no row')
		return row
	}

	const reload = async (id: string) => {
		const [row] = await db.select().from(checkEvalCases).where(eq(checkEvalCases.id, id))
		return row
	}

	it('ends a case over the daily cap as unknown with the reason, and spends no model call', async () => {
		const s = await setup()
		const [a, b, c] = [await caseRow(s, 1), await caseRow(s, 2), await caseRow(s, 3)]
		let calls = 0
		const counting: OutcomeChecker = (input) => {
			calls++
			return yesForAll(input)
		}
		const result = await judgePendingCases(db, {
			workspaceId: s.workspace.id,
			checker: counting,
			cap: 1,
		})
		expect(result).toEqual({ judged: 1, skippedForCap: 2 })
		expect(calls).toBe(1)
		expect((await reload(a.id))?.checkerVerdict).toBe('pass')
		for (const id of [b.id, c.id]) {
			const row = await reload(id)
			expect(row?.checkerVerdict).toBe('unknown')
			expect(row?.unknownReason).toBe('daily_cap')
		}
	})

	it('judges a case stored as no_checker once a checker exists, and leaves other unknowns alone', async () => {
		const s = await setup()
		const waiting = await caseRow(s, 1, { checkerVerdict: 'unknown', unknownReason: 'no_checker' })
		const capped = await caseRow(s, 2, { checkerVerdict: 'unknown', unknownReason: 'daily_cap' })
		await judgePendingCases(db, { workspaceId: s.workspace.id, checker: yesForAll })
		const judged = await reload(waiting.id)
		expect(judged?.checkerVerdict).toBe('pass')
		expect(judged?.unknownReason).toBeNull()
		const untouched = await reload(capped.id)
		expect(untouched?.checkerVerdict).toBe('unknown')
		expect(untouched?.unknownReason).toBe('daily_cap')
	})

	it('stores a case with no text as unknown instead of picking it up again', async () => {
		const s = await setup()
		const empty = await caseRow(s, 1, { proposedText: null })
		await judgePendingCases(db, { workspaceId: s.workspace.id, checker: yesForAll })
		const row = await reload(empty.id)
		expect(row?.checkerVerdict).toBe('unknown')
		expect(row?.unknownReason).toBe('no_text')
	})

	it('the scheduler judges only workspaces that have a checker', async () => {
		const withChecker = await setup()
		const human = getTestActorId()
		const noCheckerWs = await insertWorkspace(db, human)
		const mine = await caseRow(withChecker, 1)
		const [theirs] = await db
			.insert(checkEvalCases)
			.values({
				workspaceId: noCheckerWs.id,
				kind: 'email',
				objectId: crypto.randomUUID(),
				source: 'ask_card',
				proposedText: 'no checker here',
				personVerdict: 'as_is',
			})
			.returning()
		await new ShadowJudgeScheduler(db, () => yesForAll).tick()
		expect((await reload(mine.id))?.checkerVerdict).toBe('pass')
		if (!theirs) throw new Error('no row')
		expect((await reload(theirs.id))?.checkerVerdict).toBeNull()
	})
})
