import '../../lib/prospekt'
// Outsider sign-in on real Postgres: a person with no workspace confirms their email through a
// signed link and gets exactly one workspace. The email send and PostHog are mocked at the module
// boundary so the link can be read back; everything else is the real route and database.

import { randomUUID } from 'node:crypto'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { workspaceMembers, workspaces } from '@maskin/db/schema'
import { MCP_OAUTH_CLAUDE_CLIENT_ID } from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { insertActor } from '../factories'
import { db } from './global-setup'

const { capturePosthogEvent, sendOutsiderVerifyEmail } = vi.hoisted(() => ({
	capturePosthogEvent: vi.fn().mockResolvedValue(undefined),
	sendOutsiderVerifyEmail: vi.fn().mockResolvedValue(true),
}))
vi.mock('../../lib/analytics/posthog', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/analytics/posthog')>()),
	capturePosthogEvent,
}))
vi.mock('@maskin/email', async (importOriginal) => ({
	...(await importOriginal<typeof import('@maskin/email')>()),
	sendOutsiderVerifyEmail,
}))

const { default: oauthRoutes } = await import('../../routes/oauth')
const { signOutsiderVerifyToken } = await import('@prospekt/api/outsider-signin')
const { AgentStorageManager } = await import('../../services/agent-storage')

const SECRET = 'outsider-test-secret-0123456789abcdef-0123'
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'

function memoryStorage(): StorageProvider {
	const store = new Map<string, Buffer>()
	return {
		async put(key, data) {
			store.set(key, Buffer.isBuffer(data) ? data : Buffer.from(data as Uint8Array))
		},
		async get(key) {
			const buf = store.get(key)
			if (!buf) throw new Error(`Not found: ${key}`)
			return buf
		},
		async list(prefix) {
			return [...store.keys()].filter((k) => k.startsWith(prefix))
		},
		async listWithMetadata(prefix) {
			return [...store.entries()]
				.filter(([k]) => k.startsWith(prefix))
				.map(([key, buf]) => ({ key, size: buf.length }))
		},
		async delete(key) {
			store.delete(key)
		},
		async exists(key) {
			return store.has(key)
		},
		async ensureBucket() {},
	}
}

/** The oauth routes with the caller taken from a header, so each test acts as its own person. */
function appFor() {
	const app = new OpenAPIHono<{ Variables: Record<string, unknown> }>()
	const agentStorage = new AgentStorageManager(memoryStorage(), db)
	app.use('*', async (c, next) => {
		c.set('db', db as Database)
		c.set('actorId', c.req.header('x-test-actor'))
		c.set('actorType', 'human')
		c.set('sessionManager', { createSession: async () => ({}), stopSession: async () => {} })
		c.set('agentStorage', agentStorage)
		await next()
	})
	app.route('/api/oauth', oauthRoutes as never)
	return app
}

function post(app: ReturnType<typeof appFor>, actorId: string, path: string, body: unknown) {
	return app.request(`/api/oauth${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-test-actor': actorId },
		body: JSON.stringify(body),
	})
}

function authorizeBody() {
	return {
		response_type: 'code',
		client_id: MCP_OAUTH_CLAUDE_CLIENT_ID,
		redirect_uri: REDIRECT,
		code_challenge: CHALLENGE,
		code_challenge_method: 'S256',
		state: 'state-abcdef123456',
		resource: 'https://maskin.test/mcp',
	}
}

async function membershipsOf(actorId: string) {
	return db.select().from(workspaceMembers).where(eq(workspaceMembers.actorId, actorId))
}

async function stranger() {
	return insertActor(db, { type: 'human', email: `new-${randomUUID().slice(0, 8)}@example.com` })
}

beforeEach(() => {
	vi.stubEnv('MASKIN_MCP_OAUTH_ENABLED', 'true')
	vi.stubEnv('MASKIN_OAUTH_ISSUER', 'https://maskin.test')
	vi.stubEnv('MASKIN_OUTSIDER_ACCESS_ENABLED', 'true')
	vi.stubEnv('EMAIL_STOP_LINK_SECRET', SECRET)
	vi.stubEnv('APP_URL', 'https://maskin.test')
	capturePosthogEvent.mockClear()
	sendOutsiderVerifyEmail.mockClear()
})

afterEach(() => {
	vi.unstubAllEnvs()
})

describe('POST /api/oauth/outsider/verify', () => {
	it('makes one workspace, owned by the person, and fires one counts-only event', async () => {
		const app = appFor()
		const person = await stranger()
		expect(await membershipsOf(person.id)).toHaveLength(0)

		const res = await post(app, person.id, '/outsider/verify', {
			token: signOutsiderVerifyToken(person.id, person.email as string),
		})

		expect(res.status).toBe(200)
		const { workspace_id } = await res.json()
		const members = await membershipsOf(person.id)
		expect(members.map((m) => m.workspaceId)).toContain(workspace_id)
		expect(members.find((m) => m.workspaceId === workspace_id)?.role).toBe('owner')
		const events = capturePosthogEvent.mock.calls.filter(
			([name]) => name === 'mcp_oauth_outsider_workspace_created',
		)
		expect(events).toHaveLength(1)
		expect(JSON.stringify(events[0])).not.toContain(person.email as string)
	})

	it('gives one workspace for a double submit and for parallel submits', async () => {
		const app = appFor()
		const person = await stranger()
		const token = signOutsiderVerifyToken(person.id, person.email as string)

		const results = await Promise.all(
			Array.from({ length: 4 }, () => post(app, person.id, '/outsider/verify', { token })),
		)
		const again = await post(app, person.id, '/outsider/verify', { token })

		const ids = new Set<string>()
		for (const res of [...results, again]) {
			expect(res.status).toBe(200)
			ids.add((await res.json()).workspace_id)
		}
		expect(ids.size).toBe(1)
		const owned = await db.select().from(workspaces).where(eq(workspaces.createdBy, person.id))
		expect(owned).toHaveLength(1)
		expect(
			capturePosthogEvent.mock.calls.filter(
				([name]) => name === 'mcp_oauth_outsider_workspace_created',
			),
		).toHaveLength(1)
	})

	it('creates nothing for a link made for another account', async () => {
		const app = appFor()
		const person = await stranger()
		const other = await stranger()

		const res = await post(app, person.id, '/outsider/verify', {
			token: signOutsiderVerifyToken(other.id, other.email as string),
		})

		expect(res.status).toBe(400)
		expect(await membershipsOf(person.id)).toHaveLength(0)
		expect(await membershipsOf(other.id)).toHaveLength(0)
	})

	it('creates nothing for an expired link or a changed address', async () => {
		const app = appFor()
		const person = await stranger()

		const expired = await post(app, person.id, '/outsider/verify', {
			token: signOutsiderVerifyToken(person.id, person.email as string, Date.now() - 2 * 3_600_000),
		})
		const moved = await post(app, person.id, '/outsider/verify', {
			token: signOutsiderVerifyToken(person.id, 'someone-else@example.com'),
		})

		expect(expired.status).toBe(400)
		expect(moved.status).toBe(400)
		expect(await membershipsOf(person.id)).toHaveLength(0)
	})

	it('answers 404 and creates nothing when the link secret is not set', async () => {
		const app = appFor()
		const person = await stranger()
		const token = signOutsiderVerifyToken(person.id, person.email as string)
		vi.stubEnv('EMAIL_STOP_LINK_SECRET', '')

		const res = await post(app, person.id, '/outsider/verify', { token })

		expect(res.status).toBe(404)
		expect(await membershipsOf(person.id)).toHaveLength(0)
	})

	it('answers 404 and creates nothing while the setting is off', async () => {
		const app = appFor()
		const person = await stranger()
		const token = signOutsiderVerifyToken(person.id, person.email as string)
		vi.stubEnv('MASKIN_OUTSIDER_ACCESS_ENABLED', '')

		const res = await post(app, person.id, '/outsider/verify', { token })

		expect(res.status).toBe(404)
		expect(await membershipsOf(person.id)).toHaveLength(0)
	})
})

describe('POST /api/oauth/outsider/link', () => {
	it('emails a link to the account address that returns to the consent page', async () => {
		const app = appFor()
		const person = await stranger()

		const res = await post(app, person.id, '/outsider/link', authorizeBody())

		expect(res.status).toBe(200)
		expect(sendOutsiderVerifyEmail).toHaveBeenCalledTimes(1)
		const { to, verifyUrl } = sendOutsiderVerifyEmail.mock.calls[0]?.[0] as {
			to: string
			verifyUrl: string
		}
		expect(to).toBe(person.email)
		const url = new URL(verifyUrl)
		expect(url.origin + url.pathname).toBe('https://maskin.test/oauth/authorize')
		expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT)
		expect(url.searchParams.get('verify')).toBeTruthy()
		expect(await membershipsOf(person.id)).toHaveLength(0)
	})

	it('refuses a person who already has a workspace and sends nothing', async () => {
		const app = appFor()
		const person = await stranger()
		await post(app, person.id, '/outsider/verify', {
			token: signOutsiderVerifyToken(person.id, person.email as string),
		})

		const res = await post(app, person.id, '/outsider/link', authorizeBody())

		expect(res.status).toBe(409)
		expect(sendOutsiderVerifyEmail).not.toHaveBeenCalled()
	})

	it('answers 404 and sends nothing while the setting is off', async () => {
		const app = appFor()
		const person = await stranger()
		vi.stubEnv('MASKIN_OUTSIDER_ACCESS_ENABLED', '')

		const res = await post(app, person.id, '/outsider/link', authorizeBody())

		expect(res.status).toBe(404)
		expect(sendOutsiderVerifyEmail).not.toHaveBeenCalled()
	})

	it('refuses a request for an app Maskin has not approved', async () => {
		const app = appFor()
		const person = await stranger()

		const res = await post(app, person.id, '/outsider/link', {
			...authorizeBody(),
			client_id: 'https://evil.example/c.json',
		})

		expect(res.status).toBe(400)
		expect(sendOutsiderVerifyEmail).not.toHaveBeenCalled()
	})

	it('sends one link a minute per address and answers 429 to a second', async () => {
		const app = appFor()
		const person = await stranger()

		const first = await post(app, person.id, '/outsider/link', authorizeBody())
		const second = await post(app, person.id, '/outsider/link', authorizeBody())

		expect(first.status).toBe(200)
		expect(second.status).toBe(429)
		expect(second.headers.get('retry-after')).toBe('60')
		expect(sendOutsiderVerifyEmail).toHaveBeenCalledTimes(1)
	})

	it('answers 404 and sends nothing when the link secret is not set', async () => {
		const app = appFor()
		const person = await stranger()
		vi.stubEnv('EMAIL_STOP_LINK_SECRET', '')

		const res = await post(app, person.id, '/outsider/link', authorizeBody())

		// With no secret the setting acts as off, so the route does not exist.
		expect(res.status).toBe(404)
		expect(sendOutsiderVerifyEmail).not.toHaveBeenCalled()
	})

	// Keep this last in the file: it uses up the per-caller-address window for every test after it.
	it('answers 429 once one caller address has asked ten times in ten minutes', async () => {
		const app = appFor()
		const statuses: number[] = []
		for (let i = 0; i < 11; i++) {
			const person = await stranger()
			statuses.push((await post(app, person.id, '/outsider/link', authorizeBody())).status)
		}

		expect(statuses.at(-1)).toBe(429)
		expect(statuses.filter((s) => s === 200).length).toBeLessThan(11)
	})
})
