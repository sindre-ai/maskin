import { objects } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { buildObjectListConditions } from '../../routes/objects'
import { queryCronScopeMatches } from '../../services/trigger-runner'
import { insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// Integration proof for T7's cron scope filter — mocked-DB unit tests can't
// catch a mis-cast on `metadata->>'review_by'`::timestamptz or the JSONB
// coercion pitfall documented in `.claude/rules/known-pitfalls.md`.
//
// DoD points verified end-to-end against real Postgres:
//  - a `knowledge` object with `doc_type: profile` and a past `review_by`
//    is returned by the scope query
//  - a `knowledge` object with `doc_type: profile` and a future `review_by`
//    is excluded
//  - a `knowledge` object with a different `doc_type` is excluded
//  - a non-`knowledge` object is excluded
//  - the workspace filter isolates results across workspaces
describe('T7 — Weekly Profile Review Sweep scope query (integration)', () => {
	it('returns only knowledge/profile rows whose review_by is in the past, scoped to the workspace', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const otherWs = await insertWorkspace(db, getTestActorId())

		const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
		const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()

		const staleProfile = await insertObject(db, ws.id, getTestActorId(), {
			type: 'knowledge',
			title: 'About this company',
			metadata: { doc_type: 'profile', review_by: past },
		})
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'knowledge',
			title: 'Fresh profile',
			metadata: { doc_type: 'profile', review_by: future },
		})
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'knowledge',
			title: 'Stale topic page',
			metadata: { doc_type: 'topic_page', review_by: past },
		})
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'bet',
			title: 'Stale bet',
			metadata: { doc_type: 'profile', review_by: past },
		})
		// Cross-workspace row with the same shape — must not leak in.
		await insertObject(db, otherWs.id, getTestActorId(), {
			type: 'knowledge',
			title: 'Other workspace stale profile',
			metadata: { doc_type: 'profile', review_by: past },
		})

		const matches = await queryCronScopeMatches(
			db,
			ws.id,
			{
				entity_type: 'knowledge',
				metadata_eq: { doc_type: 'profile' },
				metadata_before_now: 'review_by',
			},
			100,
		)

		expect(matches).toHaveLength(1)
		expect(matches[0].id).toBe(staleProfile.id)
		expect(matches[0].title).toBe('About this company')
	})

	it('returns 0 rows when no profiles are stale', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'knowledge',
			title: 'Fresh profile',
			metadata: { doc_type: 'profile', review_by: future },
		})

		const matches = await queryCronScopeMatches(
			db,
			ws.id,
			{
				entity_type: 'knowledge',
				metadata_eq: { doc_type: 'profile' },
				metadata_before_now: 'review_by',
			},
			100,
		)

		expect(matches).toHaveLength(0)
	})
})

// The wider gate filters: status, empty / not empty, a date older than N days, a number compare.
// The casts are the part a mocked DB cannot prove: a text value in a date or number field must
// read as "no match", never as an error that stops the whole query.
describe('cron scope — wider filters (integration)', () => {
	const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString()

	async function titlesFor(scope: Parameters<typeof queryCronScopeMatches>[2], wsId: string) {
		const rows = await queryCronScopeMatches(db, wsId, scope, 100)
		return rows.map((r) => r.title).sort()
	}

	it('matches any of the listed statuses', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		for (const status of ['todo', 'in_progress', 'done']) {
			await insertObject(db, ws.id, getTestActorId(), { type: 'task', title: status, status })
		}
		expect(await titlesFor({ entity_type: 'task', status: ['todo'] }, ws.id)).toEqual(['todo'])
		expect(
			await titlesFor({ entity_type: 'task', status: ['todo', 'in_progress'] }, ws.id),
		).toEqual(['in_progress', 'todo'])
	})

	it('tells empty from not empty: missing, null, empty text and empty list are empty', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const cases: [string, Record<string, unknown>][] = [
			['missing', {}],
			['null', { pool_id: null }],
			['blank', { pool_id: '' }],
			['list', { pool_id: [] }],
			['set', { pool_id: 'abc' }],
			['listed', { pool_id: ['abc'] }],
		]
		for (const [title, metadata] of cases) {
			await insertObject(db, ws.id, getTestActorId(), { type: 'task', title, metadata })
		}
		expect(await titlesFor({ entity_type: 'task', metadata_empty: ['pool_id'] }, ws.id)).toEqual([
			'blank',
			'list',
			'missing',
			'null',
		])
		expect(
			await titlesFor({ entity_type: 'task', metadata_not_empty: ['pool_id'] }, ws.id),
		).toEqual(['listed', 'set'])
	})

	it('matches a date older than N days and ignores a value that is not a date', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const cases: [string, Record<string, unknown>][] = [
			['ten days', { checked_at: daysAgo(10) }],
			['two days', { checked_at: daysAgo(2) }],
			['future', { checked_at: daysAgo(-3) }],
			['text', { checked_at: 'never' }],
			['number', { checked_at: 12 }],
			['missing', {}],
		]
		for (const [title, metadata] of cases) {
			await insertObject(db, ws.id, getTestActorId(), { type: 'task', title, metadata })
		}
		expect(
			await titlesFor({ entity_type: 'task', metadata_older_than_days: { checked_at: 7 } }, ws.id),
		).toEqual(['ten days'])
		expect(
			await titlesFor({ entity_type: 'task', metadata_older_than_days: { checked_at: 1 } }, ws.id),
		).toEqual(['ten days', 'two days'])
	})

	it('compares numbers, reading numeric text too, and ignores a value that is not a number', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const cases: [string, Record<string, unknown>][] = [
			['sixty', { score: 60 }],
			['sixty text', { score: '60' }],
			['ten', { score: 10 }],
			['negative', { score: -5 }],
			['words', { score: 'high' }],
			['missing', {}],
		]
		for (const [title, metadata] of cases) {
			await insertObject(db, ws.id, getTestActorId(), { type: 'task', title, metadata })
		}
		const compare = (op: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'ne', value: number) =>
			titlesFor({ entity_type: 'task', metadata_compare: [{ field: 'score', op, value }] }, ws.id)
		expect(await compare('gte', 50)).toEqual(['sixty', 'sixty text'])
		expect(await compare('lt', 50)).toEqual(['negative', 'ten'])
		expect(await compare('eq', 10)).toEqual(['ten'])
		expect(await compare('ne', 10)).toEqual(['negative', 'sixty', 'sixty text'])
		expect(await compare('gt', 60)).toEqual([])
	})

	it('combines every filter with AND and still returns zero rows when nothing matches', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'task',
			title: 'due',
			status: 'todo',
			metadata: { checked_at: daysAgo(9), score: 70 },
		})
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'task',
			title: 'fresh',
			status: 'todo',
			metadata: { checked_at: daysAgo(1), score: 70 },
		})
		const scope = {
			entity_type: 'task',
			status: ['todo'],
			metadata_not_empty: ['score'],
			metadata_empty: ['pool_id'],
			metadata_older_than_days: { checked_at: 7 },
			metadata_compare: [{ field: 'score', op: 'gte' as const, value: 50 }],
		}
		expect(await titlesFor(scope, ws.id)).toEqual(['due'])
		expect(await titlesFor({ ...scope, status: ['done'] }, ws.id)).toEqual([])
	})
})

// list_objects takes the same filters through the list route's condition builder.
describe('object list — field filters (integration)', () => {
	it('narrows the list with the same filters a cron scope takes', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'task',
			title: 'no pool',
			metadata: { score: 80 },
		})
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'task',
			title: 'has pool',
			metadata: { pool_id: 'p1', score: 80 },
		})
		await insertObject(db, ws.id, getTestActorId(), {
			type: 'task',
			title: 'low score',
			metadata: { score: 5 },
		})
		const { conditions } = buildObjectListConditions({
			type: 'task',
			metadata_empty: 'pool_id',
			metadata_compare: 'score:gte:50',
		})
		const rows = await db
			.select({ title: objects.title })
			.from(objects)
			.where(and(eq(objects.workspaceId, ws.id), ...conditions))
		expect(rows.map((r) => r.title)).toEqual(['no pool'])
	})
})
