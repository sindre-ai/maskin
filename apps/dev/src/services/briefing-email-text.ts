/**
 * briefing-email-text.ts — the digest email, as pure functions.
 *
 * One mail a day (or a week) of what the person has not dealt with, in two parts. "Needs you" is
 * what waits on a decision or a reply, at most three rows, each with its own button. "Updates" is
 * the person's other unread notifications in three groups (Objects, Flows, Chats), one line each,
 * at most five rows a group. Below the list: the next-step line and, in the first three mails, one
 * short lesson. Then one "Open Maskin" button. The rows come from digest-email-data.ts. No AI
 * call, and no message text: a chat row is the chat's name and how many new messages.
 */
import type { UiLanguage } from '@maskin/shared'
import { dayKey, formatClock } from '../lib/i18n/format'
import { enTexts } from '../lib/i18n/texts.en'
import { t } from '../lib/i18n/translate'
import type {
	DigestData,
	DigestGroup,
	DigestUpdateRow,
	DigestWaitingRow,
} from './digest-email-data'
import {
	button,
	clipAtWord as clip,
	countHeading,
	headline,
	linkRow,
	moreLink,
	needBox,
	nextStepLine,
	renderEmail,
	sectionHeading,
	softBox,
	spacer,
	updateRows,
} from './email-layout'

export type EmailStep = 1 | 2 | 3 | 'daily'

/**
 * The lesson per onboarding step: step 1 a card, step 2 a flow, step 3 your results. Plain help for
 * every role; nothing here may promise an unbuilt feature. The daily mail carries none.
 */
export const STEP_LESSON: Record<1 | 2 | 3, string> = {
	1: enTexts['digest.lesson1'],
	2: enTexts['digest.lesson2'],
	3: enTexts['digest.lesson3'],
}

const LESSON_KEYS = { 1: 'digest.lesson1', 2: 'digest.lesson2', 3: 'digest.lesson3' } as const

/** Owners and admins get the setup steps; everyone else gets the plain ones. */
export type EmailRole = 'owner_admin' | 'member'

/** The `email_sent` role property value for a workspace role; anything not owner or admin is a member. */
export function emailRole(workspaceRole: string | null | undefined): EmailRole {
	return workspaceRole === 'owner' || workspaceRole === 'admin' ? 'owner_admin' : 'member'
}

export interface NextStepFacts {
	role: EmailRole
	/** Cards waiting on the person in the anchor workspace. */
	waiting: number
	/** The anchor workspace has at least one flow (a loop object). Only read for owners and admins. */
	hasFlow: boolean
	/** The person is the only human in the anchor workspace. Only read for owners and admins. */
	onlyMember: boolean
}

/**
 * Pure: the one next-step line, or null. Same input, same text, no I/O and no AI call.
 * Owner or admin, in order: a card waits, then open it; else no flow yet, then create your first;
 * else you are the only member, then invite a teammate; else nothing. Member: a card waits, then
 * open it; else nothing. (A rule for "a finished run you have not opened" is left out: the app
 * does not store whether a run was opened.)
 */
export function pickNextStep(facts: NextStepFacts, language: UiLanguage = 'en'): string | null {
	if (facts.waiting > 0) {
		return t(language, facts.waiting === 1 ? 'digest.step.openCard' : 'digest.step.openTopCard')
	}
	if (facts.role !== 'owner_admin') return null
	if (!facts.hasFlow) return t(language, 'digest.step.createFlow')
	if (facts.onlyMember) return t(language, 'digest.step.inviteTeammate')
	return null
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
	step: EmailStep
	/** Workspace-less app address, like https://app.maskin.io, without a trailing slash. */
	appUrl: string
	/** The person's IANA timezone; times in the mail are in it. */
	timezone: string
	now: Date
	/** The person's send time as "07:30", named in the footer. */
	sendTime: string
	/** "weekly" changes the footer to say one email a week; anything else says a day. */
	rhythm: string | null
	/** The "Open Maskin" button, already tagged. */
	buttonUrl: string
	/** Signed stop link; the one-click header points at the same URL. */
	stopUrl: string
	/** From pickNextStep; null leaves the part out. */
	nextStep: string | null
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
 * The subject and the heading. Both parts: "2 need you, 5 other updates". Only updates: "5 updates".
 * Only waiting items: "2 need you". One of a kind reads "1 needs you", "1 update", "1 other update".
 */
export function digestSubject(
	waiting: number,
	updates: number,
	language: UiLanguage = 'en',
): string {
	const need = t(language, 'digest.need', { count: waiting })
	if (waiting > 0 && updates > 0) {
		return t(language, 'digest.subjectBoth', {
			need,
			other: t(language, 'digest.otherUpdate', { count: updates }),
		})
	}
	if (waiting > 0) return need
	return t(language, 'digest.update', { count: updates })
}

/** "09:12" for today, "Tue 09:12" for another day (Danish: "09.12", "tir. 09.12"). */
export function clockLabel(
	at: Date,
	now: Date,
	timezone: string,
	language: UiLanguage = 'en',
): string {
	return formatClock(language, at, timezone, dayKey(at, timezone) !== dayKey(now, timezone))
}

function whenLabel(
	row: DigestWaitingRow,
	now: Date,
	timezone: string,
	language: UiLanguage,
): string {
	return row.dueAt
		? t(language, 'digest.due', { when: formatClock(language, row.dueAt, timezone, true) })
		: t(language, 'digest.asked', { when: clockLabel(row.at, now, timezone, language) })
}

const GROUP_LABEL_KEYS = {
	objects: 'digest.group.objects',
	flows: 'digest.group.flows',
	chats: 'digest.group.chats',
} as const satisfies Record<DigestGroup['kind'], string>

/** The hidden inbox preview: the first waiting item (or update) and how many more are unread. */
export function digestPreheader(digest: DigestData, language: UiLanguage = 'en'): string {
	const first = digest.waiting[0]?.title ?? digest.groups[0]?.rows[0]?.title
	const total = digest.waitingCount + digest.updatesCount
	if (!first) return t(language, 'digest.preheaderEmpty')
	const rest = total - 1
	return rest > 0 ? t(language, 'digest.preheaderMore', { first, count: rest }) : first
}

export function buildSummaryEmail(input: SummaryEmailInput): SummaryEmail {
	const { digest, step, appUrl, timezone, now, buttonUrl, stopUrl, nextStep, pick } = input
	const language = input.language ?? 'en'
	const lesson = step === 'daily' ? null : t(language, LESSON_KEYS[step])
	const subject = digestSubject(digest.waitingCount, digest.updatesCount, language)
	const when = (row: DigestWaitingRow) => whenLabel(row, now, timezone, language)
	const clock = (at: Date) => clockLabel(at, now, timezone, language)
	const groupLabel = (kind: DigestGroup['kind']) => t(language, GROUP_LABEL_KEYS[kind])
	const buttonLabel = t(language, 'digest.openMaskin')
	const pickDescription = pick ? clip(pick.description, 140) : ''
	const homeUrl = (block: string) =>
		`${appUrl}/${digest.anchorWorkspaceId ?? ''}?surface=email&block=${block}`.replace('//?', '/?')
	const rowUrl = (path: string, block: string) => `${appUrl}${path}?surface=email&block=${block}`
	const moreWaiting = digest.waitingCount - digest.waiting.length
	const footerNote = t(
		language,
		input.rhythm === 'weekly' ? 'digest.footerWeekly' : 'digest.footerDaily',
		{
			time: input.sendTime,
		},
	)

	const text = [
		subject,
		...(digest.waitingCount > 0
			? [
					'',
					`${t(language, 'digest.needsYou')} (${digest.waitingCount})`,
					...digest.waiting.flatMap((r) => [
						`- ${r.title}${r.line ? `: ${r.line}` : ''} [${r.typeLabel}, ${when(r)}]`,
						`  ${r.buttonLabel}: ${rowUrl(r.path, 'waiting')}`,
					]),
					...(moreWaiting > 0
						? [
								`${t(language, 'digest.moreWaiting', { count: moreWaiting })}: ${homeUrl('waiting')}`,
							]
						: []),
				]
			: []),
		...(digest.updatesCount > 0
			? [
					'',
					`${t(language, 'digest.updates')} (${digest.updatesCount})`,
					...digest.groups.flatMap((g) => [
						'',
						`${groupLabel(g.kind)} (${g.count})`,
						...g.rows.flatMap((r) => [
							`- ${r.title}: ${t(language, 'digest.rowLine', { line: r.line, time: clock(r.at) })}`,
							`  ${rowUrl(r.path, 'updates')}`,
						]),
						...(g.count > g.rows.length
							? [
									`${t(language, 'digest.moreUpdates', { count: g.count - g.rows.length })}: ${homeUrl('updates')}`,
								]
							: []),
					]),
				]
			: []),
		...(nextStep ? ['', t(language, 'digest.nextStepHeading'), `- ${nextStep}`] : []),
		...(lesson ? ['', lesson] : []),
		'',
		`${buttonLabel}: ${buttonUrl}`,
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
		`${t(language, 'layout.stop')}: ${stopUrl}`,
	].join('\n')

	const needsYou =
		digest.waitingCount > 0
			? [
					countHeading(t(language, 'digest.needsYou'), digest.waitingCount),
					needBox(
						digest.waiting.map((r) => ({
							title: r.title,
							line: r.line,
							typeLabel: r.typeLabel,
							typeKind: r.typeKind,
							when: when(r),
							url: rowUrl(r.path, 'waiting'),
							buttonLabel: r.buttonLabel,
						})),
					),
					...(moreWaiting > 0
						? [
								moreLink(
									homeUrl('waiting'),
									t(language, 'digest.moreWaiting', { count: moreWaiting }),
								),
							]
						: []),
				]
			: []
	const updates =
		digest.updatesCount > 0
			? [
					countHeading(t(language, 'digest.updates'), digest.updatesCount, true),
					...digest.groups.flatMap((g) => [
						countHeading(groupLabel(g.kind), g.count, true),
						updateRows(
							g.rows.map((r: DigestUpdateRow) => ({
								title: r.title,
								line: t(language, 'digest.rowLine', { line: r.line, time: clock(r.at) }),
								url: rowUrl(r.path, 'updates'),
							})),
						),
						...(g.count > g.rows.length
							? [
									moreLink(
										homeUrl('updates'),
										t(language, 'digest.moreUpdates', { count: g.count - g.rows.length }),
									),
								]
							: []),
					]),
				]
			: []
	const blocks = [
		headline(subject),
		...needsYou,
		...updates,
		...(nextStep
			? [sectionHeading(t(language, 'digest.nextStepHeading')), nextStepLine(nextStep)]
			: []),
		...(lesson ? [softBox(lesson)] : []),
		spacer(),
		button(buttonUrl, buttonLabel),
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
	const html = renderEmail({
		preheader: digestPreheader(digest, language),
		blocks,
		footerNote,
		stopUrl,
		language,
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
