import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { workspaceMembers } from '@maskin/db/schema'
import {
	type SaveSkillInput,
	parseSkillMd,
	saveSkillSchema,
	serializeSkillMd,
	skillNameSchema,
} from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { guardEdit } from '../lib/edit-lock'
import { createApiError, validationFailureHook } from '../lib/errors'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { assertWorkspaceWriterRole } from '../lib/workspace-auth'
import type { AgentStorageManager } from '../services/agent-storage'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		agentStorage: AgentStorageManager
		workspaceRole?: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

// Verify caller is a member of the workspace
async function requireWorkspaceMember(db: Database, workspaceId: string, actorId: string) {
	const [member] = await db
		.select()
		.from(workspaceMembers)
		.where(
			and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.actorId, actorId)),
		)
		.limit(1)
	return member ?? null
}

// The skill name becomes part of a storage key, so every route that takes one
// must validate it, not only PUT.
function invalidSkillNameError() {
	return createApiError('VALIDATION_ERROR', 'Invalid skill name', [
		{
			field: 'skillName',
			message: 'Use lowercase letters, numbers, and hyphens only',
			expected: 'pattern: /^[a-z0-9][a-z0-9-]*$/',
		},
	])
}

// -- Response schemas --

const skillListItemSchema = z.object({
	name: z.string(),
	description: z.string(),
	size_bytes: z.number().nullable(),
	updated_at: z.string().nullable(),
})

const skillDetailSchema = z.object({
	name: z.string(),
	description: z.string(),
	content: z.string(),
	frontmatter: z.record(z.string(), z.unknown()),
	size_bytes: z.number().nullable(),
	updated_at: z.string().nullable(),
})

// -- Routes --

// GET /:actorId/skills — List all skills
const listSkillsRoute = createRoute({
	method: 'get',
	path: '/{actorId}/skills',
	tags: ['Skills'],
	summary: 'List skills for an agent',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ actorId: z.string().uuid() }),
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.array(skillListItemSchema) } },
			description: 'Skills list',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Not a workspace member',
		},
	},
})

app.openapi(listSkillsRoute, (async (c) => {
	const db = c.get('db')
	const callerActorId = c.get('actorId')
	const { actorId } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const storage = c.get('agentStorage')

	const member = await requireWorkspaceMember(db, workspaceId, callerActorId)
	if (!member) {
		return c.json(createApiError('FORBIDDEN', 'Not a member of this workspace'), 403)
	}

	const records = await storage.listFileRecords(actorId, workspaceId, 'skills')

	// Parse each SKILL.md to extract name/description
	const skills = await Promise.all(
		records.map(async (record) => {
			try {
				const content = await storage.getFile(
					actorId,
					workspaceId,
					'skills',
					record.path.replace('skills/', ''),
				)
				const parsed = parseSkillMd(content.toString('utf-8'))
				return {
					name: parsed.name || record.path.replace('skills/', '').replace('/SKILL.md', ''),
					description: parsed.description,
					size_bytes: record.sizeBytes,
					updated_at: record.updatedAt?.toISOString() ?? null,
				}
			} catch {
				return {
					name: record.path.replace('skills/', '').replace('/SKILL.md', ''),
					description: '',
					size_bytes: record.sizeBytes,
					updated_at: record.updatedAt?.toISOString() ?? null,
				}
			}
		}),
	)

	return c.json(skills)
}) as RouteHandler<typeof listSkillsRoute, Env>)

// GET /:actorId/skills/:skillName — Get a single skill
const getSkillRoute = createRoute({
	method: 'get',
	path: '/{actorId}/skills/{skillName}',
	tags: ['Skills'],
	summary: 'Get skill details',
	request: {
		headers: workspaceIdHeader,
		params: z.object({
			actorId: z.string().uuid(),
			skillName: z.string(),
		}),
	},
	responses: {
		200: {
			content: { 'application/json': { schema: skillDetailSchema } },
			description: 'Skill details',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid skill name',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Not a workspace member',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Skill not found',
		},
	},
})

app.openapi(getSkillRoute, (async (c) => {
	const db = c.get('db')
	const callerActorId = c.get('actorId')
	const { actorId, skillName } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const storage = c.get('agentStorage')

	const member = await requireWorkspaceMember(db, workspaceId, callerActorId)
	if (!member) {
		return c.json(createApiError('FORBIDDEN', 'Not a member of this workspace'), 403)
	}

	if (!skillNameSchema.safeParse(skillName).success) {
		return c.json(invalidSkillNameError(), 400)
	}

	try {
		const content = await storage.getFile(actorId, workspaceId, 'skills', `${skillName}/SKILL.md`)
		const parsed = parseSkillMd(content.toString('utf-8'))

		return c.json(
			{
				name: parsed.name || skillName,
				description: parsed.description,
				content: parsed.content,
				frontmatter: parsed.frontmatter as Record<string, unknown>,
				size_bytes: content.length,
				updated_at: null as string | null,
			},
			200,
		)
	} catch {
		return c.json(createApiError('NOT_FOUND', 'Skill not found'), 404)
	}
}) as RouteHandler<typeof getSkillRoute, Env>)

// PUT /:actorId/skills/:skillName — Create or update a skill
const saveSkillRoute = createRoute({
	method: 'put',
	path: '/{actorId}/skills/{skillName}',
	'x-viewer-policy': 'writer',
	tags: ['Skills'],
	summary: 'Create or update a skill',
	request: {
		headers: workspaceIdHeader,
		params: z.object({
			actorId: z.string().uuid(),
			skillName: z.string(),
		}),
		body: {
			content: {
				'application/json': {
					schema: saveSkillSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: { 'application/json': { schema: skillDetailSchema } },
			description: 'Skill saved',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Not a workspace member',
		},
	},
})

app.openapi(saveSkillRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerActorId = c.get('actorId')
	const { actorId, skillName } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const storage = c.get('agentStorage')

	const member = await requireWorkspaceMember(db, workspaceId, callerActorId)
	if (!member) {
		return c.json(createApiError('FORBIDDEN', 'Not a member of this workspace'), 403)
	}

	if (!skillNameSchema.safeParse(skillName).success) {
		return c.json(invalidSkillNameError(), 400)
	}

	const lock = await guardEdit(db, {
		kind: 'agent',
		id: actorId,
		caller: { actorId: callerActorId, actorType: c.get('actorType'), workspaceId },
		operation: 'skill_file_write',
	})
	if (lock.refusal) return c.json(lock.refusal.body, lock.refusal.status)

	const body: SaveSkillInput = c.req.valid('json')

	const raw = serializeSkillMd({
		name: skillName,
		description: body.description,
		frontmatter: body.frontmatter,
		content: body.content,
	})

	const buffer = Buffer.from(raw, 'utf-8')
	await storage.uploadFile(actorId, workspaceId, 'skills', `${skillName}/SKILL.md`, buffer)

	return c.json(
		{
			name: skillName,
			description: body.description,
			content: body.content,
			frontmatter: (body.frontmatter ?? {}) as Record<string, unknown>,
			size_bytes: buffer.length,
			updated_at: new Date().toISOString() as string | null,
		},
		200,
	)
}) as RouteHandler<typeof saveSkillRoute, Env>)

// DELETE /:actorId/skills/:skillName — Delete a skill
const deleteSkillRoute = createRoute({
	method: 'delete',
	path: '/{actorId}/skills/{skillName}',
	'x-viewer-policy': 'writer',
	tags: ['Skills'],
	summary: 'Delete a skill',
	request: {
		headers: workspaceIdHeader,
		params: z.object({
			actorId: z.string().uuid(),
			skillName: z.string(),
		}),
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.object({ ok: z.boolean() }) } },
			description: 'Skill deleted',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid skill name',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Not a workspace member',
		},
	},
})

app.openapi(deleteSkillRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerActorId = c.get('actorId')
	const { actorId, skillName } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const storage = c.get('agentStorage')

	const member = await requireWorkspaceMember(db, workspaceId, callerActorId)
	if (!member) {
		return c.json(createApiError('FORBIDDEN', 'Not a member of this workspace'), 403)
	}

	if (!skillNameSchema.safeParse(skillName).success) {
		return c.json(invalidSkillNameError(), 400)
	}

	const lock = await guardEdit(db, {
		kind: 'agent',
		id: actorId,
		caller: { actorId: callerActorId, actorType: c.get('actorType'), workspaceId },
		operation: 'skill_file_delete',
	})
	if (lock.refusal) return c.json(lock.refusal.body, lock.refusal.status)

	await storage.deleteFile(actorId, workspaceId, 'skills', `${skillName}/SKILL.md`)

	return c.json({ ok: true }, 200)
}) as RouteHandler<typeof deleteSkillRoute, Env>)

export default app
