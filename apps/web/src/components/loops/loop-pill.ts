import type { LoopSummary } from '@/lib/api'
import i18n from '@/lib/i18n'

// The labels are getters so they are looked up when they are read (at render), in the language
// the interface shows then, not once when this file loads.
export const LOOP_PILL_STYLES: Record<
	LoopSummary['pill'],
	{ label: string; dot: string; text: string }
> = {
	draft: {
		get label() {
			return i18n.t('agents:flow.pill.draft')
		},
		dot: 'bg-muted-foreground',
		text: 'text-muted-foreground',
	},
	pilot: {
		get label() {
			return i18n.t('agents:flow.pill.pilot')
		},
		dot: 'bg-success',
		text: 'text-foreground',
	},
	supervised: {
		get label() {
			return i18n.t('agents:flow.pill.supervised')
		},
		dot: 'bg-success',
		text: 'text-foreground',
	},
	live: {
		get label() {
			return i18n.t('agents:flow.pill.live')
		},
		dot: 'bg-success',
		text: 'text-success',
	},
	archived: {
		get label() {
			return i18n.t('agents:flow.pill.archived')
		},
		dot: 'bg-muted-foreground',
		text: 'text-muted-foreground',
	},
	paused: {
		get label() {
			return i18n.t('agents:flow.pill.paused')
		},
		dot: 'bg-muted-foreground',
		text: 'text-muted-foreground',
	},
	waiting_on_you: {
		get label() {
			return i18n.t('agents:flow.pill.waitingOnYou')
		},
		dot: 'bg-warning',
		text: 'text-warning',
	},
}

/**
 * Style lookup that never throws. A pill value the table does not know (a new
 * status shipped by the server before this build, or stale cached data) shows
 * its raw text in the muted style instead of crashing the page.
 */
export function loopPillStyle(pill: string): { label: string; dot: string; text: string } {
	return (
		(LOOP_PILL_STYLES as Record<string, (typeof LOOP_PILL_STYLES)[LoopSummary['pill']]>)[pill] ?? {
			label: pill,
			dot: 'bg-muted-foreground',
			text: 'text-muted-foreground',
		}
	)
}

/**
 * The three "live" rungs of the autonomy ladder — a loop that is actually
 * running work through its triggers. `draft`, `paused` and `archived` are not live, and
 * `waiting_on_you` is a per-viewer overlay on a live status rather than a
 * state of the loop itself (see `loopPillSchema` in
 * `packages/shared/src/schemas/loops.ts`).
 *
 * This replaces the pre-#1396 single `running` status: the status model became
 * a graduated ladder, so "is this loop working?" is now a set membership test
 * rather than an equality check. Defined once here so the pulsing-dot and
 * colour rules in LoopRow / LoopStats / the loop detail header can't drift.
 */
const LIVE_LOOP_PILLS = new Set<LoopSummary['pill']>(['pilot', 'supervised', 'live'])

export function isLiveLoopPill(pill: LoopSummary['pill']): boolean {
	return LIVE_LOOP_PILLS.has(pill)
}

/**
 * Composite "paused, upgrade" pill overlay — rendered next to a `paused` loop's
 * state label when the workspace is out of usage. Not a member of the
 * `LoopSummary.pill` enum on purpose: the loop's stored status stays `paused`
 * and the out-of-usage signal comes from workspace billing, so the overlay is
 * derived at render time rather than pushed onto the read schema. Amber tokens
 * match the `waiting_on_you` pill family (see `LOOP_PILL_STYLES` above) so
 * paused-by-usage and needs-your-attention share one warning vocabulary.
 *
 * Top-up is closed, so the pill says "Upgrade" like the left-nav trial card and
 * opens the same place (Billing). Same words with the percent flag on or off.
 */
export const UPGRADE_PILL = {
	get label() {
		return i18n.t('agents:flow.pill.upgrade')
	},
	get mobileLabel() {
		return i18n.t('agents:flow.pill.upgrade')
	},
	get ariaLabel() {
		return i18n.t('agents:flow.pill.upgradeAria')
	},
	get tooltip() {
		return i18n.t('agents:flow.pill.upgradeTooltip')
	},
}

/**
 * Predicate for whether the NO CREDITS pill should render alongside a row's
 * state label. Kept as a pure function so LoopRow and any future consumer
 * (Objects list already ships its own PAUSED · NO CREDITS pill; a loop detail
 * header would reuse the same rule) can't drift on the "paused AND empty
 * wallet" definition.
 */
export function shouldShowNoCreditsPill(
	pill: LoopSummary['pill'],
	creditBalanceCents: number | null | undefined,
): boolean {
	return pill === 'paused' && typeof creditBalanceCents === 'number' && creditBalanceCents <= 0
}
