/**
 * briefing-email-text.ts — the daily mail, as pure functions.
 *
 * The approved "Usual day" order (Sebastian, 25 Dec, with the 28 Dec changes), one section per
 * workspace that has something to say:
 *
 *   security card (only says a security item needs you, never its title or sentence)
 *   Getting started (a new person's first 3 weeks: up to 2 waiting chats from the Chief of Staff)
 *   New since yesterday (cards created in the last 24 hours, up to 2, hidden when empty)
 *   Waiting on you (up to 2 other top cards, each with its posted time and one button)
 *   Same as yesterday (a card that headed the last mail and has not changed, one grey line)
 *   "{n} more waiting in {workspace}", then one mentions line
 *   Open {workspace}, then the opt-in Marketplace pick, then the footer.
 *
 * A block with no data is not rendered, heading included. No headline, no byline, no count in the
 * subject beyond the "{n} questions wait on you" case, no object-type tags. Nothing is sent from
 * the mail and no model reads anything: every sentence is written here, from the rows that
 * digest-email-data.ts loads (counts, titles and the card's own answers, never message text).
 *
 * Every link carries surface=email and a block name. The app copies the marker onto the
 * card-answer event, so a card answered from the mail counts as "from the mail".
 */
import { autoActionsHtml, autoActionsText, briefingBlockParts } from './briefing-blocks-text'
import type { DigestData, DigestMentions, DigestQuestion, DigestSection } from './digest-email-data'
import {
	blockTitle,
	brandButton,
	brandLink,
	clipAtWord as clip,
	escapeHtml,
	feedbackLine,
	footerLinks,
	greyLine,
	linkRow,
	moreWaitingLink,
	questionCard,
	renderEmail,
	sectionHeading,
	securityCard,
	softBox,
	spacer,
} from './email-layout'

export type EmailStep = 1 | 2 | 3 | 'daily'

/** Owners and admins get the setup steps; everyone else gets the plain ones. */
export type EmailRole = 'owner_admin' | 'member'

/** The `email_sent` role property value for a workspace role; anything not owner or admin is a member. */
export function emailRole(workspaceRole: string | null | undefined): EmailRole {
	return workspaceRole === 'owner' || workspaceRole === 'admin' ? 'owner_admin' : 'member'
}

/** The opt-in Marketplace pick block, placed below the summary. Plain help, no price talk. */
export interface PickBlock {
	name: string
	description: string
	/** The "Why you see this" sentence, without the prefix. */
	why: string
	/** The flow's Marketplace page, already tagged with surface=email. */
	url: string
	/** Signed "Not useful" link. */
	dismissUrl: string
}

export interface SummaryEmailInput {
	digest: DigestData
	/** Workspace-less app address, like https://app.maskin.io, without a trailing slash. */
	appUrl: string
	/** The person's IANA timezone; times in the mail are in it. */
	timezone: string
	now: Date
	/** The person's send time as "07:30", named in the footer. */
	sendTime: string
	/** "weekly" changes the footer to say one email a week; anything else says a day. */
	rhythm: string | null
	/** Signed stop link; the one-click header points at the same URL. */
	stopUrl: string
	/** Signed "Yes" and "No" links of "Was this useful?". Left out when nothing can sign them. */
	feedbackYesUrl?: string | null
	feedbackNoUrl?: string | null
	/** Only for someone who switched picks on, never in steps 1 to 3. Absent leaves the block out. */
	pick?: PickBlock | null
}

export interface SummaryEmail {
	subject: string
	text: string
	html: string
	headers: Record<string, string>
}

const GETTING_STARTED_LINE = 'Chats from your Chief of Staff. Your answers set up your first jobs.'
const SECURITY_TITLE = 'A security item needs you'
const SECURITY_BUTTON = 'Open the security item'

/**
 * The subject. With a security card: "{workspace}: security first, {n} new" or "..., nothing new".
 * With none and something new: "{workspace}: {n} new". With none and nothing new: "{workspace}:
 * {n} questions wait on you" (one: "1 question waits on you"). Nothing waits but something moved:
 * "{workspace}: nothing waits on you". Several workspaces: "Maskin: ..." with the workspace count
 * where the name would be said (ASSUMED wording, the spec only draws the security one). The
 * "nothing waits" subject names the workspace the Last 24 hours block was read from.
 */
export function digestSubject(digest: DigestData): string {
	const sections = digest.sections
	const one = sections.length === 1 ? sections[0] : undefined
	const who = one ? one.workspaceName : (digest.movedAnchor?.workspaceName ?? 'Maskin')
	const where = one ? '' : `, ${sections.length} workspaces`
	if (digest.securityCount > 0) {
		return digest.freshCount > 0
			? `${who}: security first, ${digest.freshCount} new${where}`
			: `${who}: security first, nothing new${where}`
	}
	if (digest.freshCount > 0) return `${who}: ${digest.freshCount} new${where}`
	if (digest.waitingCount > 0) {
		return digest.waitingCount === 1
			? `${who}: 1 question waits on you${where}`
			: `${who}: ${digest.waitingCount} questions wait on you${where}`
	}
	return `${who}: nothing waits on you`
}

function parts(
	at: Date,
	timezone: string,
	options: Intl.DateTimeFormatOptions,
): Record<string, string> {
	const format = (tz: string) =>
		Object.fromEntries(
			new Intl.DateTimeFormat('en-GB', { ...options, timeZone: tz, hourCycle: 'h23' })
				.formatToParts(at)
				.map((p) => [p.type, p.value]),
		) as Record<string, string>
	try {
		return format(timezone)
	} catch {
		return format('UTC')
	}
}

/** "22 Dec 17:03", the row's creation time in the person's time zone. */
export function postedLabel(at: Date, timezone: string): string {
	const p = parts(at, timezone, {
		day: 'numeric',
		month: 'short',
		hour: '2-digit',
		minute: '2-digit',
	})
	return `${p.day} ${p.month} ${p.hour}:${p.minute}`
}

/** "Thu 24 Dec" for the line on top. */
export function dayLabel(at: Date, timezone: string): string {
	const p = parts(at, timezone, { weekday: 'short', day: 'numeric', month: 'short' })
	return `${p.weekday} ${p.day} ${p.month}`
}

/** "22 Dec", the day a security card started waiting. */
function shortDay(at: Date, timezone: string): string {
	const p = parts(at, timezone, { day: 'numeric', month: 'short' })
	return `${p.day} ${p.month}`
}

/** The mentions line: "Approve 2 calendar changes · 37 other mentions", or "5 mentions". */
export function mentionsText(m: DigestMentions): string {
	// plainToolName words are plural ("calendar changes"); a count of one takes the singular.
	const bits = m.approvals.map(
		(a) => `Approve ${a.count} ${a.count === 1 ? a.what.replace(/s$/, '') : a.what}`,
	)
	if (m.other > 0) {
		const noun = m.other === 1 ? 'mention' : 'mentions'
		bits.push(m.approvals.length > 0 ? `${m.other} other ${noun}` : `${m.other} ${noun}`)
	}
	return bits.join(' · ')
}

/** The grey line under an ask: "Prospector, posted 22 Dec 17:03" for a chat, "Posted 22 Dec 17:03" for a card. */
function askedLine(q: DigestQuestion, timezone: string): string {
	const when = postedLabel(q.at, timezone)
	return q.askedBy ? `${q.askedBy}, posted ${when}` : `Posted ${when}`
}

function sameText(row: DigestSection['same'][number]): string {
	return `Same as yesterday: ${row.title} (${row.days} ${row.days === 1 ? 'day' : 'days'})`
}

function moreText(n: number, workspaceName: string): string {
	return `${n} more waiting in ${workspaceName}`
}

function securityLine(section: DigestSection, timezone: string): { label: string; title: string } {
	const since = section.securitySince
		? ` · waiting since ${shortDay(section.securitySince, timezone)}`
		: ''
	return {
		label: `Security${since}`,
		title:
			section.securityCount === 1
				? SECURITY_TITLE
				: `${section.securityCount} security items need you`,
	}
}

function autoActionsMoreUrl(
	digest: DigestData,
	homeUrl: (workspaceId: string, block: string) => string,
): string {
	return homeUrl(digest.autoActions?.anchorWorkspaceId ?? '', 'auto-actions')
}

export function buildSummaryEmail(input: SummaryEmailInput): SummaryEmail {
	const { digest, appUrl, timezone, now, stopUrl, pick } = input
	const subject = digestSubject(digest)
	const sections = digest.sections
	const multi = sections.length > 1
	const pickDescription = pick ? clip(pick.description, 140) : ''
	const link = (path: string, block: string, answer?: string) =>
		`${appUrl}${path}?surface=email&block=${block}${answer ? `&answer=${encodeURIComponent(answer)}` : ''}`
	const homeUrl = (workspaceId: string, block: string) => link(`/${workspaceId}`, block)
	// With no section the mail still names a workspace when work moved (digest.movedAnchor).
	const anchor: { workspaceId: string; workspaceName: string } | undefined =
		sections[0] ?? digest.movedAnchor ?? undefined
	const opens = sections.length > 0 ? sections : anchor ? [anchor] : []
	const topLabel = multi ? 'Maskin' : `Maskin for ${anchor?.workspaceName ?? ''}`
	const when = `${dayLabel(now, timezone)}, ${input.sendTime}`
	const weekly = input.rhythm === 'weekly'

	const buttonsOf = (q: DigestQuestion, block: string) =>
		q.answers.length > 0
			? q.answers.map((a) => ({ url: link(q.path, block, a.id), label: a.label }))
			: [{ url: link(q.path, block), label: q.kind === 'chat' ? 'Reply' : 'Review' }]
	const securityUrl = (s: DigestSection) => link(s.securityPath ?? `/${s.workspaceId}`, 'security')

	// ── Plain text, every block in the same order ──
	const textQuestion = (q: DigestQuestion, s: DigestSection, block: string) => [
		`- ${s.workspaceName}: ${q.title} (${askedLine(q, timezone)})`,
		...buttonsOf(q, block).map((b) => `  ${b.label}: ${b.url}`),
	]
	const textSection = (s: DigestSection): string[] => {
		const sec = securityLine(s, timezone)
		const cards = multi ? [...s.gettingStarted, ...s.fresh, ...s.waiting] : null
		return [
			...(multi ? ['', s.workspaceName] : []),
			...(s.securityCount > 0
				? ['', sec.label, sec.title, `${SECURITY_BUTTON}: ${securityUrl(s)}`]
				: []),
			...(cards
				? cards.flatMap((q) => ['', ...textQuestion(q, s, 'waiting')])
				: [
						...(s.gettingStarted.length > 0
							? [
									'',
									'Getting started',
									GETTING_STARTED_LINE,
									...s.gettingStarted.flatMap((q) => textQuestion(q, s, 'waiting')),
								]
							: []),
						...(s.fresh.length > 0
							? ['', 'New since yesterday', ...s.fresh.flatMap((q) => textQuestion(q, s, 'new'))]
							: []),
						...(s.waiting.length > 0
							? ['', 'Waiting on you', ...s.waiting.flatMap((q) => textQuestion(q, s, 'waiting'))]
							: []),
					]),
			...(s.same.length > 0 ? ['', ...s.same.map(sameText)] : []),
			...(s.more > 0
				? ['', `${moreText(s.more, s.workspaceName)}: ${homeUrl(s.workspaceId, 'more')}`]
				: []),
			...(s.mentions ? ['', mentionsText(s.mentions)] : []),
		]
	}
	const openUrl = (s: { workspaceId: string }) => homeUrl(s.workspaceId, 'summary')
	const reason = multi ? `${sections.length} workspaces` : (anchor?.workspaceName ?? 'Maskin')
	const because =
		digest.securityCount > 0
			? 'a security item needs you'
			: digest.waitingCount > 0
				? 'questions wait on you'
				: 'something moved'
	const footerNote = `${weekly ? 'You get this once a week, at' : 'You get this at'} ${input.sendTime} because ${because} in ${reason}.`
	const settingsUrl = anchor
		? link(`/${anchor.workspaceId}/settings/notifications`, 'footer')
		: appUrl

	const briefing = briefingBlockParts(digest.briefing ?? { lastDay: null, goals: [] }, {
		timezone,
		urlFor: (path) => link(path, 'goals'),
	})

	// Done on their own: owners and admins only (the loader leaves it null for anyone else). The
	// rows' links open the Why page in the app; nothing is sent from the mail.
	const autoActionArgs = {
		timezone,
		urlFor: (path: string) => link(path, 'auto-actions'),
		moreUrl: autoActionsMoreUrl(digest, homeUrl),
	}
	const autoActionsTextLines = autoActionsText(digest.autoActions, autoActionArgs)
	const autoActionsBlocks = autoActionsHtml(digest.autoActions, autoActionArgs)

	const text = [
		subject,
		'',
		`${topLabel} · ${when}`,
		...sections.flatMap(textSection),
		...(briefing.lastDay.text.length > 0 ? ['', ...briefing.lastDay.text] : []),
		...(autoActionsTextLines.length > 0 ? ['', ...autoActionsTextLines] : []),
		...(briefing.goals.text.length > 0 ? ['', ...briefing.goals.text] : []),
		...(digest.hiddenSections > 0
			? [
					'',
					`${digest.hiddenSections} more ${digest.hiddenSections === 1 ? 'workspace has' : 'workspaces have'} something for you.`,
				]
			: []),
		'',
		...opens.map((s) => `Open ${s.workspaceName}: ${openUrl(s)}`),
		...(pick
			? [
					'',
					'Marketplace pick',
					`- ${pick.name}: ${pickDescription}`,
					`- Why you see this: ${pick.why}`,
					'- Setup and cost are on its Marketplace page.',
					`See the flow: ${pick.url}`,
					`Not useful: ${pick.dismissUrl}`,
				]
			: []),
		'',
		footerNote,
		...(input.feedbackYesUrl && input.feedbackNoUrl
			? [`Was this useful? Yes: ${input.feedbackYesUrl} No: ${input.feedbackNoUrl}`]
			: []),
		`Change when: ${settingsUrl}`,
		`Stop these emails: ${stopUrl}`,
	].join('\n')

	// ── HTML ──
	const htmlQuestion = (q: DigestQuestion, s: DigestSection, block: string) =>
		questionCard({
			workspace: s.workspaceName,
			title: q.title,
			posted: askedLine(q, timezone),
			buttons: buttonsOf(q, block),
		})
	const htmlSection = (s: DigestSection): string[] => {
		const sec = securityLine(s, timezone)
		return [
			...(multi ? [blockTitle(s.workspaceName)] : []),
			...(s.securityCount > 0
				? [
						securityCard({
							label: sec.label,
							title: sec.title,
							line: `Details are in ${s.workspaceName}, not in this email.`,
							url: securityUrl(s),
							buttonLabel: s.securityCount === 1 ? SECURITY_BUTTON : 'Open the security items',
						}),
					]
				: []),
			...(multi
				? [
						...s.gettingStarted.map((q) => htmlQuestion(q, s, 'waiting')),
						...s.fresh.map((q) => htmlQuestion(q, s, 'new')),
						...s.waiting.map((q) => htmlQuestion(q, s, 'waiting')),
					]
				: [
						...(s.gettingStarted.length > 0
							? [
									blockTitle('Getting started'),
									greyLine(GETTING_STARTED_LINE, 0),
									...s.gettingStarted.map((q) => htmlQuestion(q, s, 'waiting')),
								]
							: []),
						...(s.fresh.length > 0
							? [
									blockTitle('New since yesterday'),
									...s.fresh.map((q) => htmlQuestion(q, s, 'new')),
								]
							: []),
						...(s.waiting.length > 0
							? [
									blockTitle('Waiting on you'),
									...s.waiting.map((q) => htmlQuestion(q, s, 'waiting')),
								]
							: []),
					]),
			...s.same.map((row, i) => greyLine(sameText(row), i === 0 ? 16 : 4)),
			...(s.more > 0
				? [moreWaitingLink(homeUrl(s.workspaceId, 'more'), moreText(s.more, s.workspaceName))]
				: []),
			...(s.mentions ? [greyLine(mentionsText(s.mentions), s.more > 0 ? 0 : 12)] : []),
		]
	}
	const blocks = [
		greyLine(`${topLabel} · ${when}`),
		spacer(16),
		...sections.flatMap(htmlSection),
		...briefing.lastDay.html,
		...autoActionsBlocks,
		...briefing.goals.html,
		...(digest.hiddenSections > 0
			? [
					greyLine(
						`${digest.hiddenSections} more ${digest.hiddenSections === 1 ? 'workspace has' : 'workspaces have'} something for you.`,
						16,
					),
				]
			: []),
		...(anchor ? [brandButton(openUrl(anchor), `Open ${anchor.workspaceName}`, 24)] : []),
		...opens
			.slice(1)
			.map(
				(s) =>
					`<p style="margin: 4px 0 0;">${brandLink(openUrl(s), `Open ${s.workspaceName}`)}</p>`,
			),
		...(pick
			? [
					sectionHeading('Marketplace pick'),
					softBox([
						`${pick.name}: ${pickDescription}`,
						`Why you see this: ${pick.why}`,
						'Setup and cost are on its Marketplace page.',
					]),
					linkRow([
						{ url: pick.url, label: 'See the flow' },
						{ url: pick.dismissUrl, label: 'Not useful' },
					]),
				]
			: []),
	]
	const firstTitle = sections.flatMap((s) => [...s.gettingStarted, ...s.fresh, ...s.waiting])[0]
		?.title
	const preheader =
		digest.securityCount > 0
			? `${SECURITY_TITLE}${firstTitle ? `, ${firstTitle}` : ''}`
			: (firstTitle ?? 'See what moved in Maskin.')
	const html = renderEmail({
		preheader,
		blocks,
		footerHtml: [
			`${escapeHtml(footerNote)}<br>`,
			input.feedbackYesUrl && input.feedbackNoUrl
				? feedbackLine(input.feedbackYesUrl, input.feedbackNoUrl)
				: '',
			footerLinks([
				{ url: settingsUrl, label: 'Change when' },
				{ url: stopUrl, label: 'Stop these emails' },
			]),
		].join(''),
	})

	return {
		subject,
		text,
		html,
		headers: {
			'List-Unsubscribe': `<${stopUrl}>`,
			'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
		},
	}
}
