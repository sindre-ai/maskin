import i18n from '@/lib/i18n'
import {
	Container,
	FileText,
	Lightbulb,
	type LucideIcon,
	MessageCircle,
	SquareCheck,
	Target,
} from 'lucide-react'

export const statusColors: Record<string, { bg: string; text: string }> = {
	new: { bg: 'bg-status-new-bg', text: 'text-status-new-text' },
	backlog: { bg: 'bg-status-backlog-bg', text: 'text-status-backlog-text' },
	todo: { bg: 'bg-status-todo-bg', text: 'text-status-todo-text' },
	processing: { bg: 'bg-status-processing-bg', text: 'text-status-processing-text' },
	in_progress: { bg: 'bg-status-in_progress-bg', text: 'text-status-in_progress-text' },
	active: { bg: 'bg-status-active-bg', text: 'text-status-active-text' },
	opportunity: { bg: 'bg-status-opportunity-bg', text: 'text-status-opportunity-text' },
	proposed: { bg: 'bg-status-proposed-bg', text: 'text-status-proposed-text' },
	clustered: { bg: 'bg-status-clustered-bg', text: 'text-status-clustered-text' },
	done: { bg: 'bg-status-done-bg', text: 'text-status-done-text' },
	completed: { bg: 'bg-status-completed-bg', text: 'text-status-completed-text' },
	succeeded: { bg: 'bg-status-succeeded-bg', text: 'text-status-succeeded-text' },
	queued: { bg: 'bg-status-processing-bg', text: 'text-status-processing-text' },
	blocked: { bg: 'bg-status-blocked-bg', text: 'text-status-blocked-text' },
	failed: { bg: 'bg-status-failed-bg', text: 'text-status-failed-text' },
	paused: { bg: 'bg-status-paused-bg', text: 'text-status-paused-text' },
	discarded: { bg: 'bg-status-discarded-bg', text: 'text-status-discarded-text' },
	qualified: { bg: 'bg-status-qualified-bg', text: 'text-status-qualified-text' },
	define: { bg: 'bg-status-define-bg', text: 'text-status-define-text' },
	live: { bg: 'bg-status-live-bg', text: 'text-status-live-text' },
	scored: { bg: 'bg-status-scored-bg', text: 'text-status-scored-text' },
	parked: { bg: 'bg-status-parked-bg', text: 'text-status-parked-text' },
	archived: { bg: 'bg-status-archived-bg', text: 'text-status-archived-text' },
	in_review: { bg: 'bg-status-in_review-bg', text: 'text-status-in_review-text' },
	validated: { bg: 'bg-status-validated-bg', text: 'text-status-validated-text' },
	holding: { bg: 'bg-status-holding-bg', text: 'text-status-holding-text' },
	'at-risk': { bg: 'bg-status-at_risk-bg', text: 'text-status-at_risk-text' },
	breached: { bg: 'bg-status-breached-bg', text: 'text-status-breached-text' },
	pending: { bg: 'bg-status-processing-bg', text: 'text-status-processing-text' },
	starting: { bg: 'bg-status-processing-bg', text: 'text-status-processing-text' },
	running: { bg: 'bg-status-active-bg', text: 'text-status-active-text' },
	snapshotting: { bg: 'bg-status-processing-bg', text: 'text-status-processing-text' },
	waiting_for_input: { bg: 'bg-status-blocked-bg', text: 'text-status-blocked-text' },
	timeout: { bg: 'bg-status-failed-bg', text: 'text-status-failed-text' },
	// Billing lifecycle — AHEAD OF THE BACKEND. No billing route exists yet; these
	// statuses are the plan/invoice vocabulary the upcoming billing work will
	// write, landed here so the screens that consume it have styling from day one.
	// See the `billing` block in `lib/api.ts` for the rest of the placeholder
	// surface and the note on what has to be re-checked when it ships.
	//
	// They earn their place regardless of timing: StatusBadge falls through to a
	// hardcoded zinc-700/zinc-300 default for any unknown status, which is a dark
	// pill with low-contrast text — on a white invoice row, on the one card a user
	// most needs to be able to read.
	paid: { bg: 'bg-status-succeeded-bg', text: 'text-status-succeeded-text' },
	inactive: { bg: 'bg-status-parked-bg', text: 'text-status-parked-text' },
	past_due: { bg: 'bg-status-at_risk-bg', text: 'text-status-at_risk-text' },
	declined: { bg: 'bg-status-failed-bg', text: 'text-status-failed-text' },
	canceled: { bg: 'bg-status-discarded-bg', text: 'text-status-discarded-text' },
}

// Lucide glyphs per object type, for the TypeBadge tile. These replaced an
// emoji map (💡 🎯 ☐) that nothing rendered — the design system forbids emoji
// outright, so it could only ever have been a latent violation.
export const typeIcons: Record<string, LucideIcon> = {
	insight: Lightbulb,
	bet: Target,
	task: SquareCheck,
	// S2 · provenance graph endpoints (bet 34706e2f). `session` uses
	// `Container` to echo how sessions are visualised elsewhere in the app
	// (session-manager spins up ephemeral containers); `conversation` uses
	// `MessageCircle` for the chat surface; `file` uses `FileText` for the
	// generic-document affordance.
	file: FileText,
	conversation: MessageCircle,
	session: Container,
}

export const typeColors: Record<string, { bg: string; text: string }> = {
	insight: { bg: 'bg-type-insight-bg', text: 'text-type-insight-text' },
	bet: { bg: 'bg-type-bet-bg', text: 'text-type-bet-text' },
	task: { bg: 'bg-type-task-bg', text: 'text-type-task-text' },
	file: { bg: 'bg-type-file-bg', text: 'text-type-file-text' },
	conversation: { bg: 'bg-type-conversation-bg', text: 'text-type-conversation-text' },
	session: { bg: 'bg-type-session-bg', text: 'text-type-session-text' },
}

/** Fallback for extension-defined types not in the hardcoded maps */
export const defaultTypeColor = { bg: 'bg-muted', text: 'text-muted-foreground' }
export const defaultStatusColor = { bg: 'bg-muted', text: 'text-muted-foreground' }

export function getTypeColor(type: string) {
	return typeColors[type] ?? defaultTypeColor
}

export const TYPE_LABELS: Record<string, string> = {
	insight: 'Insight',
	bet: 'Bet',
	task: 'Task',
	loop: 'Flow',
	file: 'File',
	conversation: 'Chat',
	session: 'Session',
}

/** The type's name in the interface language. Types without Danish wording show the English name. */
export function typeLabel(type: string): string {
	const fallback = TYPE_LABELS[type] ?? type
	return i18n.t([`shared:objectType.${type}`, `objects:objectType.${type}`], {
		defaultValue: fallback,
	})
}

/** Plain-words label for a relationship type, e.g. breaks_into -> "breaks into". The
 *  in_loop type is shown as "in flow" because people read Flow, not loop. */
export function relationshipTypeLabel(type: string): string {
	return i18n.t(`objects:relationship.${type}`, {
		defaultValue: type.replace(/_/g, ' ').replace(/\bloop\b/g, 'flow'),
	})
}

// Human-readable labels for the workflow statuses the /search view ships with.
// Custom statuses configured in workspace settings render via `statusLabel`'s
// humanize fallback (underscores → spaces).
export const STATUS_LABELS: Record<string, string> = {
	active: 'Active',
	in_progress: 'In progress',
	backlog: 'Backlog',
	todo: 'To do',
	define: 'Define',
	in_review: 'In review',
	done: 'Done',
	validated: 'Validated',
}

/** The status name in the interface language. The stored value stays the English code; a status
 *  without wording (a workspace's own) shows as written. */
export function statusLabel(status: string): string {
	const fallback = STATUS_LABELS[status] ?? status.replace(/_/g, ' ')
	if (i18n.language === 'en') return fallback
	return i18n.t([`shared:status.${status}`, `objects:status.${status}`], {
		defaultValue: fallback,
	})
}

export type StatusStage =
	| 'todo'
	| 'define'
	| 'progress'
	| 'review'
	| 'done'
	| 'cancelled'
	| 'blocked'
	| 'archived'
	| 'unknown'

const STAGE_STATUSES: Record<Exclude<StatusStage, 'unknown'>, readonly string[]> = {
	done: ['done', 'completed', 'complete', 'validated', 'succeeded', 'closed', 'shipped', 'merged'],
	review: ['in_review', 'review', 'reviewing', 'ready_for_review', 'live', 'scored'],
	progress: ['in_progress', 'active', 'processing', 'running', 'working', 'testing', 'supervised'],
	cancelled: ['cancelled', 'canceled', 'discarded', 'failed', 'rejected', 'abandoned'],
	blocked: ['blocked', 'paused', 'parked', 'on_hold', 'at_risk', 'stalled'],
	archived: ['archived'],
	define: ['define', 'pilot'],
	todo: [
		'backlog',
		'todo',
		'to_do',
		'new',
		'draft',
		'proposed',
		'opportunity',
		'open',
		'queued',
		'pending',
		'planned',
		'triage',
		'clustered',
		'signal',
	],
}

// The v3 status ring has a stage per kind of status: a dashed ring (not
// started), a quarter filled (define), half filled (in progress), three quarters filled (in review), a
// solid tick (done), a cross (cancelled), a pause mark in the warning colour
// (blocked) and a muted ring with a short dash (archived). Workspace statuses are free text, so anything unrecognised is
// `unknown` — its row shows the word beside a neutral ring rather than passing
// itself off as "not started".
export function statusStage(status: string): StatusStage {
	const s = status.toLowerCase().replace(/[\s-]+/g, '_')
	for (const stage of Object.keys(STAGE_STATUSES) as Exclude<StatusStage, 'unknown'>[]) {
		if (STAGE_STATUSES[stage].includes(s)) return stage
	}
	return 'unknown'
}

export function getStatusColor(status: string) {
	return statusColors[status] ?? defaultStatusColor
}

/**
 * Where API calls go. Empty (the default) means the page's own host. In production it is set to
 * a second hostname that reaches the app server directly, so API traffic skips the Cloudflare
 * Worker in front of the page host. The server's CORS policy has to allow this page's origin.
 * Sign-in is a bearer key in localStorage, not a cookie, so it works across the two hosts.
 */
export const API_ORIGIN = (import.meta.env.VITE_API_ORIGIN ?? '').replace(/\/+$/, '')

export const API_BASE = `${API_ORIGIN}/api`

/** Same host as the page, never API_ORIGIN. For the one call that depends on a cookie. */
export const SAME_ORIGIN_API_BASE = '/api'

// One-line copy for the built-in object types (mockup NEWKINDS, lines 254-262).
// Module and custom types deliberately have no entry — we describe a type only
// when the product actually defines it, and fall back to the bare label.
export const objectTypeDescriptions: Record<string, string> = {
	insight: 'A structured finding, linked to its evidence',
	bet: 'A hypothesis to run across cycles',
	task: 'A piece of work to track through to done',
}
