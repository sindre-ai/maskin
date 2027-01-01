/**
 * briefing-blocks-text.ts — the "Last 24 hours" and "Goals" blocks of the daily mail, as pure
 * functions: the same numbers in, the same sentences out. Every word is written here by code from
 * the counts in briefing-blocks-data.ts; no model is involved.
 *
 * Each block comes as a plain-text part and an HTML part. Both are empty when the block has
 * nothing to say, so the mail leaves the block out, heading included. The HTML is table cells with
 * inline widths and a text legend, no images, so a bar survives any mail client.
 *
 * Words: "findings", never "insights"; no bet, define, ideas or paused. Body text 16 px, secondary
 * text 14 px, nothing under 12 px.
 */
import type { UiLanguage } from '@maskin/shared'
import { formatDayMonth, formatDayMonthTime, formatNumber } from '../lib/i18n/format'
import { t } from '../lib/i18n/translate'
import type { AutoActionRow, AutoActionsBlock } from './briefing-auto-actions-data'
import type {
	AgentRow,
	BriefingBlocks,
	GoalRow,
	GoalState,
	LastDayBlock,
	TouchedByStatus,
} from './briefing-blocks-data'
import { FONT, clipAtWord, escapeHtml, quietLink } from './email-layout'

/** The app's brand blue. Dark-mode link colour (#6a8cff) lives in the m-lk class in email-layout. */
export const BRAND_BLUE = '#2545c8'

const INK = '#10131a'
const MUTED = '#5a6372'
const TRACK = '#e5e8ec'
const RISK = '#b45309'
const RISK_FILL = '#fef3c7'
const OK = '#166a49'
const OK_FILL = '#dff1e8'

export interface BlockPart {
	/** Lines for the plain-text mail, no leading or trailing blank line. Empty: leave the block out. */
	text: string[]
	/** HTML blocks for the layout, in reading order. Empty: leave the block out. */
	html: string[]
}

const NONE: BlockPart = { text: [], html: [] }

function numberLabel(n: number, language: UiLanguage): string {
	return formatNumber(language, n, 1)
}

/** "23 Dec" / "23. dec." in the person's timezone; UTC when the zone is not known. */
export function dayLabel(at: Date, timezone: string, language: UiLanguage = 'en'): string {
	return formatDayMonth(language, at, timezone)
}

/** The four tiles in a fixed order, each with a real number. A tile with no number is left out. */
export function tileList(
	block: LastDayBlock,
	language: UiLanguage = 'en',
): Array<{ value: number; label: string }> {
	const { tasksDone, inReview, findingsFiled, contactsAdded } = block.tiles
	return [
		{ value: tasksDone, label: t(language, 'blocks.tasksDone', { count: tasksDone }) },
		{ value: inReview, label: t(language, 'blocks.inReview') },
		{ value: findingsFiled, label: t(language, 'blocks.findingsFiled', { count: findingsFiled }) },
		{ value: contactsAdded, label: t(language, 'blocks.contactsAdded', { count: contactsAdded }) },
	].filter((tile) => tile.value > 0)
}

/** "33 done · 19 in progress · 12 in review · 2 blocked", parts with no tasks left out; '' with none. */
export function statusLine(touched: TouchedByStatus, language: UiLanguage = 'en'): string {
	return [
		[touched.done, t(language, 'blocks.status.done')],
		[touched.inProgress, t(language, 'blocks.status.inProgress')],
		[touched.inReview, t(language, 'blocks.status.inReview')],
		[touched.blocked, t(language, 'blocks.status.blocked')],
	]
		.filter(([n]) => (n as number) > 0)
		.map(([n, label]) => `${n} ${label}`)
		.join(' · ')
}

/** "Prospector finished 4 tasks". */
export function agentSentence(
	row: AgentRow,
	language: UiLanguage = 'en',
): { name: string; rest: string } {
	return {
		name: clipAtWord(row.name, 40),
		rest: t(language, 'blocks.finished', { count: row.finished }),
	}
}

function stateLabel(state: GoalState, language: UiLanguage): string {
	return t(language, `blocks.state.${state}`)
}

/** The one short line under a goal, by its chip. */
export function goalLine(goal: GoalRow, timezone: string, language: UiLanguage = 'en'): string {
	const due = goal.deadline ? dayLabel(goal.deadline, timezone, language) : null
	const changed = dayLabel(goal.changedAt, timezone, language)
	if (goal.state === 'at_risk') {
		const days = goal.daysLeft ?? 0
		if (days < 0) return t(language, 'blocks.goal.overdue', { due: due ?? '' })
		if (days === 0) return t(language, 'blocks.goal.dueToday', { due: due ?? '' })
		return t(language, 'blocks.goal.daysLeft', { count: days, due: due ?? '' })
	}
	if (goal.state === 'stalled') {
		return due
			? t(language, 'blocks.goal.stalledDue', { day: changed, due })
			: t(language, 'blocks.goal.stalled', { day: changed })
	}
	return due
		? t(language, 'blocks.goal.due', { due })
		: t(language, 'blocks.goal.lastChange', { day: changed })
}

function goalHeadline(goal: GoalRow, language: UiLanguage): string {
	return t(language, 'blocks.goal.headline', {
		title: clipAtWord(goal.title, 70),
		actual: numberLabel(goal.actual, language),
		target: numberLabel(goal.target, language),
	})
}

export function lastDayText(block: LastDayBlock | null, language: UiLanguage = 'en'): string[] {
	if (!block) return []
	const tiles = tileList(block, language)
	const status = statusLine(block.touched, language)
	const agents = block.agents.map((a) => {
		const s = agentSentence(a, language)
		return `${s.name} ${s.rest}`
	})
	if (tiles.length === 0 && agents.length === 0) return []
	return [
		t(language, 'blocks.lastDay'),
		...(tiles.length > 0 ? [tiles.map((tile) => `${tile.value} ${tile.label}`).join(' · ')] : []),
		...(status && tiles.length > 0 ? [status] : []),
		...agents,
	]
}

export function goalsText(
	goals: GoalRow[],
	timezone: string,
	language: UiLanguage = 'en',
): string[] {
	if (goals.length === 0) return []
	return [
		t(language, 'blocks.goals'),
		...goals.flatMap((g) => [
			`${goalHeadline(g, language)} (${g.percent}%)`,
			t(language, 'blocks.goal.stateLine', {
				state: stateLabel(g.state, language),
				line: goalLine(g, timezone, language),
			}),
		]),
	]
}

function heading(text: string): string {
	return `<p class="m-text" style="margin: 28px 0 8px; font-family: ${FONT}; font-size: 18px; line-height: 24px; font-weight: 700; color: ${INK};">${escapeHtml(text)}</p>`
}

function tileCell(tile: { value: number; label: string }): string {
	return `<td width="50%" valign="top" style="padding: 0 0 12px;"><div class="m-text" style="font-family: ${FONT}; font-size: 28px; line-height: 32px; font-weight: 700; color: ${INK};">${tile.value}</div><div class="m-muted" style="font-family: ${FONT}; font-size: 14px; line-height: 20px; color: ${MUTED};">${escapeHtml(tile.label)}</div></td>`
}

export function lastDayHtml(block: LastDayBlock | null, language: UiLanguage = 'en'): string[] {
	if (!block) return []
	const tiles = tileList(block, language)
	const status = statusLine(block.touched, language)
	if (tiles.length === 0 && block.agents.length === 0) return []
	const pairs: Array<Array<{ value: number; label: string }>> = []
	for (let i = 0; i < tiles.length; i += 2) pairs.push(tiles.slice(i, i + 2))
	const tileTable =
		tiles.length > 0
			? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${pairs
					.map(
						(pair) =>
							`<tr>${pair.map(tileCell).join('')}${pair.length === 1 ? '<td width="50%">&nbsp;</td>' : ''}</tr>`,
					)
					.join('')}</table>`
			: ''
	const statusHtml =
		status && tiles.length > 0
			? `<div class="m-muted m-rule" style="font-family: ${FONT}; font-size: 14px; line-height: 20px; color: ${MUTED}; padding-top: 4px; border-top: 1px solid ${TRACK};">${escapeHtml(status)}</div>`
			: ''
	const agentHtml = block.agents
		.map((a, i) => {
			const s = agentSentence(a, language)
			return `<div class="m-text" style="font-family: ${FONT}; font-size: 16px; line-height: 24px; color: ${INK}; padding-top: ${i === 0 ? 12 : 6}px;"><b>${escapeHtml(s.name)}</b> ${escapeHtml(s.rest)}</div>`
		})
		.join('')
	return [
		heading(t(language, 'blocks.lastDay')),
		`<table role="presentation" class="m-box" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #f6f7f9; border: 1px solid ${TRACK}; border-radius: 12px;"><tr><td style="padding: 18px 18px 14px;">${tileTable}${statusHtml}${agentHtml}</td></tr></table>`,
	]
}

/** A bar as two table cells with inline widths. At 0 or 100 percent it is one cell, so no client draws a zero-width cell. */
function bar(percent: number): string {
	const fill = `<td class="m-bar" height="8" bgcolor="${BRAND_BLUE}" style="background-color: ${BRAND_BLUE}; font-size: 0; line-height: 0; height: 8px;">&nbsp;</td>`
	const rest = `<td class="m-track" height="8" bgcolor="${TRACK}" style="background-color: ${TRACK}; font-size: 0; line-height: 0; height: 8px;">&nbsp;</td>`
	if (percent <= 0)
		return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-radius: 4px;"><tr>${rest}</tr></table>`
	if (percent >= 100)
		return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-radius: 4px;"><tr>${fill}</tr></table>`
	return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-radius: 4px;"><tr>${fill.replace('<td ', `<td width="${percent}%" `)}${rest.replace('<td ', `<td width="${100 - percent}%" `)}</tr></table>`
}

function stateChip(state: GoalState, language: UiLanguage): string {
	const ok = state === 'on_track'
	return `<span class="${ok ? 'm-chip-ok' : 'm-chip-risk'}" style="display: inline-block; padding: 0 8px; border-radius: 6px; font-family: ${FONT}; font-size: 13px; line-height: 20px; font-weight: 700; background-color: ${ok ? OK_FILL : RISK_FILL}; color: ${ok ? OK : RISK};">${stateLabel(state, language)}</span>`
}

export function goalsHtml(
	goals: GoalRow[],
	timezone: string,
	urlFor: (path: string) => string,
	language: UiLanguage = 'en',
): string[] {
	if (goals.length === 0) return []
	const rows = goals
		.map(
			(g, i) =>
				`<div style="padding-top: ${i === 0 ? 0 : 18}px;"><a class="m-lk" href="${escapeHtml(urlFor(g.path))}" style="font-family: ${FONT}; font-size: 16px; line-height: 24px; font-weight: 700; color: ${INK}; text-decoration: none;">${escapeHtml(goalHeadline(g, language))}</a></div><div style="padding: 8px 0;">${bar(g.percent)}</div><div class="m-muted" style="font-family: ${FONT}; font-size: 14px; line-height: 22px; color: ${MUTED};">${stateChip(g.state, language)} ${escapeHtml(goalLine(g, timezone, language))}</div>`,
		)
		.join('')
	return [
		heading(t(language, 'blocks.goals')),
		`<table role="presentation" class="m-box" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #f6f7f9; border: 1px solid ${TRACK}; border-radius: 12px;"><tr><td style="padding: 18px;">${rows}</td></tr></table>`,
	]
}

/** Both blocks, in the mail's order: Last 24 hours, then Goals. A block with no data is not in the result. */
export function briefingBlockParts(
	blocks: BriefingBlocks,
	args: { timezone: string; urlFor: (path: string) => string; language?: UiLanguage },
): { lastDay: BlockPart; goals: BlockPart } {
	const language = args.language ?? 'en'
	const lastDayLines = lastDayText(blocks.lastDay, language)
	return {
		lastDay:
			lastDayLines.length > 0
				? { text: lastDayLines, html: lastDayHtml(blocks.lastDay, language) }
				: NONE,
		goals:
			blocks.goals.length > 0
				? {
						text: goalsText(blocks.goals, args.timezone, language),
						html: goalsHtml(blocks.goals, args.timezone, args.urlFor, language),
					}
				: NONE,
	}
}

// ── Done on their own: what agents did without asking, for owners and admins ──

/** The held send kinds that have their own wording (blocks.noun.<kind>). Anything else reads "action". */
const KIND_KEYS: Record<string, string> = {
	agent_email: 'email',
	email: 'email',
	linkedin_comment: 'linkedin_comment',
	linkedin_comment_reply: 'linkedin_comment_reply',
	linkedin_connection_request: 'linkedin_connection_request',
	linkedin_inmail: 'linkedin_message',
	linkedin_message: 'linkedin_message',
	linkedin_post: 'linkedin_post',
	linkedin_post_edit: 'linkedin_post_edit',
	slack_edit: 'slack_edit',
	slack_message: 'slack_message',
}

/** "29 Dec 14:20" / "29. dec. 14.20" in the person's timezone; UTC when the zone is not known. */
function timeLabel(at: Date, timezone: string, language: UiLanguage): string {
	return formatDayMonthTime(language, at, timezone)
}

/** One sentence per row, written from the row's state and kind only. */
export function autoActionSentence(
	row: AutoActionRow,
	language: UiLanguage = 'en',
): {
	name: string
	rest: string
	/** The space between name and rest; empty when rest starts with 's. */
	gap: string
} {
	const name = row.agentName ?? t(language, 'notify.anAgent')
	const kind = KIND_KEYS[row.kind] ?? 'action'
	const slots = {
		noun: t(language, `blocks.noun.${kind}` as 'blocks.noun.email'),
		nounA: t(language, `blocks.nounA.${kind}` as 'blocks.nounA.email'),
	}
	const key = {
		done: 'blocks.auto.done',
		checked: 'blocks.auto.checked',
		cancelled: 'blocks.auto.cancelled',
		back_to_ask: 'blocks.auto.backToAsk',
		dropped: 'blocks.auto.dropped',
	}[row.state] as 'blocks.auto.done'
	const rest = t(language, key, slots)
	return { name, gap: rest.startsWith("'s") ? '' : ' ', rest }
}

function autoActionLinks(
	row: AutoActionRow,
	urlFor: (path: string) => string,
	language: UiLanguage,
): Array<{ url: string; label: string }> {
	// A mail sends nothing and the web app has no screen for the tap yet, so the one link opens the
	// Why page and promises only that: a row with a tap open says the person can review it there.
	return [
		{
			url: urlFor(row.whyPath),
			label: t(language, row.tap ? 'blocks.auto.whyReview' : 'blocks.auto.why'),
		},
	]
}

function moreAutoActionsText(block: AutoActionsBlock, language: UiLanguage): string {
	return t(language, 'blocks.auto.more', { count: block.more })
}

export function autoActionsText(
	block: AutoActionsBlock | null | undefined,
	args: {
		timezone: string
		urlFor: (path: string) => string
		moreUrl: string
		language?: UiLanguage
	},
): string[] {
	if (!block || block.rows.length === 0) return []
	const language = args.language ?? 'en'
	return [
		t(language, 'blocks.autoActions'),
		...block.rows.flatMap((row) => {
			const s = autoActionSentence(row, language)
			return [
				`- ${s.name}${s.gap}${s.rest} (${row.workspaceName}, ${timeLabel(row.at, args.timezone, language)})`,
				...autoActionLinks(row, args.urlFor, language).map((l) => `  ${l.label}: ${l.url}`),
			]
		}),
		...(block.more > 0 ? [`${moreAutoActionsText(block, language)}: ${args.moreUrl}`] : []),
	]
}

export function autoActionsHtml(
	block: AutoActionsBlock | null | undefined,
	args: {
		timezone: string
		urlFor: (path: string) => string
		moreUrl: string
		language?: UiLanguage
	},
): string[] {
	if (!block || block.rows.length === 0) return []
	const language = args.language ?? 'en'
	const rows = block.rows
		.map((row, i) => {
			const s = autoActionSentence(row, language)
			const links = autoActionLinks(row, args.urlFor, language)
				.map((l) => quietLink(l.url, l.label))
				.join(' &nbsp;&middot;&nbsp; ')
			return `<div class="m-text" style="font-family: ${FONT}; font-size: 16px; line-height: 24px; color: ${INK}; padding-top: ${i === 0 ? 0 : 16}px;"><b>${escapeHtml(s.name)}</b>${s.gap}${escapeHtml(s.rest)}</div><div class="m-muted" style="font-family: ${FONT}; font-size: 14px; line-height: 22px; color: ${MUTED};">${escapeHtml(t(language, 'blocks.auto.rowWhere', { workspace: row.workspaceName, when: timeLabel(row.at, args.timezone, language) }))}</div><div class="m-muted" style="font-family: ${FONT}; font-size: 14px; line-height: 22px; color: ${MUTED}; padding-top: 4px;">${links}</div>`
		})
		.join('')
	const more =
		block.more > 0
			? `<div class="m-muted" style="font-family: ${FONT}; font-size: 14px; line-height: 22px; color: ${MUTED}; padding-top: 16px;">${quietLink(args.moreUrl, moreAutoActionsText(block, language))}</div>`
			: ''
	return [
		heading(t(language, 'blocks.autoActions')),
		`<table role="presentation" class="m-box" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #f6f7f9; border: 1px solid ${TRACK}; border-radius: 12px;"><tr><td style="padding: 18px;">${rows}${more}</td></tr></table>`,
	]
}
