import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	agentSkills,
	pendingItemChanges,
	workspaceMembers,
	workspaceSkills,
} from '@maskin/db/schema'
import type { PgNotifyBridge } from '@maskin/realtime'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { validationFailureHook } from '../../lib/errors'
import { insertActor, insertWorkspace } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

/**
 * The lock on a workspace skill, against real Postgres (bet "Lock items against agent changes",
 * task "Extend the lock to skills"): a person turns Lock on, an agent's PUT is kept as one pending
 * change a person approves once, an agent's DELETE or upload is refused outright, and a per-agent
 * skill file or attachment follows its agent's lock.
 */

const { captureMock } = vi.hoisted(() => ({ captureMock: vi.fn().mockResolvedValue('sent') }))
vi.mock('../../lib/analytics/posthog', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/analytics/posthog')>()),
	capturePosthogEvent: captureMock,
}))

const { default: workspaceSkillsRoutes } = await import('../../routes/workspace-skills')
const { default: agentSkillsRoutes } = await import('../../routes/agent-skills')
const { default: attachmentRoutes } = await import('../../routes/agent-skill-attachments')
const { default: pendingRoutes } = await import('../../routes/pending-item-changes')

const putWorkspaceSkill = vi.fn().mockResolvedValue(undefined)
const uploadFile = vi.fn().mockResolvedValue(undefined)

type Env = { Variables: Record<string, unknown> }

/** The app as one caller. */
function appAs(actorId: string, actorType: 'human' | 'agent') {
	const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })
	app.use('*', async (c, next) => {
		c.set('db', db as Database)
		c.set('actorId', actorId)
		c.set('actorType', actorType)
		c.set('workspaceRole', 'member')
		c.set('notifyBridge', {} as PgNotifyBridge)
		c.set('agentStorage', { putWorkspaceSkill, uploadFile })
		await next()
	})
	app.route('/api/workspaces', workspaceSkillsRoutes)
	app.route('/api/actors', agentSkillsRoutes)
	app.route('/api/actors', attachmentRoutes)
	app.route('/api/pending-item-changes', pendingRoutes)
	return app
}

const ws = (workspaceId: string) => ({ 'X-Workspace-Id': workspaceId })
const skillBody = (text: string) => `---\nname: deploy\ndescription: Ship it\n---\n\n${text}`

async function setup(opts: { locked: boolean }) {
	const workspace = await insertWorkspace(db, getTestActorId())
	const proposer = await insertActor(db, { type: 'agent', name: 'proposer' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: workspace.id, actorId: proposer.id, role: 'member' })
	const [skill] = await db
		.insert(workspaceSkills)
		.values({
			workspaceId: workspace.id,
			name: 'deploy',
			description: 'Ship it',
			content: skillBody('Run the deploy.'),
			storageKey: 'k',
			sizeBytes: 10,
			metadata: opts.locked ? { edit_locked: true, marker: 'kept' } : { marker: 'kept' },
		})
		.returning()
	if (!skill) throw new Error('skill not inserted')
	return {
		workspace,
		skill,
		proposer,
		person: appAs(getTestActorId(), 'human'),
		agent: appAs(proposer.id, 'agent'),
	}
}

async function pendingFor(entityId: string, status = 'pending') {
	return db
		.select()
		.from(pendingItemChanges)
		.where(
			and(
				eq(pendingItemChanges.entityId, entityId),
				eq(pendingItemChanges.status, status as never),
			),
		)
}

async function stored(id: string) {
	const [row] = await db.select().from(workspaceSkills).where(eq(workspaceSkills.id, id))
	return row
}

beforeEach(() => {
	captureMock.mockClear()
	putWorkspaceSkill.mockClear()
	uploadFile.mockClear()
})

describe('Lock on a workspace skill', () => {
	it('lets a person turn Lock on and off, keeps the text and other metadata, and an agent cannot', async () => {
		const { workspace, skill, person, agent } = await setup({ locked: false })
		const path = `/api/workspaces/${workspace.id}/skills/${skill.id}`

		const refused = await agent.request(jsonRequest('PUT', path, { edit_locked: true }))
		expect(refused.status).toBe(403)
		expect((await stored(skill.id))?.metadata).toEqual({ marker: 'kept' })

		const on = await person.request(jsonRequest('PUT', path, { edit_locked: true }))
		expect(on.status).toBe(200)
		expect(((await on.json()) as { edit_locked: boolean }).edit_locked).toBe(true)
		const row = await stored(skill.id)
		expect(row?.metadata).toEqual({ marker: 'kept', edit_locked: true })
		expect(row?.content).toBe(skill.content)
		expect(putWorkspaceSkill).not.toHaveBeenCalled()
		expect(captureMock.mock.calls.filter((c) => c[0] === 'agent_lock_set')).toHaveLength(1)

		const got = await person.request(jsonGet(path))
		expect(((await got.json()) as { edit_locked: boolean }).edit_locked).toBe(true)
		const list = await person.request(jsonGet(`/api/workspaces/${workspace.id}/skills`))
		const listed = (await list.json()) as Array<{ id: string; edit_locked: boolean }>
		expect(listed.find((s) => s.id === skill.id)?.edit_locked).toBe(true)

		const off = await person.request(jsonRequest('PUT', path, { edit_locked: false }))
		expect(off.status).toBe(200)
		expect((await stored(skill.id))?.metadata).toEqual({ marker: 'kept', edit_locked: false })
	})

	it('lets a person edit a locked skill', async () => {
		const { workspace, skill, person } = await setup({ locked: true })
		const res = await person.request(
			jsonRequest('PUT', `/api/workspaces/${workspace.id}/skills/${skill.id}`, {
				content: skillBody('New text.'),
			}),
		)
		expect(res.status).toBe(200)
		expect((await stored(skill.id))?.content).toContain('New text.')
		expect((await stored(skill.id))?.metadata).toMatchObject({ edit_locked: true })
	})

	it('keeps an agent PUT as one pending change, and Approve applies it once', async () => {
		const { workspace, skill, proposer, person, agent } = await setup({ locked: true })
		const path = `/api/workspaces/${workspace.id}/skills/${skill.id}`
		const next = skillBody('Run the deploy, then verify.')

		const refused = await agent.request(jsonRequest('PUT', path, { content: next }))
		expect(refused.status).toBe(423)
		expect(((await refused.json()) as { error: { message: string } }).error.message).toMatch(
			/waits for a person/i,
		)
		expect((await stored(skill.id))?.content).toBe(skill.content)
		expect(putWorkspaceSkill).not.toHaveBeenCalled()

		// The same call again stores nothing new.
		await agent.request(jsonRequest('PUT', path, { content: next }))
		const waiting = await pendingFor(skill.id)
		expect(waiting).toHaveLength(1)
		expect(waiting[0]?.entityType).toBe('skill')
		expect(captureMock.mock.calls.filter((c) => c[0] === 'agent_lock_change_refused')).toHaveLength(
			1,
		)

		// The card gets old and new text, and who asked.
		const listed = await person.request(
			jsonGet(
				`/api/pending-item-changes?entity_type=skill&entity_id=${skill.id}`,
				ws(workspace.id),
			),
		)
		const { items } = (await listed.json()) as {
			items: Array<{
				proposed_by: string
				changes: Array<{ field: string; old: unknown; new: unknown }>
			}>
		}
		expect(items).toHaveLength(1)
		expect(items[0]?.proposed_by).toBe(proposer.id)
		expect(items[0]?.changes).toEqual([{ field: 'content', old: skill.content, new: next }])

		const count = await person.request(
			jsonGet('/api/pending-item-changes/count?entity_type=skill', ws(workspace.id)),
		)
		expect(await count.json()).toEqual({ count: 1, entity_ids: [skill.id] })

		// An agent cannot approve.
		const agentApprove = await agent.request(
			jsonRequest(
				'POST',
				`/api/pending-item-changes/${waiting[0]?.id}/approve`,
				{},
				ws(workspace.id),
			),
		)
		expect(agentApprove.status).toBe(403)

		const approved = await person.request(
			jsonRequest(
				'POST',
				`/api/pending-item-changes/${waiting[0]?.id}/approve`,
				{},
				ws(workspace.id),
			),
		)
		expect(approved.status).toBe(200)
		expect((await stored(skill.id))?.content).toContain('then verify.')
		expect((await stored(skill.id))?.metadata).toMatchObject({ edit_locked: true, marker: 'kept' })
		expect(putWorkspaceSkill).toHaveBeenCalledTimes(1)
		expect(
			captureMock.mock.calls.filter((c) => c[0] === 'agent_lock_change_approved'),
		).toHaveLength(1)

		const again = await person.request(
			jsonRequest(
				'POST',
				`/api/pending-item-changes/${waiting[0]?.id}/approve`,
				{},
				ws(workspace.id),
			),
		)
		expect(again.status).toBe(409)
		expect(putWorkspaceSkill).toHaveBeenCalledTimes(1)

		// The four audit rows carry entity_type skill.
		const rows = await db
			.select({ action: events.action, entityType: events.entityType })
			.from(events)
			.where(eq(events.entityId, skill.id))
		const audit = rows.filter((r) => r.action.startsWith('change_'))
		expect(audit.map((r) => r.action).sort()).toEqual(['change_approved', 'change_proposed'])
		expect(audit.every((r) => r.entityType === 'skill')).toBe(true)
	})

	it('refuses Approve when the skill changed after the proposal, and voids it when a person edits the text', async () => {
		const { workspace, skill, person, agent } = await setup({ locked: true })
		const path = `/api/workspaces/${workspace.id}/skills/${skill.id}`
		await agent.request(jsonRequest('PUT', path, { content: skillBody('Agent version.') }))
		const [waiting] = await pendingFor(skill.id)

		await person.request(jsonRequest('PUT', path, { content: skillBody('Person version.') }))
		expect(await pendingFor(skill.id)).toHaveLength(0)
		expect(await pendingFor(skill.id, 'void')).toHaveLength(1)

		const res = await person.request(
			jsonRequest('POST', `/api/pending-item-changes/${waiting?.id}/approve`, {}, ws(workspace.id)),
		)
		expect(res.status).toBe(409)
		expect((await stored(skill.id))?.content).toContain('Person version.')
	})

	it('refuses an agent DELETE and an agent upload on a locked skill with no proposal', async () => {
		const { workspace, skill, agent } = await setup({ locked: true })

		const del = await agent.request(
			jsonRequest('DELETE', `/api/workspaces/${workspace.id}/skills/${skill.id}`, undefined),
		)
		expect(del.status).toBe(423)
		expect(await stored(skill.id)).toBeDefined()

		const form = new FormData()
		form.append('file', new File([skillBody('Replaced.')], 'SKILL.md'))
		const upload = await agent.request(
			new Request(
				`http://localhost/api/workspaces/${workspace.id}/skills/upload?skillId=${skill.id}`,
				{ method: 'POST', body: form },
			),
		)
		expect(upload.status).toBe(423)
		expect((await stored(skill.id))?.content).toBe(skill.content)
		expect(await pendingFor(skill.id)).toHaveLength(0)
		expect(putWorkspaceSkill).not.toHaveBeenCalled()
	})

	it('leaves an unlocked skill exactly as before', async () => {
		const { workspace, skill, agent } = await setup({ locked: false })
		const path = `/api/workspaces/${workspace.id}/skills/${skill.id}`

		const put = await agent.request(jsonRequest('PUT', path, { content: skillBody('Agent edit.') }))
		expect(put.status).toBe(200)
		expect((await stored(skill.id))?.content).toContain('Agent edit.')
		expect(await pendingFor(skill.id)).toHaveLength(0)

		const del = await agent.request(jsonRequest('DELETE', path, undefined))
		expect(del.status).toBe(200)
		expect(await stored(skill.id)).toBeUndefined()
	})
})

describe('Per-agent skill files and attachments follow the agent lock', () => {
	async function withAgent(locked: boolean) {
		const base = await setup({ locked: false })
		const target = await insertActor(db, {
			type: 'agent',
			name: 'target',
			metadata: locked ? { edit_locked: true } : {},
		})
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: base.workspace.id, actorId: target.id, role: 'member' })
		return { ...base, target }
	}

	it('refuses a skill file write and an attachment for a locked agent', async () => {
		const { workspace, skill, target, agent } = await withAgent(true)

		const file = await agent.request(
			jsonRequest(
				'PUT',
				`/api/actors/${target.id}/skills/notes`,
				{ description: 'Notes', content: 'Body.' },
				ws(workspace.id),
			),
		)
		expect(file.status).toBe(423)
		expect(uploadFile).not.toHaveBeenCalled()

		const attach = await agent.request(
			jsonRequest('POST', `/api/actors/${target.id}/workspace-skills`, {
				workspaceSkillId: skill.id,
			}),
		)
		expect(attach.status).toBe(423)
		expect(
			await db.select().from(agentSkills).where(eq(agentSkills.actorId, target.id)),
		).toHaveLength(0)
	})

	it('still allows both for an unlocked agent', async () => {
		const { workspace, skill, target, agent } = await withAgent(false)

		const file = await agent.request(
			jsonRequest(
				'PUT',
				`/api/actors/${target.id}/skills/notes`,
				{ description: 'Notes', content: 'Body.' },
				ws(workspace.id),
			),
		)
		expect(file.status).toBe(200)
		expect(uploadFile).toHaveBeenCalledTimes(1)

		const attach = await agent.request(
			jsonRequest('POST', `/api/actors/${target.id}/workspace-skills`, {
				workspaceSkillId: skill.id,
			}),
		)
		expect(attach.status).toBeLessThan(300)
	})
})
