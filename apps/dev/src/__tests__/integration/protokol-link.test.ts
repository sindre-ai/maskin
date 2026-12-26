import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { events, integrations, objects } from '@maskin/db/schema'
import { PROTOKOL_CONNECT_REDIRECT_URIS } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { insertWorkspace } from '../factories'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

// Protokol Cloud linked to a workspace, against real Postgres: the owner approves, Protokol trades the code for the
// webhook URL and secret, then each signed delivery becomes one knowledge object (doc_type decision_record) marked self-reported.

const TEST_ENCRYPTION_KEY = randomBytes(32).toString('hex')
const REDIRECT = PROTOKOL_CONNECT_REDIRECT_URIS[0] as string

const { default: protokolRoutes, protokolWebhookApp } = await import(
	'../../routes/integrations-protokol'
)

function buildApp() {
	return createIntegrationApp(
		{ path: '/api/integrations/protokol', module: protokolRoutes },
		{ path: '/api/webhooks/protokol', module: protokolWebhookApp },
	)
}
type App = ReturnType<typeof buildApp>

function pkce() {
	const verifier = randomBytes(32).toString('base64url')
	return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

const record = (overrides: Record<string, unknown> = {}) => ({
	record_id: randomUUID(),
	format_version: 1,
	what: 'Cancel the supplier contract',
	decider: 'A person',
	assumptions: ['Another supplier can start in May'],
	reversal_criteria: 'Price rises above 10 percent',
	review_date: '2027-02-01',
	allowed_by: 'Owner yes in chat',
	colour: 'red',
	factors: {
		risk: 'high',
		money: 'high',
		people_affected: 'medium',
		impact: 'high',
		hard_to_undo: 'high',
	},
	status: 'decided',
	...overrides,
})

describe('Protokol link', () => {
	const previous: Record<string, string | undefined> = {}
	const ENV = { INTEGRATION_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY, CORS_ORIGIN: 'http://maskin.test' }

	beforeAll(() => {
		for (const [key, value] of Object.entries(ENV)) {
			previous[key] = process.env[key]
			process.env[key] = value
		}
	})
	afterAll(() => {
		for (const key of Object.keys(ENV)) {
			if (previous[key] === undefined) delete process.env[key]
			else process.env[key] = previous[key]
		}
	})

	async function link(app: App, workspaceId: string) {
		const { verifier, challenge } = pkce()
		const res = await app.request(
			new Request('http://localhost/api/integrations/protokol/authorize', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': workspaceId },
				body: JSON.stringify({
					state: 'state-1234',
					redirect_uri: REDIRECT,
					code_challenge: challenge,
					code_challenge_method: 'S256',
				}),
			}),
		)
		expect(res.status).toBe(200)
		const { redirect_url } = (await res.json()) as { redirect_url: string }
		const code = new URL(redirect_url).searchParams.get('code') ?? ''
		const exchanged = await app.request(
			new Request('http://localhost/api/integrations/protokol/exchange', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code, code_verifier: verifier }),
			}),
		)
		expect(exchanged.status).toBe(200)
		const body = (await exchanged.json()) as {
			webhook_url: string
			secret: string
			maskin_user_id: string
		}
		// The approving person's Maskin user id comes back so Protokol Cloud can keep it on their account row.
		expect(body.maskin_user_id).toBe(getTestActorId())
		return { token: body.webhook_url.split('/').pop() as string, secret: body.secret }
	}

	function deliver(
		app: App,
		link: { token: string; secret: string },
		payload: unknown,
		opts: { event?: string; deliveryId?: string; secret?: string } = {},
	) {
		const body = JSON.stringify(payload)
		const timestamp = String(Math.floor(Date.now() / 1000))
		const signature = `sha256=${createHmac('sha256', opts.secret ?? link.secret)
			.update(`${timestamp}.${body}`)
			.digest('hex')}`
		return app.request(
			new Request(`http://localhost/api/webhooks/protokol/${link.token}`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-protokol-signature': signature,
					'x-protokol-timestamp': timestamp,
					'x-protokol-event': opts.event ?? 'decision.created',
					'x-protokol-delivery-id': opts.deliveryId ?? randomUUID(),
				},
				body,
			}),
		)
	}

	const decisions = (workspaceId: string) =>
		db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), eq(objects.type, 'knowledge')))

	it('turns one logged decision into one self-reported knowledge object with colour and factors', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const app = buildApp()
		const linked = await link(app, ws.id)
		const payload = record()

		const res = await deliver(app, linked, payload)
		expect(res.status).toBe(200)

		const rows = await decisions(ws.id)
		expect(rows).toHaveLength(1)
		expect(rows[0]?.title).toBe('Cancel the supplier contract')
		expect(rows[0]?.type).toBe('knowledge')
		expect(rows[0]?.status).toBe('draft')
		expect(rows[0]?.metadata).toMatchObject({
			doc_type: 'decision_record',
			summary: 'Cancel the supplier contract',
			source: 'protokol',
			self_reported: true,
			decision_status: 'decided',
			external_id: payload.record_id,
			colour: 'red',
			factors: payload.factors,
		})
		const [event] = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, ws.id), eq(events.entityType, 'knowledge')))
		// The event carries categories only, never the decision text.
		expect(JSON.stringify(event?.data)).not.toContain('supplier')
	})

	it('updates the same object when Protokol sends the outcome back, and ignores a repeated delivery', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const app = buildApp()
		const linked = await link(app, ws.id)
		const payload = record()
		const deliveryId = randomUUID()

		await deliver(app, linked, payload, { deliveryId })
		const again = await deliver(app, linked, payload, { deliveryId })
		expect(((await again.json()) as { skipped?: boolean }).skipped).toBe(true)

		const answered = { ...payload, outcome: 'good', status: 'checked' }
		expect((await deliver(app, linked, answered, { event: 'decision.updated' })).status).toBe(200)

		const rows = await decisions(ws.id)
		expect(rows).toHaveLength(1)
		expect(rows[0]?.status).toBe('draft')
		expect(rows[0]?.metadata).toMatchObject({ outcome: 'good', decision_status: 'checked' })

		// A reversed decision is deprecated, still the same object.
		const reversed = { ...payload, status: 'reversed' }
		expect((await deliver(app, linked, reversed, { event: 'decision.updated' })).status).toBe(200)
		const after = await decisions(ws.id)
		expect(after).toHaveLength(1)
		expect(after[0]?.status).toBe('deprecated')
	})

	it('refuses a delivery signed with the wrong secret and writes nothing', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const app = buildApp()
		const linked = await link(app, ws.id)
		const res = await deliver(app, linked, record(), { secret: 'not-the-secret' })
		expect(res.status).toBe(401)
		expect(await decisions(ws.id)).toHaveLength(0)
	})

	it('never touches another source or another workspace, even for the same record id', async () => {
		const wsA = await insertWorkspace(db, getTestActorId())
		const wsB = await insertWorkspace(db, getTestActorId())
		const app = buildApp()
		const linkedA = await link(app, wsA.id)
		const recordId = randomUUID()
		// A decision that came from a card answer, and an ordinary knowledge page, both with the id Protokol is about
		// to send. Neither may be matched or changed.
		await db.insert(objects).values([
			{
				workspaceId: wsA.id,
				type: 'decision',
				title: 'Card answer',
				status: 'decided',
				metadata: { source: 'card_answer', external_id: recordId },
				createdBy: getTestActorId(),
			},
			{
				workspaceId: wsA.id,
				type: 'knowledge',
				title: 'Written by hand',
				status: 'draft',
				metadata: { doc_type: 'note', source: 'protokol', external_id: recordId },
				createdBy: getTestActorId(),
			},
		])

		await deliver(app, linkedA, record({ record_id: recordId }))

		const rowsA = await db.select().from(objects).where(eq(objects.workspaceId, wsA.id))
		expect(rowsA).toHaveLength(3)
		expect(rowsA.find((r) => r.type === 'decision')?.title).toBe('Card answer')
		expect(rowsA.find((r) => r.title === 'Written by hand')?.status).toBe('draft')
		expect(
			rowsA.filter((r) => (r.metadata as { doc_type?: string }).doc_type === 'decision_record'),
		).toHaveLength(1)
		expect(await decisions(wsB.id)).toHaveLength(0)
	})

	it('accepts a decision whose text holds replacement patterns such as $& and $$', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const app = buildApp()
		const linked = await link(app, ws.id)
		const res = await deliver(app, linked, record({ what: "Pay $& and $' and $$ on the $` deal" }))
		expect(res.status).toBe(200)
		expect(await decisions(ws.id)).toHaveLength(1)
	})

	it('skips an event type it does not know and rejects a malformed record', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const app = buildApp()
		const linked = await link(app, ws.id)
		const unknown = await deliver(app, linked, record(), { event: 'decision.deleted' })
		expect(((await unknown.json()) as { skipped?: string }).skipped).toBe('unhandled_event')
		const bad = await deliver(app, linked, record({ colour: 'purple' }))
		expect(bad.status).toBe(400)
		expect(await decisions(ws.id)).toHaveLength(0)
	})

	it('stops new records when unlinked and keeps the old ones', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const app = buildApp()
		const linked = await link(app, ws.id)
		await deliver(app, linked, record())

		const res = await app.request(
			new Request('http://localhost/api/integrations/protokol/unlink', {
				method: 'POST',
				headers: { 'X-Workspace-Id': ws.id },
			}),
		)
		expect(res.status).toBe(200)
		expect(((await res.json()) as { unlinked: number }).unlinked).toBe(1)

		expect((await deliver(app, linked, record())).status).toBe(404)
		expect(await decisions(ws.id)).toHaveLength(1)
		const [row] = await db
			.select()
			.from(integrations)
			.where(and(eq(integrations.workspaceId, ws.id), eq(integrations.provider, 'protokol')))
		expect(row?.status).toBe('revoked')
	})

	it('refuses a second link while one is active, and a redirect that is not Protokol', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const app = buildApp()
		await link(app, ws.id)
		const post = (redirect_uri: string) =>
			app.request(
				new Request('http://localhost/api/integrations/protokol/authorize', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': ws.id },
					body: JSON.stringify({
						state: 'state-1234',
						redirect_uri,
						code_challenge: pkce().challenge,
						code_challenge_method: 'S256',
					}),
				}),
			)
		expect((await post(REDIRECT)).status).toBe(409)
		const other = await insertWorkspace(db, getTestActorId())
		const res = await app.request(
			new Request('http://localhost/api/integrations/protokol/authorize', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': other.id },
				body: JSON.stringify({
					state: 'state-1234',
					redirect_uri: 'https://evil.example/connect/maskin',
					code_challenge: pkce().challenge,
					code_challenge_method: 'S256',
				}),
			}),
		)
		expect(res.status).toBe(400)
	})
})
