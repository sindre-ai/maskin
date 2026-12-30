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

function plural(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`
}

function numberLabel(n: number): string {
	return new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(n)
}

/** "23 Dec" in the person's timezone; UTC when the zone is not known. */
export function dayLabel(at: Date, timezone: string): string {
	const options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' }
	try {
		return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: timezone }).format(at)
	} catch {
		return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(at)
	}
}

/** The four tiles in a fixed order, each with a real number. A tile with no number is left out. */
export function tileList(block: LastDayBlock): Array<{ value: number; label: string }> {
	const { tasksDone, inReview, findingsFiled, contactsAdded } = block.tiles
	return [
		{ value: tasksDone, label: tasksDone === 1 ? 'task done' : 'tasks done' },
		{ value: inReview, label: 'in review' },
		{ value: findingsFiled, label: findingsFiled === 1 ? 'finding filed' : 'findings filed' },
		{ value: contactsAdded, label: contactsAdded === 1 ? 'contact added' : 'contacts added' },
	].filter((t) => t.value > 0)
}

/** "33 done · 19 in progress · 12 in review · 2 blocked", parts with no tasks left out; '' with none. */
export function statusLine(touched: TouchedByStatus): string {
	return [
		[touched.done, 'done'],
		[touched.inProgress, 'in progress'],
		[touched.inReview, 'in review'],
		[touched.blocked, 'blocked'],
	]
		.filter(([n]) => (n as number) > 0)
		.map(([n, label]) => `${n} ${label}`)
		.join(' · ')
}

/** "Prospector finished 4 tasks". */
export function agentSentence(row: AgentRow): { name: string; rest: string } {
	return {
		name: clipAtWord(row.name, 40),
		rest: `finished ${plural(row.finished, 'task', 'tasks')}`,
	}
}

const STATE_LABEL: Record<GoalState, string> = {
	at_risk: 'At risk',
	stalled: 'Stalled',
	on_track: 'On track',
}

/** The one short line under a goal, by its chip. */
export function goalLine(goal: GoalRow, timezone: string): string {
	const due = goal.deadline ? dayLabel(goal.deadline, timezone) : null
	if (goal.state === 'at_risk') {
		const days = goal.daysLeft ?? 0
		if (days < 0) return `Overdue. Was due ${due}.`
		if (days === 0) return `Due today, ${due}.`
		return `${plural(days, 'day', 'days')} left. Due ${due}.`
	}
	if (goal.state === 'stalled') {
		return `No change since ${dayLabel(goal.changedAt, timezone)}.${due ? ` Due ${due}.` : ''}`
	}
	return due ? `Due ${due}.` : `Last change ${dayLabel(goal.changedAt, timezone)}.`
}

function goalHeadline(goal: GoalRow): string {
	return `${clipAtWord(goal.title, 70)}: ${numberLabel(goal.actual)} of ${numberLabel(goal.target)}`
}

export function lastDayText(block: LastDayBlock | null): string[] {
	if (!block) return []
	const tiles = tileList(block)
	const status = statusLine(block.touched)
	const agents = block.agents.map((a) => {
		const s = agentSentence(a)
		return `${s.name} ${s.rest}`
	})
	if (tiles.length === 0 && agents.length === 0) return []
	return [
		'Last 24 hours',
		...(tiles.length > 0 ? [tiles.map((t) => `${t.value} ${t.label}`).join(' · ')] : []),
		...(status && tiles.length > 0 ? [status] : []),
		...agents,
	]
}

export function goalsText(goals: GoalRow[], timezone: string): string[] {
	if (goals.length === 0) return []
	return [
		'Goals',
		...goals.flatMap((g) => [
			`${goalHeadline(g)} (${g.percent}%)`,
			`${STATE_LABEL[g.state]}. ${goalLine(g, timezone)}`,
		]),
	]
}

function heading(text: string): string {
	return `<p class="m-text" style="margin: 28px 0 8px; font-family: ${FONT}; font-size: 18px; line-height: 24px; font-weight: 700; color: ${INK};">${escapeHtml(text)}</p>`
}

function tileCell(t: { value: number; label: string }): string {
	return `<td width="50%" valign="top" style="padding: 0 0 12px;"><div class="m-text" style="font-family: ${FONT}; font-size: 28px; line-height: 32px; font-weight: 700; color: ${INK};">${t.value}</div><div class="m-muted" style="font-family: ${FONT}; font-size: 14px; line-height: 20px; color: ${MUTED};">${escapeHtml(t.label)}</div></td>`
}

export function lastDayHtml(block: LastDayBlock | null): string[] {
	if (!block) return []
	const tiles = tileList(block)
	const status = statusLine(block.touched)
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
			const s = agentSentence(a)
			return `<div class="m-text" style="font-family: ${FONT}; font-size: 16px; line-height: 24px; color: ${INK}; padding-top: ${i === 0 ? 12 : 6}px;"><b>${escapeHtml(s.name)}</b> ${escapeHtml(s.rest)}</div>`
		})
		.join('')
	return [
		heading('Last 24 hours'),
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

function stateChip(state: GoalState): string {
	const ok = state === 'on_track'
	return `<span class="${ok ? 'm-chip-ok' : 'm-chip-risk'}" style="display: inline-block; padding: 0 8px; border-radius: 6px; font-family: ${FONT}; font-size: 13px; line-height: 20px; font-weight: 700; background-color: ${ok ? OK_FILL : RISK_FILL}; color: ${ok ? OK : RISK};">${STATE_LABEL[state]}</span>`
}

export function goalsHtml(
	goals: GoalRow[],
	timezone: string,
	urlFor: (path: string) => string,
): string[] {
	if (goals.length === 0) return []
	const rows = goals
		.map(
			(g, i) =>
				`<div style="padding-top: ${i === 0 ? 0 : 18}px;"><a class="m-lk" href="${escapeHtml(urlFor(g.path))}" style="font-family: ${FONT}; font-size: 16px; line-height: 24px; font-weight: 700; color: ${INK}; text-decoration: none;">${escapeHtml(goalHeadline(g))}</a></div><div style="padding: 8px 0;">${bar(g.percent)}</div><div class="m-muted" style="font-family: ${FONT}; font-size: 14px; line-height: 22px; color: ${MUTED};">${stateChip(g.state)} ${escapeHtml(goalLine(g, timezone))}</div>`,
		)
		.join('')
	return [
		heading('Goals'),
		`<table role="presentation" class="m-box" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #f6f7f9; border: 1px solid ${TRACK}; border-radius: 12px;"><tr><td style="padding: 18px;">${rows}</td></tr></table>`,
	]
}

/** Both blocks, in the mail's order: Last 24 hours, then Goals. A block with no data is not in the result. */
export function briefingBlockParts(
	blocks: BriefingBlocks,
	args: { timezone: string; urlFor: (path: string) => string },
): { lastDay: BlockPart; goals: BlockPart } {
	const lastDayLines = lastDayText(blocks.lastDay)
	return {
		lastDay:
			lastDayLines.length > 0 ? { text: lastDayLines, html: lastDayHtml(blocks.lastDay) } : NONE,
		goals:
			blocks.goals.length > 0
				? {
						text: goalsText(blocks.goals, args.timezone),
						html: goalsHtml(blocks.goals, args.timezone, args.urlFor),
					}
				: NONE,
	}
}

// ── Done on their own: what agents did without asking, for owners and admins ──

/** The held send kinds in plain words, without the article. Anything else reads "action". */
const KIND_NOUN: Record<string, string> = {
	agent_email: 'email',
	email: 'email',
	linkedin_comment: 'LinkedIn comment',
	linkedin_comment_reply: 'LinkedIn reply',
	linkedin_connection_request: 'LinkedIn connection request',
	linkedin_inmail: 'LinkedIn message',
	linkedin_message: 'LinkedIn message',
	linkedin_post: 'LinkedIn post',
	linkedin_post_edit: 'LinkedIn post edit',
	slack_edit: 'Slack edit',
	slack_message: 'Slack message',
}

function withArticle(noun: string): string {
	return `${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun}`
}

/** "29 Dec 14:20" in the person's timezone; UTC when the zone is not known. */
function timeLabel(at: Date, timezone: string): string {
	const options: Intl.DateTimeFormatOptions = {
		day: 'numeric',
		month: 'short',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
	}
	const format = (tz: string) =>
		Object.fromEntries(
			new Intl.DateTimeFormat('en-GB', { ...options, timeZone: tz })
				.formatToParts(at)
				.map((p) => [p.type, p.value]),
		) as Record<string, string>
	let p: Record<string, string>
	try {
		p = format(timezone)
	} catch {
		p = format('UTC')
	}
	return `${p.day} ${p.month} ${p.hour}:${p.minute}`
}

/** One sentence per row, written from the row's state and kind only. */
export function autoActionSentence(row: AutoActionRow): {
	name: string
	rest: string
	/** The space between name and rest; empty when rest starts with 's. */
	gap: string
} {
	const name = row.agentName ?? 'An agent'
	const noun = KIND_NOUN[row.kind] ?? 'action'
	switch (row.state) {
		case 'done':
			return { name, gap: ' ', rest: `sent ${withArticle(noun)} on its own.` }
		case 'checked':
			return { name, gap: ' ', rest: `sent ${withArticle(noun)} after a check.` }
		case 'cancelled':
			return { name, gap: ' ', rest: `had ${withArticle(noun)} cancelled before it went.` }
		case 'back_to_ask':
			return { name, gap: '', rest: `'s ${noun} came back to you for a yes.` }
		case 'dropped':
			return { name, gap: ' ', rest: `now asks first for ${noun} actions.` }
	}
}

function autoActionLinks(
	row: AutoActionRow,
	urlFor: (path: string) => string,
): Array<{ url: string; label: string }> {
	// A mail sends nothing and the web app has no screen for the tap yet, so the one link opens the
	// Why page and promises only that: a row with a tap open says the person can review it there.
	return [{ url: urlFor(row.whyPath), label: row.tap ? 'Why and review' : 'Why' }]
}

function moreAutoActionsText(block: AutoActionsBlock): string {
	return `${block.more} more actions`
}

export function autoActionsText(
	block: AutoActionsBlock | null | undefined,
	args: { timezone: string; urlFor: (path: string) => string; moreUrl: string },
): string[] {
	if (!block || block.rows.length === 0) return []
	return [
		'Done on their own',
		...block.rows.flatMap((row) => {
			const s = autoActionSentence(row)
			return [
				`- ${s.name}${s.gap}${s.rest} (${row.workspaceName}, ${timeLabel(row.at, args.timezone)})`,
				...autoActionLinks(row, args.urlFor).map((l) => `  ${l.label}: ${l.url}`),
			]
		}),
		...(block.more > 0 ? [`${moreAutoActionsText(block)}: ${args.moreUrl}`] : []),
	]
}

export function autoActionsHtml(
	block: AutoActionsBlock | null | undefined,
	args: { timezone: string; urlFor: (path: string) => string; moreUrl: string },
): string[] {
	if (!block || block.rows.length === 0) return []
	const rows = block.rows
		.map((row, i) => {
			const s = autoActionSentence(row)
			const links = autoActionLinks(row, args.urlFor)
				.map((l) => quietLink(l.url, l.label))
				.join(' &nbsp;&middot;&nbsp; ')
			return `<div class="m-text" style="font-family: ${FONT}; font-size: 16px; line-height: 24px; color: ${INK}; padding-top: ${i === 0 ? 0 : 16}px;"><b>${escapeHtml(s.name)}</b>${s.gap}${escapeHtml(s.rest)}</div><div class="m-muted" style="font-family: ${FONT}; font-size: 14px; line-height: 22px; color: ${MUTED};">${escapeHtml(`${row.workspaceName}, ${timeLabel(row.at, args.timezone)}`)}</div><div class="m-muted" style="font-family: ${FONT}; font-size: 14px; line-height: 22px; color: ${MUTED}; padding-top: 4px;">${links}</div>`
		})
		.join('')
	const more =
		block.more > 0
			? `<div class="m-muted" style="font-family: ${FONT}; font-size: 14px; line-height: 22px; color: ${MUTED}; padding-top: 16px;">${quietLink(args.moreUrl, moreAutoActionsText(block))}</div>`
			: ''
	return [
		heading('Done on their own'),
		`<table role="presentation" class="m-box" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #f6f7f9; border: 1px solid ${TRACK}; border-radius: 12px;"><tr><td style="padding: 18px;">${rows}${more}</td></tr></table>`,
	]
}
