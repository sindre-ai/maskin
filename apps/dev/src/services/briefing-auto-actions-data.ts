/**
 * briefing-auto-actions-data.ts — the "Done on their own" block of the daily mail: what agents
 * did without asking in the last 24 hours (released held sends, cancelled ones, ones sent back,
 * and rows that dropped a tier), read from the held-sends digest function.
 *
 * The rows are workspace-wide, not per person, so only owners and admins get them. Ids, kinds,
 * agent names and times only: never message text, a recipient or a title (the digest lines carry
 * none). Muted workspaces are left out, as everywhere in the mail.
 */
import type { Database } from '@maskin/db'
import { buildAutoActionDigest } from '../lib/held-sends/digest'
import type { DigestLine } from '../lib/held-sends/digest'
import { logger } from '../lib/logger'

/** Rows shown in the mail; the rest are counted in the "more" link. */
export const MAX_AUTO_ACTION_ROWS = 3

export type AutoActionState = 'done' | 'checked' | 'cancelled' | 'back_to_ask' | 'dropped'

export interface AutoActionRow {
	actionId: string
	workspaceId: string
	workspaceName: string
	/** Null when the agent is gone. */
	agentName: string | null
	/** The held send's kind, such as "email" or "linkedin_post". */
	kind: string
	state: AutoActionState
	at: Date
	/** The Why page of this action, a path on the web app. */
	whyPath: string
	/** The tap that is open for this row, if any: "it should not have gone" or "put back". */
	tap: 'not_gone' | 'put_back' | null
}

export interface AutoActionsBlock {
	rows: AutoActionRow[]
	/** Rows over the cap, not shown. */
	more: number
	/** The workspace the "more" link opens: the one with the most rows. */
	anchorWorkspaceId: string
}

/** Rows that need a tap come first (a drop can be put back), then the newest. */
const STATE_RANK: Record<AutoActionState, number> = {
	dropped: 0,
	back_to_ask: 1,
	cancelled: 2,
	checked: 3,
	done: 3,
}

/** Pure: the rows of one workspace's digest. An action that dropped is one row, not two. */
export function rowsOfDigest(
	workspace: { id: string; name: string },
	lists: {
		done: DigestLine[]
		checked: DigestLine[]
		cancelled: DigestLine[]
		back_to_ask: DigestLine[]
		row_drops: DigestLine[]
	},
): AutoActionRow[] {
	const dropped = new Set(lists.row_drops.map((l) => l.action_id))
	const make = (l: DigestLine, state: AutoActionState): AutoActionRow => ({
		actionId: l.action_id,
		workspaceId: workspace.id,
		workspaceName: workspace.name,
		agentName: l.agent_name,
		kind: l.kind,
		state,
		at: new Date(l.at),
		whyPath: l.why_path,
		tap: l.taps.put_back ? 'put_back' : l.taps.not_gone ? 'not_gone' : null,
	})
	return [
		...lists.row_drops.map((l) => make(l, 'dropped')),
		...lists.done.filter((l) => !dropped.has(l.action_id)).map((l) => make(l, 'done')),
		...lists.checked.filter((l) => !dropped.has(l.action_id)).map((l) => make(l, 'checked')),
		...lists.cancelled.filter((l) => !dropped.has(l.action_id)).map((l) => make(l, 'cancelled')),
		...lists.back_to_ask
			.filter((l) => !dropped.has(l.action_id))
			.map((l) => make(l, 'back_to_ask')),
	]
}

/** Pure: rank, cap and count. Null when there is nothing, so the mail leaves the block out. */
export function shapeAutoActions(rows: AutoActionRow[]): AutoActionsBlock | null {
	if (rows.length === 0) return null
	const ranked = [...rows].sort(
		(a, b) =>
			STATE_RANK[a.state] - STATE_RANK[b.state] ||
			b.at.getTime() - a.at.getTime() ||
			(a.actionId < b.actionId ? -1 : 1),
	)
	const perWorkspace = new Map<string, number>()
	for (const r of rows) perWorkspace.set(r.workspaceId, (perWorkspace.get(r.workspaceId) ?? 0) + 1)
	const anchor = [...perWorkspace.entries()].sort(
		(a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
	)[0]?.[0]
	return {
		rows: ranked.slice(0, MAX_AUTO_ACTION_ROWS),
		more: Math.max(ranked.length - MAX_AUTO_ACTION_ROWS, 0),
		anchorWorkspaceId: anchor ?? ranked[0]?.workspaceId ?? '',
	}
}

/**
 * The block for one person. `workspaces` are the ones they belong to and have not muted, with
 * their role; only owner and admin workspaces are read. A failed read leaves the block out and the
 * mail still goes.
 */
export async function loadAutoActions(
	db: Database,
	input: {
		workspaces: Array<{ id: string; name: string; role: string }>
		now: Date
		timezone: string | null
	},
): Promise<AutoActionsBlock | null> {
	const eligible = input.workspaces.filter((w) => w.role === 'owner' || w.role === 'admin')
	if (eligible.length === 0) return null
	const rows: AutoActionRow[] = []
	for (const w of eligible) {
		try {
			const digest = await buildAutoActionDigest(db, {
				workspaceId: w.id,
				now: input.now,
				timezone: input.timezone,
			})
			rows.push(...rowsOfDigest(w, digest))
		} catch (err) {
			logger.warn('Digest auto-actions failed', { workspaceId: w.id, error: String(err) })
		}
	}
	return shapeAutoActions(rows)
}
