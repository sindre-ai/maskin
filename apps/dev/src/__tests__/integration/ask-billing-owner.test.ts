// A member who cannot change the plan asks the people who can (task "Add Ask billing owner for
// blocked members"): one For You card per owner and admin, once per person and billing period.
// The route is built by hand, so this also proves its gate: a viewer and an owner or admin are
// refused.

import { OpenAPIHono } from '@hono/zod-openapi'
import { authMiddleware } from '@maskin/auth'
import { notifications, workspaceMembers, workspaces } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApiError, mapStatusToCode } from '../../lib/errors'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import { askBillingOwner } from '../../services/ask-billing-owner'
import { insertActor, insertWorkspace } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

// The mail is injected into the service, not mocked at the package: the shared integration setup
// has already loaded @maskin/email by the time a test file registers its mocks. The route itself
// sends through the real package, which does nothing without a mail key, so the route tests look
// at the cards and the service tests look at the mail.
const sendEmailMock = vi.fn(async (_p: { to: string; subject: string; text: string }) => true)

const { default: billingRoutes } = await import('../../routes/billing')

function createApp() {
	const app = new OpenAPIHono()
	app.use('*', authMiddleware(db, { cacheTtlMs: 0 }))
	app.use('*', async (c, next) => {
		c.set('db' as never, db as never)
		await next()
	})
	app.onError((err, c) => {
		if ('status' in err && typeof err.status === 'number') {
			return c.json(createApiError(mapStatusToCode(err.status), err.message), err.status as 400)
		}
		throw err
	})
	app.route('/api/billing', billingRoutes as never)
	return app
}

describe('POST /api/billing/ask-owner', () => {
	let previousFeatures: string | undefined
	let workspaceId: string
	let ownerId: string
	let adminId: string
	let memberId: string
	let memberKey: string
	let viewerKey: string
	let ownerKey: string
	let otherMemberKey: string

	function setFlag(on: boolean) {
		process.env.FF_WORKSPACE_FEATURES = on ? `${workspaceId}:ask-billing-owner` : ''
		_resetFeatureFlagConfig()
	}
	afterEach(() => {
		if (previousFeatures === undefined) Reflect.deleteProperty(process.env, 'FF_WORKSPACE_FEATURES')
		else process.env.FF_WORKSPACE_FEATURES = previousFeatures
		_resetFeatureFlagConfig()
	})

	const auth = (key: string) => ({ Authorization: `Bearer ${key}`, 'x-workspace-id': workspaceId })
	const usage = (key: string) => createApp().request(jsonGet('/api/billing/usage', auth(key)))
	const ask = (key: string) =>
		createApp().request(jsonRequest('POST', '/api/billing/ask-owner', {}, auth(key)))
	const cards = (requesterId: string) =>
		db
			.select()
			.from(notifications)
			.where(
				and(
					eq(notifications.workspaceId, workspaceId),
					eq(notifications.sourceActorId, requesterId),
					eq(notifications.type, 'needs_input'),
				),
			)

	beforeEach(async () => {
		ownerId = getTestActorId()
		ownerKey = 'ank_testintegration'
		workspaceId = (await insertWorkspace(db, ownerId, { name: 'Acme', enterpriseGranted: false }))
			.id
		previousFeatures = process.env.FF_WORKSPACE_FEATURES
		setFlag(true)

		const admin = await insertActor(db, { name: 'Ada Admin', email: 'ada@test.com' })
		adminId = admin.id
		await db.insert(workspaceMembers).values({ workspaceId, actorId: admin.id, role: 'admin' })

		const member = await insertActor(db, { name: 'Mia Member', email: 'mia@test.com' })
		memberId = member.id
		memberKey = member.apiKey
		await db.insert(workspaceMembers).values({ workspaceId, actorId: member.id, role: 'member' })

		const other = await insertActor(db, { name: 'Otto Other', email: 'otto@test.com' })
		otherMemberKey = other.apiKey
		await db.insert(workspaceMembers).values({ workspaceId, actorId: other.id, role: 'member' })

		const viewer = await insertActor(db, { name: 'Vera Viewer' })
		viewerKey = viewer.apiKey
		await db.insert(workspaceMembers).values({ workspaceId, actorId: viewer.id, role: 'viewer' })
	})

	it('writes one For You card for each owner and admin, never a plain member', async () => {
		const res = await ask(memberKey)

		expect(res.status).toBe(200)
		const body = (await res.json()) as { status: string; notified: number }
		expect(body.status).toBe('asked')
		const rows = await cards(memberId)
		const targets = rows.map((r) => r.targetActorId).sort()
		expect(targets).toEqual([ownerId, adminId].sort())
		for (const row of rows) {
			expect(row.title).toBe('Mia asks you to choose a plan')
			expect((row.metadata as Record<string, unknown>).kind).toBe('for_you')
		}
	})

	it('sends nothing the second time in the same period, and a different member still can ask', async () => {
		await ask(memberKey)

		const again = await ask(memberKey)
		expect(again.status).toBe(200)
		expect(((await again.json()) as { status: string }).status).toBe('already_asked')
		expect(await cards(memberId)).toHaveLength(2)

		const other = await ask(otherMemberKey)
		expect(((await other.json()) as { status: string }).status).toBe('asked')
	})

	it('asks again in the next billing period', async () => {
		await ask(memberKey)
		await db
			.update(workspaces)
			.set({
				settings: { billing: { plan: 'pro', status: 'active', period_start: 1_700_000_000 } },
			})
			.where(eq(workspaces.id, workspaceId))

		const next = await ask(memberKey)

		expect(((await next.json()) as { status: string }).status).toBe('asked')
		expect(await cards(memberId)).toHaveLength(4)
	})

	it('words a paid plan as change the plan', async () => {
		await db
			.update(workspaces)
			.set({
				settings: { billing: { plan: 'pro', status: 'active', period_start: 1_700_000_000 } },
			})
			.where(eq(workspaces.id, workspaceId))

		await ask(memberKey)

		expect((await cards(memberId))[0]?.title).toBe('Mia asks you to change the plan')
	})

	it('answers 404, and writes nothing, with the flag off', async () => {
		setFlag(false)

		const res = await ask(memberKey)

		expect(res.status).toBe(404)
		expect(await cards(memberId)).toHaveLength(0)
	})

	it('does not ask again after a recipient deletes the card', async () => {
		await ask(memberKey)
		await db.delete(notifications).where(eq(notifications.workspaceId, workspaceId))

		const again = await ask(memberKey)

		expect(((await again.json()) as { status: string }).status).toBe('already_asked')
		expect(await cards(memberId)).toHaveLength(0)
	})

	it('names the billing owner on the usage read for a member only, and only with the flag on', async () => {
		const asMember = (await (await usage(memberKey)).json()) as Record<string, unknown>
		expect(asMember.ask_owner).toEqual({ owner_name: expect.any(String) })

		const asOwner = (await (await usage(ownerKey)).json()) as Record<string, unknown>
		expect(asOwner).not.toHaveProperty('ask_owner')
		const asViewer = (await (await usage(viewerKey)).json()) as Record<string, unknown>
		expect(asViewer).not.toHaveProperty('ask_owner')

		setFlag(false)
		const flagOff = (await (await usage(memberKey)).json()) as Record<string, unknown>
		expect(flagOff).not.toHaveProperty('ask_owner')
	})

	it('refuses a viewer', async () => {
		expect((await ask(viewerKey)).status).toBe(403)
	})

	it('refuses an owner, who can manage billing themselves', async () => {
		const res = await ask(ownerKey)

		expect(res.status).toBe(400)
		expect(await cards(ownerId)).toHaveLength(0)
	})

	it('answers 409 when the asker is the only person who could be told', async () => {
		await db.delete(workspaceMembers).where(eq(workspaceMembers.actorId, adminId))
		await db.delete(workspaceMembers).where(eq(workspaceMembers.actorId, ownerId))
		await db.update(workspaces).set({ billingOwnerId: null }).where(eq(workspaces.id, workspaceId))

		const res = await ask(memberKey)

		expect(res.status).toBe(409)
	})
})

describe('askBillingOwner mail', () => {
	let workspaceId: string
	let memberId: string

	const run = (over: { plan?: string; periodKey?: string } = {}) =>
		askBillingOwner(
			{ db, workspaceId, requesterId: memberId, plan: 'trial', periodKey: 'none', ...over },
			{ env: { NODE_ENV: 'test' }, send: sendEmailMock },
		)

	beforeEach(async () => {
		sendEmailMock.mockReset()
		sendEmailMock.mockResolvedValue(true)
		workspaceId = (await insertWorkspace(db, getTestActorId(), { name: 'Acme' })).id
		const admin = await insertActor(db, { name: 'Ada Admin', email: 'ada@test.com' })
		await db.insert(workspaceMembers).values({ workspaceId, actorId: admin.id, role: 'admin' })
		const member = await insertActor(db, { name: 'Mia Member', email: 'mia@test.com' })
		memberId = member.id
		await db.insert(workspaceMembers).values({ workspaceId, actorId: member.id, role: 'member' })
	})

	it('mails the owner and the admin, never the person asking', async () => {
		const res = await run()

		expect(res).toEqual({ status: 'asked', notified: 2 })
		const to = sendEmailMock.mock.calls.map((c) => c[0].to)
		expect(to).toHaveLength(2)
		expect(to).toContain('ada@test.com')
		expect(to).not.toContain('mia@test.com')
		const mail = sendEmailMock.mock.calls.find((c) => c[0].to === 'ada@test.com')?.[0]
		expect(mail?.subject).toBe('Mia asks you to choose a plan on Maskin')
		expect(mail?.text).toContain('Hey Ada,')
		expect(mail?.text).toContain('Choose a plan:')
		expect(mail?.text).not.toMatch(/token|top-up|\$|dkk/i)
	})

	it('sends nothing on the second ask in the same period', async () => {
		await run()
		sendEmailMock.mockClear()

		expect(await run()).toEqual({ status: 'already_asked', notified: 0 })
		expect(sendEmailMock).not.toHaveBeenCalled()
	})

	it('keeps the cards when a mail fails', async () => {
		sendEmailMock.mockRejectedValue(new Error('provider down'))

		const res = await run()

		expect(res.status).toBe('asked')
		const rows = await db
			.select()
			.from(notifications)
			.where(
				and(eq(notifications.workspaceId, workspaceId), eq(notifications.sourceActorId, memberId)),
			)
		expect(rows).toHaveLength(2)
	})
})
