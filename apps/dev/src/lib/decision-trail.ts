/**
 * decision-trail.ts: the trail page and its export (bet "Protokol decision record", task "Show the
 * trail page and export it").
 *
 * The page lists decision records, newest first, each with who decided, how it went, the actions
 * that follow from it and where the record came from. The export is a file a person asks for, as
 * markdown or CSV. It is never made before the person has seen the exact text and confirmed it:
 * the preview call returns the text and a hash of it, and the export call only answers when it is
 * given the hash of the preview and the text still hashes the same.
 *
 * Rules the export keeps (spec no-gos):
 *   - linked items are a type and an id, never a title;
 *   - no message bodies, no names of recipients, no public link;
 *   - free text (what, assumptions, reasons to reverse, allowed by) only when the person turns it
 *     on, and then it is in the preview too.
 * Records the one who made the call wrote about itself (agent_reported, protokol) carry a
 * self-reported note: this is a record of decisions, not an audit trail.
 */
import { createHash } from 'node:crypto'
import type { Database } from '@maskin/db'
import { actors, objects, relationships } from '@maskin/db/schema'
import { DECISION_TYPE } from '@maskin/ext-decisions/shared'
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { capturePosthogEvent } from './analytics/posthog'
import { logger } from './logger'
import { openLinks } from './relationship-links'

export const TRAIL_NOTE =
	'Records marked self-reported are written by the agent or tool that made the call. This is a record of decisions, not an audit trail.'

/** The most rows one export holds. The newest come first, and the file says when it was cut. */
export const EXPORT_ROW_CAP = 1000
const PAGE_DEFAULT = 50
const PAGE_MAX = 200

/**
 * The doc_type of a knowledge page the Protokol tools save for one decision. These pages are rows
 * on the trail next to the server's own decision objects, and always count as self-reported.
 */
export const PROTOKOL_PAGE_DOC_TYPE = 'decision_record'

/**
 * Which objects the trail lists: the server's decision records, and the knowledge pages with
 * doc_type decision_record. One condition, so the list, the count and the export agree.
 */
function trailObjects(workspaceId: string): SQL {
	return and(
		eq(objects.workspaceId, workspaceId),
		or(
			eq(objects.type, DECISION_TYPE),
			and(
				eq(objects.type, 'knowledge'),
				sql`${objects.metadata}->>'doc_type' = ${PROTOKOL_PAGE_DOC_TYPE}`,
			),
		),
	) as SQL
}

const PAGE_FACTOR_KEYS = [
	'factor_risk',
	'factor_money',
	'factor_people_affected',
	'factor_impact',
	'factor_hard_to_undo',
] as const
const PAGE_STATUSES = ['decided', 'checked', 'reversed'] as const

/** The five ratings in the order a decision record keeps them, or null when any is missing. */
function pageFactors(meta: Meta): string | null {
	const values = PAGE_FACTOR_KEYS.map((k) => text(meta, k))
	return values.every((v) => v !== null) ? values.join(',') : null
}

export type TrailSource = 'card_answer' | 'action' | 'agent_reported' | 'protokol'

export interface TrailLink {
	type: string
	id: string
}

export interface TrailRow {
	id: string
	/** The card's title or the agent's one line. Free text, shown to workspace members only. */
	title: string
	status: string
	source: TrailSource | null
	/** True for every source except card_answer and action, which the server writes itself. */
	selfReported: boolean
	deciderId: string | null
	deciderName: string | null
	deciderType: 'human' | 'agent' | null
	outcome: string | null
	reviewDate: string | null
	colour: string | null
	factors: string | null
	/** A Protokol record still waiting for its answer: the page says "asked in Protokol". */
	askedInProtokol: boolean
	links: TrailLink[]
	createdAt: string
	what: string | null
	assumptions: string | null
	reversalCriteria: string | null
	allowedBy: string | null
}

type Meta = Record<string, unknown>

function text(meta: Meta, key: string): string | null {
	const v = meta[key]
	return typeof v === 'string' && v.trim() !== '' ? v : null
}

function asSource(v: string | null): TrailSource | null {
	return v === 'card_answer' || v === 'action' || v === 'agent_reported' || v === 'protokol'
		? v
		: null
}

async function loadRows(
	db: Database,
	workspaceId: string,
	opts: { limit: number; cursor?: { createdAt: Date; id: string } },
): Promise<{ rows: TrailRow[]; hasMore: boolean }> {
	const conditions = [trailObjects(workspaceId)]
	if (opts.cursor) {
		conditions.push(
			or(
				lt(objects.createdAt, opts.cursor.createdAt),
				and(eq(objects.createdAt, opts.cursor.createdAt), lt(objects.id, opts.cursor.id)),
			) as ReturnType<typeof eq>,
		)
	}
	const found = await db
		.select({
			id: objects.id,
			type: objects.type,
			title: objects.title,
			status: objects.status,
			metadata: objects.metadata,
			createdAt: objects.createdAt,
		})
		.from(objects)
		.where(and(...conditions))
		.orderBy(desc(objects.createdAt), desc(objects.id))
		.limit(opts.limit + 1)
	const page = found.slice(0, opts.limit)
	const hasMore = found.length > opts.limit
	if (page.length === 0) return { rows: [], hasMore }

	const metas = page.map((r) => (r.metadata ?? {}) as Meta)
	const deciderIds = [...new Set(metas.map((m) => text(m, 'decider')).filter(Boolean))] as string[]
	const deciders = deciderIds.length
		? await db
				.select({ id: actors.id, name: actors.name, type: actors.type })
				.from(actors)
				.where(inArray(actors.id, deciderIds.filter(isUuid)))
		: []
	const byId = new Map(deciders.map((a) => [a.id, a]))

	// Actions follow from the decision: an informs link out of the record. Type and id only.
	const linkRows = await db
		.select({
			sourceId: relationships.sourceId,
			targetType: relationships.targetType,
			targetId: relationships.targetId,
		})
		.from(relationships)
		.where(
			and(
				inArray(
					relationships.sourceId,
					page.map((r) => r.id),
				),
				eq(relationships.type, 'informs'),
				openLinks,
			),
		)
		.orderBy(relationships.createdAt, relationships.id)
	// Links to an object say object. The kind of object (task, contact) is more use and is not a
	// title, so it is read from the object itself, inside this workspace.
	const targetIds = [...new Set(linkRows.map((l) => l.targetId))]
	const targetKinds = targetIds.length
		? await db
				.select({ id: objects.id, type: objects.type })
				.from(objects)
				.where(and(eq(objects.workspaceId, workspaceId), inArray(objects.id, targetIds)))
		: []
	const kindById = new Map(targetKinds.map((o) => [o.id, o.type]))
	const linksBySource = new Map<string, TrailLink[]>()
	for (const l of linkRows) {
		const list = linksBySource.get(l.sourceId) ?? []
		list.push({
			type: l.targetType === 'object' ? (kindById.get(l.targetId) ?? 'object') : l.targetType,
			id: l.targetId,
		})
		linksBySource.set(l.sourceId, list)
	}

	const rows = page.map((r, i): TrailRow => {
		const meta = metas[i] as Meta
		const deciderId = text(meta, 'decider')
		const decider = deciderId ? byId.get(deciderId) : undefined
		if (r.type !== DECISION_TYPE) {
			// A knowledge page from the Protokol tools. Whatever its own source key says, it is written
			// by the tool that made the call, so it is protokol and self-reported. The page status stays
			// draft; where the decision stands is in decision_status. Reasons, assumptions and the
			// outcome note live in the body and stay out of the trail. A decider that is not an actor of
			// this workspace is free text, so only its type shows, never its name.
			const declared = text(meta, 'decider_type')
			const pageStatus = text(meta, 'decision_status')
			return {
				id: r.id,
				title: r.title ?? '',
				status: PAGE_STATUSES.find((s) => s === pageStatus) ?? 'decided',
				source: 'protokol',
				selfReported: true,
				deciderId: decider ? deciderId : null,
				deciderName: decider?.name ?? null,
				deciderType: decider
					? decider.type === 'agent'
						? 'agent'
						: 'human'
					: declared === 'agent' || declared === 'human'
						? declared
						: null,
				outcome: text(meta, 'outcome'),
				reviewDate: text(meta, 'review_date'),
				colour: text(meta, 'colour'),
				factors: pageFactors(meta),
				askedInProtokol: false,
				links: linksBySource.get(r.id) ?? [],
				createdAt: (r.createdAt ?? new Date(0)).toISOString(),
				what: r.title ?? null,
				assumptions: null,
				reversalCriteria: null,
				allowedBy: text(meta, 'allowed_by'),
			}
		}
		const source = asSource(text(meta, 'source'))
		return {
			id: r.id,
			title: r.title ?? '',
			status: r.status ?? 'decided',
			source,
			selfReported: source !== 'card_answer' && source !== 'action',
			deciderId,
			deciderName: decider?.name ?? null,
			deciderType: decider ? (decider.type === 'agent' ? 'agent' : 'human') : null,
			outcome: text(meta, 'outcome'),
			reviewDate: text(meta, 'review_date'),
			colour: text(meta, 'colour'),
			factors: text(meta, 'factors'),
			askedInProtokol: source === 'protokol' && r.status === 'review due',
			links: linksBySource.get(r.id) ?? [],
			createdAt: (r.createdAt ?? new Date(0)).toISOString(),
			what: text(meta, 'what'),
			assumptions: text(meta, 'assumptions'),
			reversalCriteria: text(meta, 'reversal_criteria'),
			allowedBy: text(meta, 'allowed_by'),
		}
	})
	return { rows, hasMore }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function isUuid(v: string): boolean {
	return UUID_RE.test(v)
}

/** A cursor is the last row's time and id, so two rows made in the same instant are not skipped. */
function encodeCursor(row: TrailRow): string {
	return `${row.createdAt}|${row.id}`
}

function decodeCursor(raw: string | undefined): { createdAt: Date; id: string } | undefined {
	if (!raw) return undefined
	const [iso, id] = raw.split('|')
	const createdAt = new Date(iso ?? '')
	if (!id || !isUuid(id) || Number.isNaN(createdAt.getTime())) return undefined
	return { createdAt, id }
}

export async function listTrail(
	db: Database,
	workspaceId: string,
	opts: { limit?: number; cursor?: string },
): Promise<{ items: TrailRow[]; nextCursor: string | null; total: number }> {
	const limit = Math.min(Math.max(opts.limit ?? PAGE_DEFAULT, 1), PAGE_MAX)
	const { rows, hasMore } = await loadRows(db, workspaceId, {
		limit,
		cursor: decodeCursor(opts.cursor),
	})
	const [counted] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(objects)
		.where(trailObjects(workspaceId))
	const last = rows[rows.length - 1]
	return {
		items: rows,
		nextCursor: hasMore && last ? encodeCursor(last) : null,
		total: counted?.n ?? 0,
	}
}

export type ExportFormat = 'markdown' | 'csv'

export interface ExportFile {
	filename: string
	mimeType: string
	content: string
	rowCount: number
	/** True when more decisions exist than the file holds. */
	cut: boolean
	hash: string
}

function csvCell(v: string): string {
	// A cell that starts with a formula character is read as a formula by a spreadsheet.
	const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v
	return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

function mdCell(v: string): string {
	return v.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function linksText(row: TrailRow): string {
	return row.links.map((l) => `${l.type}:${l.id}`).join(' ')
}

function sourceLabel(row: TrailRow): string {
	if (!row.source) return 'unknown'
	return row.selfReported ? `${row.source} (self-reported)` : row.source
}

function deciderLabel(row: TrailRow): string {
	const name = row.deciderName ?? 'not recorded'
	return row.deciderType ? `${name} (${row.deciderType})` : name
}

const BASE_COLUMNS = [
	'id',
	'date',
	'status',
	'source',
	'decider',
	'outcome',
	'review_date',
	'colour',
	'factors',
	'linked',
] as const
const FREE_TEXT_COLUMNS = ['what', 'assumptions', 'reversal_criteria', 'allowed_by'] as const

function cells(row: TrailRow, includeFreeText: boolean): string[] {
	const base = [
		row.id,
		row.createdAt.slice(0, 10),
		row.status,
		sourceLabel(row),
		deciderLabel(row),
		row.outcome ?? '',
		row.reviewDate ?? '',
		row.colour ?? '',
		row.factors ?? '',
		linksText(row),
	]
	if (!includeFreeText) return base
	return [
		...base,
		row.what ?? row.title,
		row.assumptions ?? '',
		row.reversalCriteria ?? '',
		row.allowedBy ?? '',
	]
}

/**
 * Builds the file for the workspace. The preview and the export call this with the same options,
 * so what the person read is what the file holds.
 */
export async function buildExport(
	db: Database,
	workspaceId: string,
	opts: { format: ExportFormat; includeFreeText: boolean },
): Promise<ExportFile> {
	const { rows, hasMore } = await loadRows(db, workspaceId, { limit: EXPORT_ROW_CAP })
	const columns: string[] = [...BASE_COLUMNS, ...(opts.includeFreeText ? FREE_TEXT_COLUMNS : [])]
	let content: string
	if (opts.format === 'csv') {
		const lines = [columns.join(',')]
		for (const row of rows) lines.push(cells(row, opts.includeFreeText).map(csvCell).join(','))
		content = `${lines.join('\n')}\n`
	} else {
		const lines = [
			'# Decision record',
			'',
			TRAIL_NOTE,
			'',
			opts.includeFreeText
				? 'Free text is included: what, assumptions, reasons to reverse and allowed by.'
				: 'Free text is left out. Linked items show as a type and an id only.',
			...(hasMore ? ['', `Cut at the newest ${EXPORT_ROW_CAP} decisions.`] : []),
			'',
			`| ${columns.join(' | ')} |`,
			`| ${columns.map(() => '---').join(' | ')} |`,
			...rows.map((row) => `| ${cells(row, opts.includeFreeText).map(mdCell).join(' | ')} |`),
		]
		content = `${lines.join('\n')}\n`
	}
	return {
		filename: `decision-record.${opts.format === 'csv' ? 'csv' : 'md'}`,
		mimeType: opts.format === 'csv' ? 'text/csv; charset=utf-8' : 'text/markdown; charset=utf-8',
		content,
		rowCount: rows.length,
		cut: hasMore,
		hash: createHash('sha256').update(content).digest('hex'),
	}
}

/**
 * The export was made. Counts and categories only: never a decision's text, title or id.
 */
export async function trackDecisionTrailExported(p: {
	workspaceId: string
	actorId: string
	format: ExportFormat
	includeFreeText: boolean
	rowCount: number
}): Promise<void> {
	try {
		await capturePosthogEvent('decision_trail_exported', p.actorId, {
			workspace_id: p.workspaceId,
			format: p.format,
			include_free_text: p.includeFreeText,
			row_count: p.rowCount,
		})
	} catch (err) {
		logger.warn('Failed to emit decision_trail_exported', { error: String(err) })
	}
}
