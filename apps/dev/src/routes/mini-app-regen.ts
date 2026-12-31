import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { files, triggers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { guardEdit } from '../lib/edit-lock'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { errorSchema, triggerResponseSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { serialize } from '../lib/serialize'
import { isWorkspaceWriter } from '../lib/workspace-auth'
import { assertInWorkspace } from '../lib/workspace-scope'
import {
	MASKIN_APP_DATA_WINDOW_KEY,
	MASKIN_STATE_SLOT_ID,
	buildDailyRegenTrigger,
} from '../services/mini-app-regen'
import type { MiniAppFileRef } from '../services/mini-app-regen'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
	}
}

const isHtmlMime = (mime: string): boolean =>
	mime === 'text/html' || mime === 'application/xhtml+xml'

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const regenBodySchema = z.object({
	file_id: z.string().uuid(),
	app_name: z.string().min(1).max(255).optional(),
	// The actor the daily regen session runs as. Required — the runner creates
	// a session for this actor on every cron fire, so it must be an agent that
	// can actually run, never silently defaulted to the caller.
	target_actor_id: z.string().uuid(),
})

const regenResponseSchema = z.object({
	trigger: triggerResponseSchema,
	file: z.object({
		id: z.string().uuid(),
		name: z.string(),
		mime_type: z.string(),
		size_bytes: z.number().int().nonnegative(),
	}),
	slot: z.object({
		id: z.string(),
		window_key: z.string(),
	}),
	cron: z.string(),
})

// POST /regen — provision the daily regen trigger for a hosted app file.
const regenRoute = createRoute({
	method: 'post',
	path: '/regen',
	'x-viewer-policy': 'writer',
	tags: ['Mini-apps'],
	summary: 'Point/keep an html app current with a daily regen trigger',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: regenBodySchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: regenResponseSchema } },
			description: 'Regen trigger provisioned (created or updated in place)',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		403: { content: { 'application/json': { schema: errorSchema } }, description: 'Not a member' },
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'File not found',
		},
	},
})

app.openapi(regenRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const body = c.req.valid('json')

	if (!(await isWorkspaceWriter(db, actorId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'Not a member of this workspace'), 403)
	}

	const [file] = await db.select().from(files).where(eq(files.id, body.file_id)).limit(1)
	if (!file || file.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'File not found in this workspace'), 404)
	}
	if (!isHtmlMime(file.mimeType)) {
		return c.json(createApiError('VALIDATION_ERROR', 'Regen only applies to hosted html apps'), 400)
	}

	// The regen trigger starts this agent every day, so it has to be a member of
	// this workspace.
	await assertInWorkspace(db, workspaceId, { actors: [body.target_actor_id] })

	const fileRef: MiniAppFileRef = { id: file.id, name: file.name }
	const appName = body.app_name ?? file.name
	const triggerBody = buildDailyRegenTrigger({
		file: fileRef,
		appName,
		targetActorId: body.target_actor_id,
	})

	// Same-name triggers for OTHER files are never taken over — apps routinely
	// share a filename across folders, so the upsert matches on the file the
	// trigger's config records, not just the display name. A user-made trigger
	// that happens to be named "Regen X daily" is likewise left untouched.
	const sameName = await db
		.select()
		.from(triggers)
		.where(and(eq(triggers.workspaceId, workspaceId), eq(triggers.name, triggerBody.name)))
	const existing = sameName.find(
		(t) => (t.config as { file_id?: string } | null | undefined)?.file_id === file.id,
	)

	// The audit event is not best-effort here: the trigger runner hot-reloads
	// cron schedules from the events channel, so a persisted trigger without
	// its event row would never get scheduled until the next boot. The
	// transaction makes the write + event atomic, mirroring the canonical
	// trigger create route.
	// Rewriting an existing regen trigger in place is a change to that trigger, so a lock applies.
	if (existing) {
		const lock = await guardEdit(db, {
			kind: 'trigger',
			id: existing.id,
			caller: { actorId, actorType: c.get('actorType') },
			operation: 'update',
			entity: { workspaceId, metadata: existing.metadata },
		})
		if (lock.refusal) return c.json(lock.refusal.body, lock.refusal.status)
	}

	const trigger = await db.transaction(async (tx) => {
		if (existing) {
			const [row] = await tx
				.update(triggers)
				.set({
					config: triggerBody.config,
					actionPrompt: triggerBody.action_prompt,
					targetActorId: triggerBody.target_actor_id,
					enabled: true,
					updatedAt: new Date(),
				})
				.where(eq(triggers.id, existing.id))
				.returning()
			if (!row) throw new Error('Failed to update regen trigger')
			await recordEvent(tx, {
				workspaceId,
				actorId,
				action: 'updated',
				entityType: 'trigger',
				entityId: row.id,
				data: { trigger_name: row.name, type: 'cron', file_id: file.id },
			})
			return row
		}
		const [row] = await tx
			.insert(triggers)
			.values({
				workspaceId,
				name: triggerBody.name,
				type: 'cron',
				config: triggerBody.config,
				actionPrompt: triggerBody.action_prompt,
				targetActorId: triggerBody.target_actor_id,
				enabled: true,
				createdBy: actorId,
			})
			.returning()
		if (!row) throw new Error('Failed to create regen trigger')
		await recordEvent(tx, {
			workspaceId,
			actorId,
			action: 'created',
			entityType: 'trigger',
			entityId: row.id,
			data: { trigger_name: row.name, type: 'cron', file_id: file.id },
		})
		return row
	})

	return c.json(
		{
			trigger: serialize(trigger) as z.infer<typeof triggerResponseSchema>,
			file: {
				id: file.id,
				name: file.name,
				mime_type: file.mimeType,
				size_bytes: file.sizeBytes,
			},
			slot: { id: MASKIN_STATE_SLOT_ID, window_key: MASKIN_APP_DATA_WINDOW_KEY },
			cron: triggerBody.config.expression,
		} satisfies z.infer<typeof regenResponseSchema>,
		200,
	)
}) as RouteHandler<typeof regenRoute, Env>)

export default app
