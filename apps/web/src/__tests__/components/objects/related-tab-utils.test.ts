import type { ResolvedRow } from '@/components/objects/related-objects-table'
import {
	MAP_LANE_LIMIT,
	buildRelatedMap,
	countDistinctRelated,
	groupProgress,
	groupRelatedRows,
	groupRowsByStatus,
	groupRowsByType,
	mergeRelatedRows,
	relatedGroupKey,
	unfinishedBlockerCount,
	workState,
} from '@/components/objects/related-tab-utils'
import { buildObjectResponse, buildRelationshipResponse } from '../../factories'

const OWNER = 'owner'

function objectRow(
	relId: string,
	type: string,
	direction: 'out' | 'in',
	other: Parameters<typeof buildObjectResponse>[0],
): ResolvedRow {
	const object = buildObjectResponse(other)
	return {
		kind: 'object',
		object,
		rel: buildRelationshipResponse({
			id: relId,
			type,
			sourceId: direction === 'out' ? OWNER : object.id,
			targetId: direction === 'out' ? object.id : OWNER,
		}),
	}
}

function fileRow(relId: string, type: string, fileId: string): ResolvedRow {
	return {
		kind: 'file',
		file: { id: fileId, name: 'spec.md', mimeType: 'text/markdown', sizeBytes: 10, url: '/f' },
		rel: buildRelationshipResponse({ id: relId, type, sourceId: OWNER, targetId: fileId }),
	} as ResolvedRow
}

describe('relatedGroupKey', () => {
	it('names the direction for breaks_into, blocks and informs', () => {
		expect(relatedGroupKey('breaks_into', true)).toBe('breaks_into')
		expect(relatedGroupKey('breaks_into', false)).toBe('part_of')
		expect(relatedGroupKey('blocks', true)).toBe('blocks')
		expect(relatedGroupKey('blocks', false)).toBe('blocked_by')
		expect(relatedGroupKey('informs', true)).toBe('informs')
		expect(relatedGroupKey('informs', false)).toBe('informed_by')
	})

	it('keeps relates_to and duplicates as they are and gives a custom type its own group', () => {
		expect(relatedGroupKey('relates_to', false)).toBe('relates_to')
		expect(relatedGroupKey('duplicates', true)).toBe('duplicates')
		expect(relatedGroupKey('mentions', true)).toBe('custom:mentions')
	})
})

describe('groupRelatedRows', () => {
	it('draws only groups that have links, in the fixed order', () => {
		const groups = groupRelatedRows(
			[
				objectRow('r1', 'relates_to', 'out', { id: 'a' }),
				objectRow('r2', 'blocks', 'in', { id: 'b' }),
				objectRow('r3', 'breaks_into', 'out', { id: 'c' }),
				fileRow('r4', 'attached', 'f1'),
				objectRow('r5', 'mentions', 'out', { id: 'd' }),
			],
			OWNER,
		)
		expect(groups.map((g) => g.label)).toEqual([
			'Blocked by',
			'Breaks into',
			'Relates to',
			'mentions',
			'Files',
		])
	})

	it('merges two links to one item into one row, in the highest-priority group', () => {
		const groups = groupRelatedRows(
			[
				objectRow('r1', 'informs', 'in', { id: 'x' }),
				objectRow('r2', 'breaks_into', 'out', { id: 'x' }),
			],
			OWNER,
		)
		expect(groups).toHaveLength(1)
		expect(groups[0].key).toBe('breaks_into')
		expect(groups[0].rows[0].edges.map((e) => e.label)).toEqual(['Informed by', 'Breaks into'])
	})

	it('shows a file linked two ways as one row with one chip per link', () => {
		const groups = groupRelatedRows(
			[fileRow('r1', 'attached', 'f1'), fileRow('r2', 'informs', 'f1')],
			OWNER,
		)
		expect(groups).toHaveLength(1)
		expect(groups[0].key).toBe('files')
		expect(groups[0].rows).toHaveLength(1)
		expect(groups[0].rows[0].edges.map((e) => e.label)).toEqual(['Attached', 'Informs'])
	})
})

describe('countDistinctRelated', () => {
	it('counts an item linked twice once', () => {
		const rows = [
			fileRow('r1', 'attached', 'f1'),
			fileRow('r2', 'informs', 'f1'),
			objectRow('r3', 'relates_to', 'out', { id: 'a' }),
		]
		expect(countDistinctRelated(rows)).toBe(2)
	})
})

describe('workState', () => {
	it('reads the finished-status table per type', () => {
		expect(workState('task', 'done')).toBe('done')
		expect(workState('task', 'validated')).toBe('done')
		expect(workState('task', 'discarded')).toBe('left')
		expect(workState('task', 'in_progress')).toBe('open')
		expect(workState('bet', 'succeeded')).toBe('done')
		expect(workState('bet', 'failed')).toBe('done')
		expect(workState('bet', 'archived')).toBe('left')
		expect(workState('bet', 'live')).toBe('open')
		expect(workState('bet', 'paused')).toBe('open')
		expect(workState('insight', 'scored')).toBe('done')
		expect(workState('insight', 'parked')).toBe('left')
		expect(workState('contact', 'done')).toBe('none')
	})
})

describe('groupProgress', () => {
	const rowsFor = (items: { type: string; status: string }[]) =>
		groupRelatedRows(
			items.map((o, i) => objectRow(`r${i}`, 'breaks_into', 'out', { id: `c${i}`, ...o })),
			OWNER,
		)[0].rows

	it('counts finished against unfinished and leaves dropped items out of the "of N"', () => {
		const rows = rowsFor([
			{ type: 'task', status: 'done' },
			{ type: 'task', status: 'validated' },
			{ type: 'task', status: 'todo' },
			{ type: 'task', status: 'discarded' },
		])
		expect(groupProgress(rows)).toEqual({ done: 2, total: 3 })
	})

	it('is null when every child has left the count or has no table, never 0 of 0', () => {
		expect(groupProgress(rowsFor([{ type: 'task', status: 'discarded' }]))).toBeNull()
		expect(groupProgress(rowsFor([{ type: 'contact', status: 'new' }]))).toBeNull()
	})
})

describe('unfinishedBlockerCount', () => {
	const groupsFor = (statuses: string[]) =>
		groupRelatedRows(
			statuses.map((status, i) =>
				objectRow(`r${i}`, 'blocks', 'in', { id: `b${i}`, type: 'task', status }),
			),
			OWNER,
		)

	it('counts only blockers that are not finished', () => {
		expect(unfinishedBlockerCount(groupsFor(['done', 'in_progress', 'todo']))).toBe(2)
	})

	it('is 0 once every blocker is finished or dropped, and with no Blocked by group', () => {
		expect(unfinishedBlockerCount(groupsFor(['done', 'validated', 'discarded']))).toBe(0)
		expect(unfinishedBlockerCount([])).toBe(0)
	})
})

describe('groupRowsByType', () => {
	it('groups by item type with files last and merged rows kept as one', () => {
		const rows = mergeRelatedRows(
			[
				objectRow('r1', 'breaks_into', 'out', { id: 't1', type: 'task', status: 'todo' }),
				objectRow('r2', 'informs', 'in', { id: 'i1', type: 'insight', status: 'new' }),
				objectRow('r3', 'blocks', 'out', { id: 't1', type: 'task', status: 'todo' }),
				fileRow('r4', 'attached', 'f1'),
				objectRow('r5', 'relates_to', 'out', { id: 'b1', type: 'bet', status: 'active' }),
			],
			OWNER,
		)
		const groups = groupRowsByType(rows)
		expect(groups.map((g) => g.key)).toEqual(['bet', 'task', 'insight', 'files'])
		expect(groups[1].rows).toHaveLength(1)
		expect(groups[1].rows[0].edges).toHaveLength(2)
	})
})

describe('groupRowsByStatus', () => {
	it('sorts into Needs a person, In progress, Not started and Done, then Files', () => {
		const rows = mergeRelatedRows(
			[
				objectRow('r1', 'breaks_into', 'out', { id: 'a', type: 'task', status: 'done' }),
				objectRow('r2', 'breaks_into', 'out', { id: 'b', type: 'task', status: 'in_review' }),
				objectRow('r3', 'breaks_into', 'out', { id: 'c', type: 'task', status: 'blocked' }),
				objectRow('r4', 'breaks_into', 'out', { id: 'd', type: 'task', status: 'in_progress' }),
				objectRow('r5', 'breaks_into', 'out', { id: 'e', type: 'task', status: 'backlog' }),
				fileRow('r6', 'attached', 'f1'),
			],
			OWNER,
		)
		const groups = groupRowsByStatus(rows)
		expect(groups.map((g) => g.key)).toEqual([
			'needs_person',
			'in_progress',
			'not_started',
			'done',
			'files',
		])
		expect(groups[0].rows).toHaveLength(2)
	})

	it('drops nothing: custom statuses and types land in Not started', () => {
		const rows = mergeRelatedRows(
			[
				objectRow('r1', 'relates_to', 'out', { id: 'a', type: 'contact', status: 'weird_status' }),
				objectRow('r2', 'relates_to', 'out', { id: 'b', type: 'task', status: 'discarded' }),
			],
			OWNER,
		)
		const groups = groupRowsByStatus(rows)
		expect(groups.flatMap((g) => g.rows)).toHaveLength(2)
		expect(groups.find((g) => g.key === 'not_started')?.rows).toHaveLength(1)
		expect(groups.find((g) => g.key === 'done')?.rows).toHaveLength(1)
	})
})

describe('buildRelatedMap', () => {
	it('puts incoming left, outgoing right, symmetric and custom sideways, files apart', () => {
		const rows = mergeRelatedRows(
			[
				objectRow('r1', 'blocks', 'in', { id: 'a', type: 'task', status: 'todo' }),
				objectRow('r2', 'breaks_into', 'out', { id: 'b', type: 'task', status: 'todo' }),
				objectRow('r3', 'relates_to', 'out', { id: 'c', type: 'task', status: 'todo' }),
				objectRow('r4', 'my_custom', 'out', { id: 'd', type: 'task', status: 'todo' }),
				fileRow('r5', 'attached', 'f1'),
			],
			OWNER,
		)
		const map = buildRelatedMap(rows)
		expect(map.incoming.nodes).toHaveLength(1)
		expect(map.outgoing.nodes).toHaveLength(1)
		expect(map.sideways.nodes).toHaveLength(2)
		expect(map.files.nodes).toHaveLength(1)
	})

	it('draws an item with two links once, and caps a lane with a more count', () => {
		const many = Array.from({ length: MAP_LANE_LIMIT + 3 }, (_, i) =>
			objectRow(`r${i}`, 'breaks_into', 'out', { id: `t${i}`, type: 'task', status: 'todo' }),
		)
		const twice = objectRow('x', 'informs', 'out', { id: 't0', type: 'task', status: 'todo' })
		const map = buildRelatedMap(mergeRelatedRows([...many, twice], OWNER))
		expect(map.outgoing.nodes).toHaveLength(MAP_LANE_LIMIT)
		expect(map.outgoing.more).toBe(3)
	})
})
