import type { GraphFileSummary, ObjectResponse, RelationshipResponse } from '@/lib/api'
import { relationshipTypeLabel, statusStage, typeLabel } from '@/lib/constants'
import type { ResolvedRelationship, ResolvedRow } from './related-objects-table'

interface RelatedGraphSlice {
	relationships?: RelationshipResponse[] | null
	connected_objects?: ObjectResponse[] | null
	files?: GraphFileSummary[] | null
}

// Resolve every unique edge on `ownerId` against the endpoints the graph
// returns, falling back to the workspace listing for objects the graph call
// didn't hydrate. Files hydrate off the graph payload's `files[]` array.
// Shared so the Related tab body and the tab-trigger count stay in lockstep
// off the same shape.
export function resolveRelatedRows(
	graph: RelatedGraphSlice | null | undefined,
	allObjects: ObjectResponse[] | null | undefined,
	ownerId: string,
): ResolvedRow[] {
	const rels = graph?.relationships ?? []
	const objMap = new Map<string, ObjectResponse>()
	for (const o of graph?.connected_objects ?? []) objMap.set(o.id, o)
	if (allObjects) for (const o of allObjects) objMap.set(o.id, o)
	const fileMap = new Map<string, GraphFileSummary>()
	for (const f of graph?.files ?? []) fileMap.set(f.id, f)

	const seen = new Set<string>()
	const out: ResolvedRow[] = []
	for (const rel of rels) {
		if (seen.has(rel.id)) continue
		seen.add(rel.id)
		const otherId = rel.sourceId === ownerId ? rel.targetId : rel.sourceId
		const obj = objMap.get(otherId)
		if (obj) {
			out.push({ kind: 'object', rel, object: obj })
			continue
		}
		const file = fileMap.get(otherId)
		if (file) out.push({ kind: 'file', rel, file })
	}
	return out
}

// Back-compat helper for call sites that only want object rows — same
// signature the old `resolveRelatedRows` had (object-only). Filter down
// after resolve so we only expose one resolver at the module boundary.
export function resolveRelatedObjectRows(
	graph: RelatedGraphSlice | null | undefined,
	allObjects: ObjectResponse[] | null | undefined,
	ownerId: string,
): ResolvedRelationship[] {
	return resolveRelatedRows(graph, allObjects, ownerId).filter(
		(r): r is ResolvedRelationship => r.kind === 'object',
	)
}

// ── Work view: grouping by direction, merged rows, progress ──────────────────
// A separate grouping step on top of `resolveRelatedRows` (which the file page
// still uses unchanged). It keeps the direction the resolver throws away, merges
// two links to one endpoint into one row, and reads work state off the linked item.

/** Group keys, in the order the Related tab draws them. Custom link types sit
 *  between Duplicates and Files under the key `custom:<type>`. */
export const RELATED_GROUP_ORDER = [
	'blocked_by',
	'breaks_into',
	'part_of',
	'informed_by',
	'informs',
	'blocks',
	'relates_to',
	'duplicates',
] as const

export const FILES_GROUP = 'files'

const GROUP_LABELS: Record<string, string> = {
	blocked_by: 'Blocked by',
	breaks_into: 'Breaks into',
	part_of: 'Part of',
	informed_by: 'Informed by',
	informs: 'Informs',
	blocks: 'Blocks',
	relates_to: 'Relates to',
	duplicates: 'Duplicates',
	files: 'Files',
}

// Link types with a direction: the group depends on whether this item is the source.
const DIRECTIONAL: Record<string, { out: string; in: string }> = {
	breaks_into: { out: 'breaks_into', in: 'part_of' },
	blocks: { out: 'blocks', in: 'blocked_by' },
	informs: { out: 'informs', in: 'informed_by' },
}

const SYMMETRIC = new Set(['relates_to', 'duplicates'])

export function relatedGroupLabel(key: string): string {
	if (GROUP_LABELS[key]) return GROUP_LABELS[key]
	const raw = key.startsWith('custom:') ? key.slice('custom:'.length) : key
	return relationshipTypeLabel(raw)
}

/** The chip label for a file link: "Attached", the group name for a known type, else the raw type. */
function fileEdgeLabel(type: string, isSource: boolean): string {
	if (type === 'attached') return 'Attached'
	return relatedGroupLabel(relatedGroupKey(type, isSource))
}

/** The group one link belongs to, from its type and which end this item is. */
export function relatedGroupKey(type: string, isSource: boolean): string {
	const directional = DIRECTIONAL[type]
	if (directional) return isSource ? directional.out : directional.in
	if (SYMMETRIC.has(type)) return type
	return `custom:${type}`
}

export interface RelatedEdge {
	rel: RelationshipResponse
	/** The group this one link would sit in on its own. */
	group: string
	/** The chip label: the group name for an item, the raw link type for a file. */
	label: string
}

export interface RelatedWorkRow {
	/** The other end of the link(s): an item or file id. */
	endpointId: string
	resolved: ResolvedRow
	edges: RelatedEdge[]
}

export interface RelatedGroup {
	key: string
	label: string
	rows: RelatedWorkRow[]
}

function groupRank(key: string): number {
	const index = (RELATED_GROUP_ORDER as readonly string[]).indexOf(key)
	if (index >= 0) return index
	return key === FILES_GROUP ? RELATED_GROUP_ORDER.length + 1000 : RELATED_GROUP_ORDER.length
}

/** Merge links to the same endpoint into one row, keeping every link as an edge. */
export function mergeRelatedRows(resolved: ResolvedRow[], ownerId: string): RelatedWorkRow[] {
	const byEndpoint = new Map<string, RelatedWorkRow>()
	for (const row of resolved) {
		const endpointId = row.kind === 'file' ? row.file.id : row.object.id
		const isSource = row.rel.sourceId === ownerId
		const edge: RelatedEdge =
			row.kind === 'file'
				? { rel: row.rel, group: FILES_GROUP, label: fileEdgeLabel(row.rel.type, isSource) }
				: {
						rel: row.rel,
						group: relatedGroupKey(row.rel.type, isSource),
						label: relatedGroupLabel(relatedGroupKey(row.rel.type, isSource)),
					}
		const existing = byEndpoint.get(endpointId)
		if (existing) existing.edges.push(edge)
		else byEndpoint.set(endpointId, { endpointId, resolved: row, edges: [edge] })
	}
	return [...byEndpoint.values()]
}

/** The highest-priority group among a row's links: where the row sits when grouped by relationship. */
export function primaryGroupKey(row: RelatedWorkRow): string {
	return row.edges.reduce(
		(best, edge) => (groupRank(edge.group) < groupRank(best) ? edge.group : best),
		row.edges[0].group,
	)
}

/** Sort merged rows into the groups the tab draws. Empty groups are never returned. A row with
 *  several links sits in the highest-priority group among them. */
export function groupMergedRows(rows: RelatedWorkRow[]): RelatedGroup[] {
	const groups = new Map<string, RelatedGroup>()
	for (const row of rows) {
		const key = primaryGroupKey(row)
		const group = groups.get(key)
		if (group) group.rows.push(row)
		else groups.set(key, { key, label: relatedGroupLabel(key), rows: [row] })
	}
	return [...groups.values()].sort((a, b) => groupRank(a.key) - groupRank(b.key))
}

/** Merge rows by endpoint and sort them into the groups the tab draws. */
export function groupRelatedRows(resolved: ResolvedRow[], ownerId: string): RelatedGroup[] {
	return groupMergedRows(mergeRelatedRows(resolved, ownerId))
}

// ── Group by: relationship (default), type or status ─────────────────────────

export type RelatedGroupBy = 'relationship' | 'type' | 'status'

const TYPE_ORDER = ['bet', 'task', 'insight', 'knowledge', 'loop']

function typeRank(key: string): number {
	if (key === FILES_GROUP) return Number.MAX_SAFE_INTEGER
	const index = TYPE_ORDER.indexOf(key)
	return index >= 0 ? index : TYPE_ORDER.length
}

/** Rows grouped by the type of the linked item. Files keep their own group, last. */
export function groupRowsByType(rows: RelatedWorkRow[]): RelatedGroup[] {
	const groups = new Map<string, RelatedGroup>()
	for (const row of rows) {
		const key = row.resolved.kind === 'file' ? FILES_GROUP : row.resolved.object.type
		const label = key === FILES_GROUP ? 'Files' : `${typeLabel(key)}s`
		const group = groups.get(key)
		if (group) group.rows.push(row)
		else groups.set(key, { key, label, rows: [row] })
	}
	return [...groups.values()].sort(
		(a, b) => typeRank(a.key) - typeRank(b.key) || a.label.localeCompare(b.label),
	)
}

export const STATUS_GROUP_ORDER = ['needs_person', 'in_progress', 'not_started', 'done'] as const

const STATUS_GROUP_LABELS: Record<string, string> = {
	needs_person: 'Needs a person',
	in_progress: 'In progress',
	not_started: 'Not started',
	done: 'Done',
}

const NEEDS_PERSON_STATUSES = ['in_review', 'review', 'reviewing', 'ready_for_review']

/** The status group for an item. Anything unrecognised falls into Not started, so no row is dropped. */
export function statusGroupKey(type: string, status: string): string {
	const state = workState(type, status)
	if (state === 'done' || state === 'left') return 'done'
	const normal = status.toLowerCase().replace(/[\s-]+/g, '_')
	const stage = statusStage(status)
	if (stage === 'blocked' || NEEDS_PERSON_STATUSES.includes(normal)) return 'needs_person'
	if (stage === 'done' || stage === 'cancelled') return 'done'
	if (stage === 'progress' || normal === 'live') return 'in_progress'
	return 'not_started'
}

/** Rows grouped by work state: Needs a person, In progress, Not started, Done, then Files. */
export function groupRowsByStatus(rows: RelatedWorkRow[]): RelatedGroup[] {
	const groups = new Map<string, RelatedGroup>()
	for (const row of rows) {
		const key =
			row.resolved.kind === 'file'
				? FILES_GROUP
				: statusGroupKey(row.resolved.object.type, row.resolved.object.status)
		const label = key === FILES_GROUP ? 'Files' : STATUS_GROUP_LABELS[key]
		const group = groups.get(key)
		if (group) group.rows.push(row)
		else groups.set(key, { key, label, rows: [row] })
	}
	const rank = (key: string) => {
		const index = (STATUS_GROUP_ORDER as readonly string[]).indexOf(key)
		return index >= 0 ? index : STATUS_GROUP_ORDER.length
	}
	return [...groups.values()].sort((a, b) => rank(a.key) - rank(b.key))
}

export function groupRowsBy(rows: RelatedWorkRow[], groupBy: RelatedGroupBy): RelatedGroup[] {
	if (groupBy === 'type') return groupRowsByType(rows)
	if (groupBy === 'status') return groupRowsByStatus(rows)
	return groupMergedRows(rows)
}

// ── Map: one hop around this item ────────────────────────────────────────────

export const MAP_LANE_LIMIT = 4

export type MapLaneKey = 'incoming' | 'outgoing' | 'sideways' | 'files'

const INCOMING_GROUPS = new Set(['blocked_by', 'part_of', 'informed_by'])
const OUTGOING_GROUPS = new Set(['breaks_into', 'informs', 'blocks'])

export interface RelatedMapLane {
	key: MapLaneKey
	nodes: RelatedWorkRow[]
	/** How many more rows sit in the list, past the lane limit. */
	more: number
}

/** The lane a row is drawn in. Custom link types have no direction, so they sit with the symmetric ones. */
export function mapLaneKey(row: RelatedWorkRow): MapLaneKey {
	const group = primaryGroupKey(row)
	if (group === FILES_GROUP) return 'files'
	if (INCOMING_GROUPS.has(group)) return 'incoming'
	if (OUTGOING_GROUPS.has(group)) return 'outgoing'
	return 'sideways'
}

/** Merged rows into the four lanes, at most `limit` nodes each. A row with two links is one node. */
export function buildRelatedMap(
	rows: RelatedWorkRow[],
	limit = MAP_LANE_LIMIT,
): Record<MapLaneKey, RelatedMapLane> {
	const all: Record<MapLaneKey, RelatedWorkRow[]> = {
		incoming: [],
		outgoing: [],
		sideways: [],
		files: [],
	}
	for (const row of rows) all[mapLaneKey(row)].push(row)
	const rank = (row: RelatedWorkRow) => groupRank(primaryGroupKey(row))
	const lane = (key: MapLaneKey): RelatedMapLane => {
		const sorted = [...all[key]].sort((a, b) => rank(a) - rank(b))
		return { key, nodes: sorted.slice(0, limit), more: Math.max(0, sorted.length - limit) }
	}
	return {
		incoming: lane('incoming'),
		outgoing: lane('outgoing'),
		sideways: lane('sideways'),
		files: lane('files'),
	}
}

/** How many distinct items and files are linked. Two links to one item count once. */
export function countDistinctRelated(resolved: ResolvedRow[]): number {
	return new Set(resolved.map((row) => (row.kind === 'file' ? row.file.id : row.object.id))).size
}

// Finished statuses per type. The workspace schema has no terminal flag, so the tab keeps this
// small table. `left` statuses (discarded, archived, parked) are not part of the "of N".
const FINISHED_STATUSES: Record<string, { done: string[]; left: string[] }> = {
	task: { done: ['done', 'validated'], left: ['discarded'] },
	bet: { done: ['succeeded', 'failed'], left: ['archived'] },
	insight: { done: ['scored'], left: ['parked', 'discarded'] },
}

/** done: finished. left: out of the count. open: counts and is unfinished. none: the type has no table. */
export type WorkState = 'done' | 'left' | 'open' | 'none'

export function workState(type: string, status: string): WorkState {
	const table = FINISHED_STATUSES[type]
	if (!table) return 'none'
	if (table.done.includes(status)) return 'done'
	if (table.left.includes(status)) return 'left'
	return 'open'
}

export function rowWorkState(row: RelatedWorkRow): WorkState {
	return row.resolved.kind === 'object'
		? workState(row.resolved.object.type, row.resolved.object.status)
		: 'none'
}

/** "2 of 6 done" for a group, or null when nothing in it counts (never "0 of 0"). */
export function groupProgress(rows: RelatedWorkRow[]): { done: number; total: number } | null {
	let done = 0
	let total = 0
	for (const row of rows) {
		const state = rowWorkState(row)
		if (state === 'done') {
			done++
			total++
		} else if (state === 'open') total++
	}
	return total > 0 ? { done, total } : null
}

/** Blockers that still hold this item up: not finished and not dropped. A type with no table counts as unfinished. */
export function unfinishedBlockerCount(groups: RelatedGroup[]): number {
	const blockedBy = groups.find((g) => g.key === 'blocked_by')
	if (!blockedBy) return 0
	return blockedBy.rows.filter((row) => {
		if (row.resolved.kind !== 'object') return false
		const state = rowWorkState(row)
		return state === 'open' || state === 'none'
	}).length
}

/** A possible duplicate: a duplicates link whose metadata still carries the pending flag. */
export function isPendingDuplicate(rel: RelationshipResponse): boolean {
	return (
		rel.type === 'duplicates' && (rel.metadata as Record<string, unknown> | null)?.pending === true
	)
}

/** The pending duplicate links on this item, each with the item at the other end. A link whose
 *  other end is not loaded yet is left out until it is. */
export function pendingDuplicateRows(
	graph: RelatedGraphSlice | null | undefined,
	allObjects: ObjectResponse[] | null | undefined,
	ownerId: string,
): { rel: RelationshipResponse; other: ObjectResponse }[] {
	const pending = new Set((graph?.relationships ?? []).filter(isPendingDuplicate).map((r) => r.id))
	if (pending.size === 0) return []
	const out: { rel: RelationshipResponse; other: ObjectResponse }[] = []
	for (const row of resolveRelatedRows(graph, allObjects, ownerId)) {
		if (row.kind === 'object' && pending.has(row.rel.id))
			out.push({ rel: row.rel, other: row.object })
	}
	return out
}
