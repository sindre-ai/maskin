import { files } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

const { FETCH_LOG_TAG, createFetchLogFileStore } = await import(
	'../../lib/digital-post/fetch-log-file'
)

function createStorage() {
	const objects = new Map<string, Buffer>()
	return {
		objects,
		async put(key: string, data: Buffer) {
			objects.set(key, Buffer.from(data))
		},
		async get(key: string) {
			const b = objects.get(key)
			if (!b) throw new Error('not found')
			return b
		},
		async delete(key: string) {
			objects.delete(key)
		},
	}
}

let workspaceId: string
beforeEach(async () => {
	const ws = await insertWorkspace(db, getTestActorId())
	if (!ws) throw new Error('no workspace')
	workspaceId = ws.id
})

describe('fetch log file store (real database, fake storage)', () => {
	it('creates one tagged file and appends to it without losing lines', async () => {
		const storage = createStorage()
		const store = createFetchLogFileStore({
			db,
			storage: storage as never,
			workspaceId,
			actorId: getTestActorId(),
		})
		expect(await store.read()).toBe('')
		await store.append(['{"a":1}'])
		await store.append(['{"b":2}', '{"c":3}'])
		await Promise.all([store.append(['{"d":4}']), store.append(['{"e":5}'])])
		const text = await store.read()
		expect(text.split('\n').filter(Boolean).sort()).toEqual(
			['{"a":1}', '{"b":2}', '{"c":3}', '{"d":4}', '{"e":5}'].sort(),
		)
		const rows = await db
			.select()
			.from(files)
			.where(
				and(
					eq(files.workspaceId, workspaceId),
					sql`${files.tags} @> ARRAY[${FETCH_LOG_TAG}]::text[]`,
				),
			)
		expect(rows).toHaveLength(1)
		expect(rows[0]?.mimeType).toBe('text/plain')
		expect(rows[0]?.sizeBytes).toBe(Buffer.byteLength(text))
	})
})
