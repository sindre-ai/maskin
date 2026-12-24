import { randomUUID } from 'node:crypto'
import { objects } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { buildObjectListConditions } from '../../routes/objects'
import {
	MEANING_LEG_LIMIT,
	type MeaningSearchDeps,
	buildNearestQuery,
	mergeWithMeaning,
} from '../../services/meaning-search'
import { insertActor, insertWorkspace } from '../factories'
import { db, sql } from './global-setup'

/**
 * The meaning leg of GET /api/objects/search. The workspace filter and the word leg's filters must
 * sit in the same statement as the distance ordering (so another workspace's item cannot rank into
 * the nearest 20), and a database without the vector extension must leave search as it is today.
 */

const on: MeaningSearchDeps = {
	isEnabled: async () => true,
	embedQueryText: async () => [0.1, 0.2, 0.3],
}

describe('meaning search leg (real database)', () => {
	it('puts the workspace and the word-leg filters in the nearest-items statement', () => {
		const workspaceId = randomUUID()
		const { conditions } = buildObjectListConditions({ q: 'refunds', type: 'knowledge' })
		const { sql: text, params } = buildNearestQuery(db, {
			workspaceId,
			vec: [0.1, 0.2, 0.3],
			conditions: [eq(objects.workspaceId, workspaceId), ...conditions],
		}).toSQL()

		expect(text).toContain('"object_embeddings"."workspace_id" = $')
		expect(text).toContain('"objects"."workspace_id" = $')
		expect(text).toContain('"objects"."type" = $')
		expect(text).toContain('<=>')
		expect(params).toContain(MEANING_LEG_LIMIT)
		// One statement: the join, the filters and the ordering are all in it.
		expect(text.match(/select/gi)?.length).toBe(1)
		expect(params.filter((p) => p === workspaceId).length).toBeGreaterThanOrEqual(2)
		expect(params).toContain('knowledge')
	})

	it('returns the word rows as they are when the meaning table does not exist', async () => {
		const [{ exists }] =
			(await sql`select to_regclass('public.object_embeddings') is not null as exists`) as unknown as [
				{ exists: boolean },
			]
		if (exists) return // task 1's table is present: this case does not apply
		const actor = await insertActor(db)
		const ws = await insertWorkspace(db, actor.id)
		const wordRows = await db.select().from(objects).where(eq(objects.workspaceId, ws.id)).limit(5)
		const out = await mergeWithMeaning({
			db,
			workspaceId: ws.id,
			q: 'refunds',
			limit: 5,
			meaningConditions: [eq(objects.workspaceId, ws.id)],
			wordRows,
			firstPage: true,
			deps: on,
		})
		expect(out.rows).toEqual(wordRows)
		expect(out.meaningOk).toBe(false)
	})
})
