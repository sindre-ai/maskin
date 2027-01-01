import { PROTECTION_IDS } from '@mandat/api'
import type { Database } from '@maskin/db'
import {
	events,
	accessStops,
	agentCaps,
	notifications,
	sessions,
	workspaceMembers,
} from '@maskin/db/schema'
import { GATE_DECISION_ACTION, GATE_FOLLOW_UP_ACTION } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { agentAccessChangeBlocked } from '../../lib/mandates/access-change'
import { resolveSessionOrigin } from '../../lib/mandates/origin'
import { countGateRepeats } from '../../lib/mandates/record'
import { resolveToolAccess } from '../../lib/mandates/resolve-tool'
import {
	ACCESS_CHANGE_REFUSED_ACTION,
	ACCESS_WOULD_HAVE_STOPPED_ACTION,
	countAllowedCall,
	countKindAction,
	countKindToday,
	countNewDomains,
	countSpendAction,
	countSpendToday,
	isAgentStopped,
	loadAgentCaps,
	protectionsFor,
	resumeAgent,
	setProtectionMode,
	stopAgent,
	wouldHaveStoppedCounts,
} from '../../lib/mandates/resolver'
import { stopGuard } from '../../lib/mandates/stop-guard'
import { recordToolEnding } from '../../lib/mandates/tool-outcome'
import { resolveObjectWriteRung } from '../../lib/object-write-rung'
import {
	buildSession,
	insertActor,
	insertObject,
	insertTrigger,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

async function setup() {
	const ws = await insertWorkspace(db, getTestActorId())
	const agent = await insertActor(db, { type: 'agent' })
	return { ws, agent }
}

async function insertSession(
	s: { ws: { id: string }; agent: { id: string } },
	overrides: Record<string, unknown> = {},
) {
	const [row] = await db
		.insert(sessions)
		.values(
			buildSession({
				workspaceId: s.ws.id,
				actorId: s.agent.id,
				createdBy: getTestActorId(),
				...overrides,
			}),
		)
		.returning()
	if (!row) throw new Error('no session')
	return row
}

/** A write on a provider with no rows and no group: today's answer is allow at Full. */
const writeCall = (
	s: { ws: { id: string }; agent: { id: string } },
	sessionId: string | null,
	door: 'gateway' | 'hosted_tool' | 'github_proxy' = 'gateway',
) =>
	resolveToolAccess({
		db: db as Database,
		workspaceId: s.ws.id,
		actorId: s.agent.id,
		integrationId: null,
		provider: 'linear',
		providerLabel: 'Linear',
		tool: 'linear__create_issue',
		name: 'create_issue',
		args: { title: 'Fix login' },
		access: 'read_write',
		sessionId,
		door,
	})

const decisionRecords = (workspaceId: string) =>
	db
		.select()
		.from(events)
		.where(and(eq(events.workspaceId, workspaceId), eq(events.action, GATE_DECISION_ACTION)))

describe('stop and resume', () => {
	it('refuses a write from a stopped agent at the tool door, and resume restores it', async () => {
		const s = await setup()
		const session = await insertSession(s)
		expect((await writeCall(s, session.id)).answer).toBe('allow')

		await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			stoppedBy: getTestActorId(),
		})
		const refused = await writeCall(s, session.id)
		expect(refused.answer).toBe('refuse')
		expect(refused.answer === 'refuse' && refused.text).toContain('stopped')
		// With no session (a person's own call through the agent) a stop still holds.
		expect((await writeCall(s, null)).answer).toBe('refuse')

		await resumeAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			resumedBy: getTestActorId(),
		})
		expect((await writeCall(s, session.id)).answer).toBe('allow')
	})

	it('writes one record of who stopped and when, and keeps every grant', async () => {
		const s = await setup()
		const first = await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			stoppedBy: getTestActorId(),
		})
		const again = await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			stoppedBy: getTestActorId(),
		})
		expect(again.alreadyStopped).toBe(true)
		expect(again.stopId).toBe(first.stopId)
		const [row] = await db.select().from(accessStops).where(eq(accessStops.id, first.stopId))
		expect(row).toMatchObject({ stoppedBy: getTestActorId(), resumedAt: null })
	})

	it('keeps the reason of an automatic pause, with no person on it', async () => {
		const s = await setup()
		const paused = await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			stoppedBy: null,
			reason: 'Paused after 14 sends',
		})
		const [row] = await db.select().from(accessStops).where(eq(accessStops.id, paused.stopId))
		expect(row).toMatchObject({ stoppedBy: null, reason: 'Paused after 14 sends', resumedAt: null })
		expect(await isAgentStopped(db as Database, s.ws.id, s.agent.id)).toBe(true)
		// A person's own press leaves the reason empty.
		const other = await insertActor(db, { type: 'agent' })
		const own = await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: other.id,
			stoppedBy: getTestActorId(),
		})
		const [ownRow] = await db.select().from(accessStops).where(eq(accessStops.id, own.stopId))
		expect(ownRow?.reason).toBeNull()
	})

	it('lets a paused agent save a draft tool call, and still refuses a send', async () => {
		const s = await setup()
		const session = await insertSession(s)
		await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			stoppedBy: getTestActorId(),
		})
		const gmail = (name: string) =>
			resolveToolAccess({
				db: db as Database,
				workspaceId: s.ws.id,
				actorId: s.agent.id,
				integrationId: null,
				provider: 'gmail',
				providerLabel: 'Gmail',
				tool: `gmail__${name}`,
				name,
				args: { to: 'a@example.com', subject: 'Hi', body: 'Hello' },
				access: 'read_write',
				sessionId: session.id,
				door: 'gateway',
			})
		expect((await gmail('create_draft')).answer).toBe('allow')
		expect((await gmail('send_message')).answer).not.toBe('allow')
		// A call with no session (a person chatting as the agent) gets the same answers.
		const noSession = (name: string) =>
			resolveToolAccess({
				db: db as Database,
				workspaceId: s.ws.id,
				actorId: s.agent.id,
				integrationId: null,
				provider: 'gmail',
				providerLabel: 'Gmail',
				tool: `gmail__${name}`,
				name,
				args: {},
				access: 'read_write',
				sessionId: null,
				door: 'gateway',
			})
		expect((await noSession('create_draft')).answer).toBe('allow')
		expect((await noSession('send_message')).answer).toBe('refuse')
	})

	it('refuses a paused agent on Slack and LinkedIn sends, which are not save-only', async () => {
		const s = await setup()
		const session = await insertSession(s)
		await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			stoppedBy: getTestActorId(),
		})
		const call = (provider: string, name: string, sessionId: string | null) =>
			resolveToolAccess({
				db: db as Database,
				workspaceId: s.ws.id,
				actorId: s.agent.id,
				integrationId: null,
				provider,
				providerLabel: provider,
				tool: `${provider}__${name}`,
				name,
				args: {},
				access: 'read_write',
				sessionId,
				door: 'gateway',
			})
		for (const [provider, name] of [
			['slack', 'slack_send_message'],
			['slack', 'slack_update_message'],
			['linkedin-unipile', 'publish_post'],
			['linkedin-unipile', 'send_message'],
			['linkedin-unipile', 'comment_on_post'],
			['linkedin-unipile', 'send_connection_request'],
			['numina', 'create_invoice'],
			['resend', 'create-contact'],
		] as const) {
			expect((await call(provider, name, session.id)).answer, `${provider} ${name}`).not.toBe(
				'allow',
			)
			expect((await call(provider, name, null)).answer, `${provider} ${name} no session`).toBe(
				'refuse',
			)
		}
		// The save-only tools still pass.
		expect((await call('resend', 'create-inbox-draft', session.id)).answer).toBe('allow')
		expect((await call('numina', 'create_draft', null)).answer).toBe('allow')
	})

	it('a stop of the whole workspace stops its agents and not a person', async () => {
		const s = await setup()
		await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: null,
			stoppedBy: getTestActorId(),
		})
		expect(await isAgentStopped(db as Database, s.ws.id, s.agent.id)).toBe(true)
		expect(await isAgentStopped(db as Database, s.ws.id, getTestActorId())).toBe(false)
	})

	it('refuses an object write from a stopped agent', async () => {
		const s = await setup()
		const action = {
			agentId: s.agent.id,
			workspaceId: s.ws.id,
			objectId: s.ws.id,
			objectType: 'task',
			kinds: ['delete' as const],
			fromStatus: null,
			toStatus: null,
			via: 'delete' as const,
		}
		expect(await resolveObjectWriteRung(db as Database, action)).toBe('do')
		await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			stoppedBy: getTestActorId(),
		})
		expect(await resolveObjectWriteRung(db as Database, action)).toBe('off')
	})

	it('refuses every other write at the API, and leaves reads, a person and housekeeping alone', async () => {
		const s = await setup()
		await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			stoppedBy: getTestActorId(),
		})
		const app = new Hono<{ Variables: { actorId: string; actorType: string } }>()
		app.use('*', async (c, next) => {
			c.set('actorId', c.req.header('x-test-actor') as string)
			c.set('actorType', c.req.header('x-test-type') as string)
			await next()
		})
		app.use('/api/*', stopGuard(db as Database))
		app.all('/api/*', (c) => c.json({ ok: true }))
		const call = (method: string, path: string, actor: string, type: string) =>
			app.request(path, {
				method,
				headers: {
					'x-workspace-id': s.ws.id,
					'x-test-actor': actor,
					'x-test-type': type,
				},
			})
		expect((await call('POST', '/api/objects', s.agent.id, 'agent')).status).toBe(403)
		expect((await call('PATCH', '/api/objects/abc', s.agent.id, 'agent')).status).toBe(403)
		expect((await call('GET', '/api/objects', s.agent.id, 'agent')).status).toBe(200)
		expect((await call('POST', '/api/sessions/abc/complete', s.agent.id, 'agent')).status).toBe(200)
		expect((await call('POST', '/api/objects', getTestActorId(), 'human')).status).toBe(200)
	})

	it('lets a paused agent save a draft at the API and refuses every other object write', async () => {
		const s = await setup()
		await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			stoppedBy: getTestActorId(),
		})
		const draft = await insertObject(db as Database, s.ws.id, s.agent.id, {
			type: 'task',
			metadata: { kind: 'email', to: 'a@example.com' },
		})
		const plain = await insertObject(db as Database, s.ws.id, s.agent.id, {
			type: 'task',
			metadata: {},
		})
		const app = new Hono<{ Variables: { actorId: string; actorType: string } }>()
		app.use('*', async (c, next) => {
			c.set('actorId', s.agent.id)
			c.set('actorType', 'agent')
			await next()
		})
		app.use('/api/*', stopGuard(db as Database))
		app.all('/api/*', (c) => c.json({ ok: true }))
		const send = (method: string, path: string, body: unknown) =>
			app.request(path, {
				method,
				headers: { 'x-workspace-id': s.ws.id, 'content-type': 'application/json' },
				body: JSON.stringify(body),
			})
		// A new draft: a send kind on the object, no status and no driver.
		expect(
			(await send('POST', '/api/objects', { type: 'task', metadata: { kind: 'email' } })).status,
		).toBe(200)
		// A status or a driver on a new draft could wake another agent: refused.
		expect(
			(
				await send('POST', '/api/objects', {
					type: 'task',
					status: 'todo',
					driver: s.agent.id,
					metadata: { kind: 'email' },
				})
			).status,
		).toBe(403)
		expect(
			(
				await send('POST', '/api/objects', {
					type: 'task',
					status: 'todo',
					metadata: { kind: 'email' },
				})
			).status,
		).toBe(403)
		expect(
			(
				await send('POST', '/api/objects', {
					type: 'task',
					driver: s.agent.id,
					metadata: { kind: 'email' },
				})
			).status,
		).toBe(403)
		// A new object of any other kind, or with an unknown kind.
		expect((await send('POST', '/api/objects', { type: 'task', status: 'backlog' })).status).toBe(
			403,
		)
		expect(
			(
				await send('POST', '/api/objects', {
					type: 'task',
					metadata: { kind: 'note' },
				})
			).status,
		).toBe(403)
		// Editing the text of a draft. Moving it on, or editing a plain object, is refused.
		expect((await send('PATCH', `/api/objects/${draft?.id}`, { content: 'New text' })).status).toBe(
			200,
		)
		expect((await send('PATCH', `/api/objects/${draft?.id}`, { status: 'done' })).status).toBe(403)
		expect((await send('PATCH', `/api/objects/${plain?.id}`, { content: 'New text' })).status).toBe(
			403,
		)
		// A comment, a file and an edge are not drafts.
		expect((await send('POST', '/api/comments', { content: 'hi' })).status).toBe(403)
	})

	it('holds drafts too when the whole workspace is stopped', async () => {
		const s = await setup()
		await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: null,
			stoppedBy: getTestActorId(),
		})
		const session = await insertSession(s)
		const draft = await insertObject(db as Database, s.ws.id, s.agent.id, {
			type: 'task',
			metadata: { kind: 'email', to: 'a@example.com' },
		})
		// At the API: a new draft and an edit of a draft are both refused.
		const app = new Hono<{ Variables: { actorId: string; actorType: string } }>()
		app.use('*', async (c, next) => {
			c.set('actorId', s.agent.id)
			c.set('actorType', 'agent')
			await next()
		})
		app.use('/api/*', stopGuard(db as Database))
		app.all('/api/*', (c) => c.json({ ok: true }))
		const send = (method: string, path: string, body: unknown) =>
			app.request(path, {
				method,
				headers: { 'x-workspace-id': s.ws.id, 'content-type': 'application/json' },
				body: JSON.stringify(body),
			})
		expect(
			(await send('POST', '/api/objects', { type: 'task', metadata: { kind: 'email' } })).status,
		).toBe(403)
		expect((await send('PATCH', `/api/objects/${draft?.id}`, { content: 'New text' })).status).toBe(
			403,
		)
		// At the tool door, with and without a session: a draft tool is refused.
		const gmailDraft = (sessionId: string | null) =>
			resolveToolAccess({
				db: db as Database,
				workspaceId: s.ws.id,
				actorId: s.agent.id,
				integrationId: null,
				provider: 'gmail',
				providerLabel: 'Gmail',
				tool: 'gmail__create_draft',
				name: 'create_draft',
				args: { to: 'a@example.com', subject: 'Hi', body: 'Hello' },
				access: 'read_write',
				sessionId,
				door: 'gateway',
			})
		expect((await gmailDraft(session.id)).answer).not.toBe('allow')
		expect((await gmailDraft(null)).answer).toBe('refuse')
	})
})

describe('where a session came from', () => {
	it('flags an event trigger with no stored origin, and a session an unknown trigger started', async () => {
		const s = await setup()
		const trigger = await insertTrigger(db, s.ws.id, getTestActorId(), s.agent.id, {
			type: 'event',
		})
		const session = await insertSession(s, { triggerId: trigger.id })
		expect((await resolveSessionOrigin(db as Database, session.id)).outsideContent).toBe(true)
	})

	it('does not flag a status change inside the workspace, a person or a schedule', async () => {
		const s = await setup()
		const inside = await insertSession(s, {
			config: { origin: { kind: 'status_change', eventAction: 'status_changed' } },
			triggerId: (await insertTrigger(db, s.ws.id, getTestActorId(), s.agent.id, { type: 'event' }))
				.id,
		})
		expect((await resolveSessionOrigin(db as Database, inside.id)).outsideContent).toBe(false)
		const cron = await insertSession(s, {
			triggerId: (
				await insertTrigger(db, s.ws.id, getTestActorId(), s.agent.id, {
					type: 'cron',
					config: { cron: '0 8 * * *' },
				})
			).id,
		})
		expect((await resolveSessionOrigin(db as Database, cron.id)).outsideContent).toBe(false)
	})

	it('carries the flag down to a session another session started', async () => {
		const s = await setup()
		const outside = await insertSession(s, { config: { origin: { kind: 'outside' } } })
		const child = await insertSession(s, { spawnedBySessionId: outside.id })
		const grandchild = await insertSession(s, { spawnedBySessionId: child.id })
		const chain = await resolveSessionOrigin(db as Database, grandchild.id)
		expect(chain.outsideContent).toBe(true)
		expect(chain.starterSessionId).toBe(child.id)
	})

	it('counts a session that cannot be found as outside: it fails closed', async () => {
		const s = await setup()
		const orphan = await insertSession(s, {
			spawnedBySessionId: '00000000-0000-0000-0000-000000000abc',
		})
		expect((await resolveSessionOrigin(db as Database, orphan.id)).outsideContent).toBe(true)
	})
})

describe('the new protections start in shadow', () => {
	it('lets an outside-content write through, notes it, and counts it for the page', async () => {
		const s = await setup()
		const session = await insertSession(s, { config: { origin: { kind: 'outside' } } })
		expect((await writeCall(s, session.id)).answer).toBe('allow')
		const notes = await db
			.select()
			.from(events)
			.where(
				and(eq(events.workspaceId, s.ws.id), eq(events.action, ACCESS_WOULD_HAVE_STOPPED_ACTION)),
			)
		expect(notes).toHaveLength(1)
		// Counted once per agent and day, not once per call.
		await writeCall(s, session.id)
		const counts = await wouldHaveStoppedCounts(db as Database, s.ws.id)
		expect(counts.outside_content).toBe(2)
	})

	it('holds the same write on a card once a person turns the protection on', async () => {
		const s = await setup()
		const session = await insertSession(s, { config: { origin: { kind: 'outside' } } })
		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'outside_content',
			mode: 'on',
			setBy: getTestActorId(),
		})
		const answer = await writeCall(s, session.id)
		expect(answer.answer).toBe('hold')
		const records = await decisionRecords(s.ws.id)
		expect(records.length).toBeGreaterThan(0)
	})

	it('caps an agent at the starting agent’s effective rung once on', async () => {
		const s = await setup()
		const starterAgent = await insertActor(db, { type: 'agent' })
		const starter = await insertSession({ ws: s.ws, agent: starterAgent })
		const child = await insertSession(s, { spawnedBySessionId: starter.id })
		await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: starterAgent.id,
			stoppedBy: getTestActorId(),
		})
		const asked = () =>
			protectionsFor(db as Database, {
				workspaceId: s.ws.id,
				agentId: s.agent.id,
				sessionId: child.id,
				capability: 'tool:linear',
				tag: 'change',
				rung: 'do',
				door: 'gateway',
			})
		expect((await asked()).result.shadowed).toContain('handoff_cap')
		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'handoff_cap',
			mode: 'on',
			setBy: getTestActorId(),
		})
		expect((await asked()).result.rung).toBe('off')
	})

	it('drops a grant to Ask for the rest of the day at the daily cap', async () => {
		const s = await setup()
		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'daily_cap',
			mode: 'on',
			setBy: getTestActorId(),
		})
		const facts = {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			capability: 'send:slack_send_message',
			tag: 'send' as const,
		}
		const ask = () => protectionsFor(db as Database, { ...facts, rung: 'do', door: 'send' })
		expect((await ask()).result.rung).toBe('do')
		await countAllowedCall(db as Database, { ...facts, items: 20 })
		expect((await ask()).result.rung).toBe('ask')
	})

	it('reads the caps a person set for one agent, and the defaults when there is no row', async () => {
		const s = await setup()
		const other = await insertActor(db, { type: 'agent' })
		expect(
			await loadAgentCaps(db as Database, { workspaceId: s.ws.id, agentId: s.agent.id }),
		).toEqual({})
		await db.insert(agentCaps).values({
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			sendCap: 10,
			spendCapNone: true,
			setBy: getTestActorId(),
		})
		expect(
			await loadAgentCaps(db as Database, { workspaceId: s.ws.id, agentId: s.agent.id }),
		).toEqual({ send: 10, spend: null })
		expect(
			await loadAgentCaps(db as Database, { workspaceId: s.ws.id, agentId: other.id }),
		).toEqual({})
		// One row per agent: a second insert for the same agent is refused.
		await expect(
			db.insert(agentCaps).values({ workspaceId: s.ws.id, agentId: s.agent.id, sendCap: 50 }),
		).rejects.toThrow()
	})

	it('holds an agent at its own send cap, and a spend past 500 kr for the day', async () => {
		const s = await setup()
		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'daily_cap',
			mode: 'on',
			setBy: getTestActorId(),
		})
		await db
			.insert(agentCaps)
			.values({ workspaceId: s.ws.id, agentId: s.agent.id, sendCap: 10, setBy: getTestActorId() })
		const send = {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			capability: 'send:slack_send_message',
			tag: 'send' as const,
		}
		const askSend = () => protectionsFor(db as Database, { ...send, rung: 'do', door: 'send' })
		await countAllowedCall(db as Database, { ...send, items: 9 })
		expect((await askSend()).result.rung).toBe('do')
		await countAllowedCall(db as Database, { ...send, items: 1 })
		expect((await askSend()).result.rung).toBe('ask')

		const spend = { workspaceId: s.ws.id, agentId: s.agent.id, tag: 'spend' as const }
		const askSpend = (amount: number) =>
			protectionsFor(db as Database, {
				...spend,
				capability: 'tool:dinero',
				rung: 'do',
				amount,
				door: 'gateway',
			})
		await countSpendAction(db as Database, { ...spend, amount: 400.2 })
		expect(await countSpendToday(db as Database, spend)).toBe(401)
		expect((await askSpend(99)).result.rung).toBe('do')
		expect((await askSpend(100)).result.rung).toBe('ask')
		// A read or a call with no amount adds nothing.
		await countSpendAction(db as Database, { ...spend, tag: 'read' as never, amount: 9999 })
		await countSpendAction(db as Database, { ...spend, amount: null })
		expect(await countSpendToday(db as Database, spend)).toBe(401)
	})

	it('pauses an agent on a burst, with the reason, only once daily cap is on', async () => {
		const s = await setup()
		const kindCall = {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			kind: 'email',
			tag: 'send' as const,
		}
		// In shadow the burst is only logged: the agent is not paused.
		await countKindAction(db as Database, { ...kindCall, items: 20 })
		expect(await isAgentStopped(db as Database, s.ws.id, s.agent.id)).toBe(false)

		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'daily_cap',
			mode: 'on',
			setBy: getTestActorId(),
		})
		await countKindAction(db as Database, { ...kindCall, items: 1 })
		expect(await isAgentStopped(db as Database, s.ws.id, s.agent.id)).toBe(true)
		const [stop] = await db
			.select()
			.from(accessStops)
			.where(and(eq(accessStops.workspaceId, s.ws.id), eq(accessStops.agentId, s.agent.id)))
		expect(stop?.stoppedBy).toBeNull()
		expect(stop?.reason).toContain('actions')
		// One stop state: a second burst call does not add a second row.
		await countKindAction(db as Database, { ...kindCall, items: 1 })
		const rows = await db
			.select()
			.from(accessStops)
			.where(and(eq(accessStops.workspaceId, s.ws.id), eq(accessStops.agentId, s.agent.id)))
		expect(rows).toHaveLength(1)
	})

	it('does not pause a resumed agent again for actions from before the resume', async () => {
		const s = await setup()
		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'daily_cap',
			mode: 'on',
			setBy: getTestActorId(),
		})
		const kindCall = {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			kind: 'email',
			tag: 'send' as const,
		}
		await countKindAction(db as Database, { ...kindCall, items: 20 })
		expect(await isAgentStopped(db as Database, s.ws.id, s.agent.id)).toBe(true)
		await resumeAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			resumedBy: getTestActorId(),
		})
		// One more action: the 20 from before the resume no longer count, so it keeps running.
		await countKindAction(db as Database, { ...kindCall, items: 1 })
		expect(await isAgentStopped(db as Database, s.ws.id, s.agent.id)).toBe(false)
		const rows = await db
			.select()
			.from(accessStops)
			.where(and(eq(accessStops.workspaceId, s.ws.id), eq(accessStops.agentId, s.agent.id)))
		expect(rows).toHaveLength(1)
	})

	it('pauses an agent on a burst of spend, and never a person', async () => {
		const s = await setup()
		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'daily_cap',
			mode: 'on',
			setBy: getTestActorId(),
		})
		await countSpendAction(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			tag: 'spend',
			amount: 2500,
		})
		expect(await isAgentStopped(db as Database, s.ws.id, s.agent.id)).toBe(true)
		const person = getTestActorId()
		await countSpendAction(db as Database, {
			workspaceId: s.ws.id,
			agentId: person,
			tag: 'spend',
			amount: 9000,
		})
		expect(await isAgentStopped(db as Database, s.ws.id, person)).toBe(false)
	})
})

describe('writing to many new recipient domains', () => {
	const domains = (n: number) => Array.from({ length: n }, (_, i) => `a@new-${i}.example.com`)

	it('pauses an agent that writes to many new domains, only once daily cap is on', async () => {
		const s = await setup()
		const call = { workspaceId: s.ws.id, agentId: s.agent.id }
		// One or a few new domains is normal, and in shadow nothing is paused.
		await countNewDomains(db as Database, { ...call, recipients: domains(4) })
		expect(await isAgentStopped(db as Database, s.ws.id, s.agent.id)).toBe(false)
		await countNewDomains(db as Database, { ...call, recipients: domains(8) })
		expect(await isAgentStopped(db as Database, s.ws.id, s.agent.id)).toBe(false)

		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'daily_cap',
			mode: 'on',
			setBy: getTestActorId(),
		})
		await countNewDomains(db as Database, { ...call, recipients: ['a@one-more.example.com'] })
		expect(await isAgentStopped(db as Database, s.ws.id, s.agent.id)).toBe(true)
		const [stop] = await db
			.select()
			.from(accessStops)
			.where(and(eq(accessStops.workspaceId, s.ws.id), eq(accessStops.agentId, s.agent.id)))
		expect(stop?.stoppedBy).toBeNull()
		expect(stop?.reason).toContain('new recipient domains')
	})

	it('counts a domain once, and writing to the same domain again is not new', async () => {
		const s = await setup()
		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'daily_cap',
			mode: 'on',
			setBy: getTestActorId(),
		})
		const call = { workspaceId: s.ws.id, agentId: s.agent.id }
		for (let i = 0; i < 10; i++) {
			await countNewDomains(db as Database, { ...call, recipients: domains(2) })
		}
		expect(await isAgentStopped(db as Database, s.ws.id, s.agent.id)).toBe(false)
	})

	it('tells the owners with a For You card when an agent pauses itself, once', async () => {
		const s = await setup()
		// A card needs a non-human member as its source, and the alert goes to the Chief of Staff.
		const chief = await insertActor(db, { type: 'agent', name: 'Chief of Staff' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: s.ws.id, actorId: chief.id, role: 'member' })
		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'daily_cap',
			mode: 'on',
			setBy: getTestActorId(),
		})
		const call = { workspaceId: s.ws.id, agentId: s.agent.id }
		await countNewDomains(db as Database, { ...call, recipients: domains(6) })
		await countNewDomains(db as Database, { ...call, recipients: domains(7) })
		const autoPause = await db
			.select()
			.from(notifications)
			.where(eq(notifications.workspaceId, s.ws.id))
			.then((rows) =>
				rows.filter((n) => (n.metadata as Record<string, unknown> | null)?.source === 'auto_pause'),
			)
		// The fixture workspace has one human owner: exactly one card for the one pause, never a
		// second for the second call, and one alert for the Chief of Staff.
		const cards = autoPause.filter((n) => n.type === 'needs_input')
		expect(cards).toHaveLength(1)
		expect(cards[0]?.targetActorId).toBe(getTestActorId())
		const alerts = autoPause.filter((n) => n.type === 'alert')
		expect(alerts).toHaveLength(1)
		expect(alerts[0]?.targetActorId).toBe(chief.id)
	})
})

describe('the count a per-day limit reads', () => {
	it('counts actions per agent and kind, items and all, and ignores a read', async () => {
		const s = await setup()
		const other = await insertActor(db, { type: 'agent' })
		const key = { workspaceId: s.ws.id, agentId: s.agent.id, kind: 'tool:linear' }
		expect(await countKindToday(db as Database, key)).toBe(0)
		await countKindAction(db as Database, key)
		await countKindAction(db as Database, { ...key, items: 3 })
		await countKindAction(db as Database, { ...key, tag: 'read', items: 9 })
		expect(await countKindToday(db as Database, key)).toBe(4)
		expect(await countKindToday(db as Database, { ...key, kind: 'tool:slack' })).toBe(0)
		expect(await countKindToday(db as Database, { ...key, agentId: other.id })).toBe(0)
	})

	it('a tool call that goes through counts once against its kind', async () => {
		const s = await setup()
		const session = await insertSession(s)
		expect((await writeCall(s, session.id)).answer).toBe('allow')
		expect(
			await countKindToday(db as Database, {
				workspaceId: s.ws.id,
				agentId: s.agent.id,
				kind: 'tool:linear',
			}),
		).toBe(1)
	})
})

describe('one record for a refusal, repeats counted on it', () => {
	it('writes one record when a looping agent is refused again and again', async () => {
		const s = await setup()
		const session = await insertSession(s)
		await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			stoppedBy: getTestActorId(),
		})
		for (let i = 0; i < 5; i++) await writeCall(s, session.id)
		const records = await decisionRecords(s.ws.id)
		expect(records).toHaveLength(1)
		// The record is never edited (events is append-only): repeats are rows under it.
		expect(
			await countGateRepeats(db as Database, {
				workspaceId: s.ws.id,
				decisionEventId: records[0]?.id as number,
			}),
		).toBe(5)
	})
})

describe('how a gated tool call ended', () => {
	const followUps = (workspaceId: string) =>
		db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, workspaceId), eq(events.action, GATE_FOLLOW_UP_ACTION)))

	it('files an allowed call under a decision, and the ending lands on it', async () => {
		const s = await setup()
		const session = await insertSession(s)
		const answer = await writeCall(s, session.id)
		expect(answer.answer).toBe('allow')
		expect(answer.decisionEventId).toEqual(expect.any(Number))
		await recordToolEnding(db as Database, {
			workspaceId: s.ws.id,
			actorId: s.agent.id,
			decisionEventId: answer.decisionEventId,
			ending: 'done',
			reference: 'ISS-1',
		})
		const [followUp] = await followUps(s.ws.id)
		expect(followUp?.data).toMatchObject({
			kind: 'outcome',
			causeEventId: answer.decisionEventId,
			payload: { outcome: 'done', done: 'verified', reference: 'ISS-1' },
		})
	})

	it('writes one refused ending on a refused call, with no message text', async () => {
		const s = await setup()
		const session = await insertSession(s)
		await stopAgent(db as Database, {
			workspaceId: s.ws.id,
			agentId: s.agent.id,
			stoppedBy: getTestActorId(),
		})
		const answer = await writeCall(s, session.id)
		expect(answer.answer).toBe('refuse')
		const rows = await followUps(s.ws.id)
		expect(rows).toHaveLength(1)
		expect(rows[0]?.data).toMatchObject({
			causeEventId: answer.decisionEventId,
			payload: { kind: 'outcome', outcome: 'refused', done: 'unverified' },
		})
		expect(JSON.stringify(rows[0]?.data)).not.toContain('Fix login')
	})
})

describe('a change to access is for a person', () => {
	it('counts an agent’s try in shadow, and refuses it once on; a person is never asked', async () => {
		const s = await setup()
		const ask = (actorType: string) =>
			agentAccessChangeBlocked(db as Database, {
				workspaceId: s.ws.id,
				actorId: s.agent.id,
				actorType,
				kind: 'connect_integration',
			})
		expect(await ask('agent')).toBe(false)
		const tries = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, s.ws.id), eq(events.action, ACCESS_CHANGE_REFUSED_ACTION)))
		expect(tries).toHaveLength(1)
		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'person_only_changes',
			mode: 'on',
			setBy: getTestActorId(),
		})
		expect(await ask('agent')).toBe(true)
		expect(await ask('human')).toBe(false)
	})

	it('knows every protection the table allows', () => {
		expect([...PROTECTION_IDS].sort()).toEqual(
			[
				'batch_hold',
				'daily_cap',
				'handoff_cap',
				'outside_content',
				'person_only_changes',
				'stopped',
			].sort(),
		)
	})
})
