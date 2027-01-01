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
import type { UiLanguage } from '@maskin/shared'
import { formatDayMonth, formatDayMonthTime, formatWeekdayDayMonth } from '../lib/i18n/format'
import { toolPhrase } from '../lib/i18n/tool-phrase'
import { t } from '../lib/i18n/translate'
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
	/** The reader's saved language; English when left out. */
	language?: UiLanguage
}

export interface SummaryEmail {
	subject: string
	text: string
	html: string
	headers: Record<string, string>
}

/**
 * The subject. With a security card: "{workspace}: security first, {n} new" or "..., nothing new".
 * With none and something new: "{workspace}: {n} new". With none and nothing new: "{workspace}:
 * {n} questions wait on you" (one: "1 question waits on you"). Nothing waits but something moved:
 * "{workspace}: nothing waits on you". Several workspaces: "Maskin: ..." with the workspace count
 * where the name would be said (ASSUMED wording, the spec only draws the security one). The
 * "nothing waits" subject names the workspace the Last 24 hours block was read from.
 */
export function digestSubject(digest: DigestData, language: UiLanguage = 'en'): string {
	const sections = digest.sections
	const one = sections.length === 1 ? sections[0] : undefined
	const who = one ? one.workspaceName : (digest.movedAnchor?.workspaceName ?? 'Maskin')
	const where = one ? '' : `, ${t(language, 'brief.workspacesCount', { count: sections.length })}`
	if (digest.securityCount > 0) {
		return digest.freshCount > 0
			? t(language, 'brief.subject.securityNew', { who, count: digest.freshCount, where })
			: t(language, 'brief.subject.securityNone', { who, where })
	}
	if (digest.freshCount > 0)
		return t(language, 'brief.subject.fresh', { who, count: digest.freshCount, where })
	if (digest.waitingCount > 0) {
		return t(language, 'brief.subject.waiting', { who, count: digest.waitingCount, where })
	}
	return t(language, 'brief.subject.none', { who })
}

/** "22 Dec 17:03", the row's creation time in the person's time zone. */
export function postedLabel(at: Date, timezone: string, language: UiLanguage = 'en'): string {
	return formatDayMonthTime(language, at, timezone)
}

/** "Thu 24 Dec" for the line on top. */
export function dayLabel(at: Date, timezone: string, language: UiLanguage = 'en'): string {
	return formatWeekdayDayMonth(language, at, timezone)
}

/** "22 Dec", the day a security card started waiting. */
function shortDay(at: Date, timezone: string, language: UiLanguage): string {
	return formatDayMonth(language, at, timezone)
}

/** The mentions line: "Approve 2 calendar changes · 37 other mentions", or "5 mentions". */
export function mentionsText(m: DigestMentions, language: UiLanguage = 'en'): string {
	const bits = m.approvals.map((a) =>
		t(language, 'brief.approve', {
			count: a.count,
			what: toolPhrase(language, a.what, a.count),
		}),
	)
	if (m.other > 0) {
		bits.push(
			t(language, m.approvals.length > 0 ? 'brief.otherMention' : 'brief.mention', {
				count: m.other,
			}),
		)
	}
	return bits.join(' · ')
}

/** The grey line under an ask: "Prospector, posted 22 Dec 17:03" for a chat, "Posted 22 Dec 17:03" for a card. */
function askedLine(q: DigestQuestion, timezone: string, language: UiLanguage): string {
	const when = postedLabel(q.at, timezone, language)
	return q.askedBy
		? t(language, 'brief.postedBy', { agent: q.askedBy, when })
		: t(language, 'brief.posted', { when })
}

function sameText(row: DigestSection['same'][number], language: UiLanguage): string {
	return t(language, 'brief.same', { title: row.title, count: row.days })
}

function moreText(n: number, workspaceName: string, language: UiLanguage): string {
	return t(language, 'brief.more', { count: n, workspace: workspaceName })
}

function securityLine(
	section: DigestSection,
	timezone: string,
	language: UiLanguage,
): { label: string; title: string } {
	return {
		label: section.securitySince
			? t(language, 'brief.securitySince', {
					day: shortDay(section.securitySince, timezone, language),
				})
			: t(language, 'brief.security'),
		title: t(language, 'brief.securityTitle', { count: section.securityCount }),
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
	const language = input.language ?? 'en'
	const subject = digestSubject(digest, language)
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
	const topLabel = multi
		? 'Maskin'
		: t(language, 'brief.topFor', { workspace: anchor?.workspaceName ?? '' })
	const when = `${dayLabel(now, timezone, language)}, ${input.sendTime}`
	const weekly = input.rhythm === 'weekly'

	const buttonsOf = (q: DigestQuestion, block: string) =>
		q.answers.length > 0
			? q.answers.map((a) => ({ url: link(q.path, block, a.id), label: a.label }))
			: [
					{
						url: link(q.path, block),
						label: t(language, q.kind === 'chat' ? 'digest.reply' : 'digest.review'),
					},
				]
	const securityUrl = (s: DigestSection) => link(s.securityPath ?? `/${s.workspaceId}`, 'security')
	const securityButton = (s: DigestSection) =>
		t(language, 'brief.securityButton', { count: s.securityCount })

	// ── Plain text, every block in the same order ──
	const textQuestion = (q: DigestQuestion, s: DigestSection, block: string) => [
		`- ${s.workspaceName}: ${q.title} (${askedLine(q, timezone, language)})`,
		...buttonsOf(q, block).map((b) => `  ${b.label}: ${b.url}`),
	]
	const textSection = (s: DigestSection): string[] => {
		const sec = securityLine(s, timezone, language)
		const cards = multi ? [...s.gettingStarted, ...s.fresh, ...s.waiting] : null
		return [
			...(multi ? ['', s.workspaceName] : []),
			...(s.securityCount > 0
				? ['', sec.label, sec.title, `${securityButton(s)}: ${securityUrl(s)}`]
				: []),
			...(cards
				? cards.flatMap((q) => ['', ...textQuestion(q, s, 'waiting')])
				: [
						...(s.gettingStarted.length > 0
							? [
									'',
									t(language, 'brief.gettingStarted'),
									t(language, 'brief.gettingStartedLine'),
									...s.gettingStarted.flatMap((q) => textQuestion(q, s, 'waiting')),
								]
							: []),
						...(s.fresh.length > 0
							? [
									'',
									t(language, 'brief.newSince'),
									...s.fresh.flatMap((q) => textQuestion(q, s, 'new')),
								]
							: []),
						...(s.waiting.length > 0
							? [
									'',
									t(language, 'brief.waitingOnYou'),
									...s.waiting.flatMap((q) => textQuestion(q, s, 'waiting')),
								]
							: []),
					]),
			...(s.same.length > 0 ? ['', ...s.same.map((row) => sameText(row, language))] : []),
			...(s.more > 0
				? ['', `${moreText(s.more, s.workspaceName, language)}: ${homeUrl(s.workspaceId, 'more')}`]
				: []),
			...(s.mentions ? ['', mentionsText(s.mentions, language)] : []),
		]
	}
	const openUrl = (s: { workspaceId: string }) => homeUrl(s.workspaceId, 'summary')
	const reason = multi
		? t(language, 'brief.workspacesCount', { count: sections.length })
		: (anchor?.workspaceName ?? 'Maskin')
	const because =
		digest.securityCount > 0
			? t(language, 'brief.because.security')
			: digest.waitingCount > 0
				? t(language, 'brief.because.waiting')
				: t(language, 'brief.because.moved')
	const footerNote = t(language, weekly ? 'brief.footerWeekly' : 'brief.footerDaily', {
		time: input.sendTime,
		because,
		reason,
	})
	const settingsUrl = anchor
		? link(`/${anchor.workspaceId}/settings/notifications`, 'footer')
		: appUrl

	const briefing = briefingBlockParts(digest.briefing ?? { lastDay: null, goals: [] }, {
		timezone,
		urlFor: (path) => link(path, 'goals'),
		language,
	})

	// Done on their own: owners and admins only (the loader leaves it null for anyone else). The
	// rows' links open the Why page in the app; nothing is sent from the mail.
	const autoActionArgs = {
		timezone,
		urlFor: (path: string) => link(path, 'auto-actions'),
		moreUrl: autoActionsMoreUrl(digest, homeUrl),
		language,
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
			? ['', t(language, 'brief.hiddenWorkspaces', { count: digest.hiddenSections })]
			: []),
		'',
		...opens.map(
			(s) => `${t(language, 'brief.open', { workspace: s.workspaceName })}: ${openUrl(s)}`,
		),
		...(pick
			? [
					'',
					t(language, 'digest.pickHeading'),
					`- ${pick.name}: ${pickDescription}`,
					`- ${t(language, 'digest.pickWhyLine', { why: pick.why })}`,
					`- ${t(language, 'digest.pickCost')}`,
					`${t(language, 'digest.pickSee')}: ${pick.url}`,
					`${t(language, 'digest.pickDismiss')}: ${pick.dismissUrl}`,
				]
			: []),
		'',
		footerNote,
		...(input.feedbackYesUrl && input.feedbackNoUrl
			? [
					`${t(language, 'brief.wasUseful')} ${t(language, 'brief.yes')}: ${input.feedbackYesUrl} ${t(language, 'brief.no')}: ${input.feedbackNoUrl}`,
				]
			: []),
		`${t(language, 'brief.changeWhen')}: ${settingsUrl}`,
		`${t(language, 'layout.stop')}: ${stopUrl}`,
	].join('\n')

	// ── HTML ──
	const htmlQuestion = (q: DigestQuestion, s: DigestSection, block: string) =>
		questionCard({
			workspace: s.workspaceName,
			title: q.title,
			posted: askedLine(q, timezone, language),
			buttons: buttonsOf(q, block),
		})
	const htmlSection = (s: DigestSection): string[] => {
		const sec = securityLine(s, timezone, language)
		return [
			...(multi ? [blockTitle(s.workspaceName)] : []),
			...(s.securityCount > 0
				? [
						securityCard({
							label: sec.label,
							title: sec.title,
							line: t(language, 'brief.securityDetails', { workspace: s.workspaceName }),
							url: securityUrl(s),
							buttonLabel: securityButton(s),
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
									blockTitle(t(language, 'brief.gettingStarted')),
									greyLine(t(language, 'brief.gettingStartedLine'), 0),
									...s.gettingStarted.map((q) => htmlQuestion(q, s, 'waiting')),
								]
							: []),
						...(s.fresh.length > 0
							? [
									blockTitle(t(language, 'brief.newSince')),
									...s.fresh.map((q) => htmlQuestion(q, s, 'new')),
								]
							: []),
						...(s.waiting.length > 0
							? [
									blockTitle(t(language, 'brief.waitingOnYou')),
									...s.waiting.map((q) => htmlQuestion(q, s, 'waiting')),
								]
							: []),
					]),
			...s.same.map((row, i) => greyLine(sameText(row, language), i === 0 ? 16 : 4)),
			...(s.more > 0
				? [
						moreWaitingLink(
							homeUrl(s.workspaceId, 'more'),
							moreText(s.more, s.workspaceName, language),
						),
					]
				: []),
			...(s.mentions ? [greyLine(mentionsText(s.mentions, language), s.more > 0 ? 0 : 12)] : []),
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
			? [greyLine(t(language, 'brief.hiddenWorkspaces', { count: digest.hiddenSections }), 16)]
			: []),
		...(anchor
			? [
					brandButton(
						openUrl(anchor),
						t(language, 'brief.open', { workspace: anchor.workspaceName }),
						24,
					),
				]
			: []),
		...opens
			.slice(1)
			.map(
				(s) =>
					`<p style="margin: 4px 0 0;">${brandLink(openUrl(s), t(language, 'brief.open', { workspace: s.workspaceName }))}</p>`,
			),
		...(pick
			? [
					sectionHeading(t(language, 'digest.pickHeading')),
					softBox([
						`${pick.name}: ${pickDescription}`,
						t(language, 'digest.pickWhyLine', { why: pick.why }),
						t(language, 'digest.pickCost'),
					]),
					linkRow([
						{ url: pick.url, label: t(language, 'digest.pickSee') },
						{ url: pick.dismissUrl, label: t(language, 'digest.pickDismiss') },
					]),
				]
			: []),
	]
	const firstTitle = sections.flatMap((s) => [...s.gettingStarted, ...s.fresh, ...s.waiting])[0]
		?.title
	const preheader =
		digest.securityCount > 0
			? `${t(language, 'brief.securityTitle', { count: 1 })}${firstTitle ? `, ${firstTitle}` : ''}`
			: (firstTitle ?? t(language, 'brief.preheaderEmpty'))
	const html = renderEmail({
		preheader,
		language,
		blocks,
		footerHtml: [
			`${escapeHtml(footerNote)}<br>`,
			input.feedbackYesUrl && input.feedbackNoUrl
				? feedbackLine(input.feedbackYesUrl, input.feedbackNoUrl, language)
				: '',
			footerLinks([
				{ url: settingsUrl, label: t(language, 'brief.changeWhen') },
				{ url: stopUrl, label: t(language, 'layout.stop') },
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
