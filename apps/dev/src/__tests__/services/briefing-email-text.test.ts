import { describe, expect, it } from 'vitest'
import type { AutoActionRow, AutoActionsBlock } from '../../services/briefing-auto-actions-data'
import {
	buildSummaryEmail,
	dayLabel,
	digestSubject,
	emailRole,
	mentionsText,
	postedLabel,
} from '../../services/briefing-email-text'
import type { DigestData, DigestQuestion, DigestSection } from '../../services/digest-email-data'

const NOW = new Date('2026-12-24T07:30:00Z')
const WS = '11111111-1111-4111-8111-111111111111'
const WS2 = '22222222-2222-4222-8222-222222222222'

function question(over: Partial<DigestQuestion> = {}): DigestQuestion {
	return {
		key: 'n:1',
		sig: 'abc',
		workspaceId: WS,
		kind: 'card',
		title: 'Send Jacob your yes to 2 Feb?',
		at: new Date('2026-12-22T16:03:00Z'),
		path: `/${WS}/objects/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
		answers: [],
		security: false,
		...over,
	}
}

function section(over: Partial<DigestSection> = {}): DigestSection {
	return {
		workspaceId: WS,
		workspaceName: 'Vaerksted',
		total: 1,
		securityCount: 0,
		securitySince: null,
		securityPath: null,
		gettingStarted: [],
		fresh: [],
		freshCount: 0,
		waiting: [question()],
		same: [],
		more: 0,
		mentions: null,
		...over,
	}
}

function digest(sections: DigestSection[], over: Partial<DigestData> = {}): DigestData {
	return {
		sections,
		hiddenSections: 0,
		waitingCount: sections.reduce((n, s) => n + s.total, 0),
		securityCount: sections.reduce((n, s) => n + s.securityCount, 0),
		freshCount: sections.reduce((n, s) => n + s.freshCount, 0),
		mentionsCount: 0,
		headed: {},
		anchorWorkspaceId: sections[0]?.workspaceId ?? null,
		...over,
	}
}

const base = {
	appUrl: 'https://app.maskin.test',
	timezone: 'Europe/Copenhagen',
	now: NOW,
	sendTime: '08:30',
	rhythm: null,
	stopUrl: 'https://app.maskin.test/api/email/stop?token=abc',
	feedbackYesUrl: 'https://app.maskin.test/api/email/digest-feedback?token=yes',
	feedbackNoUrl: 'https://app.maskin.test/api/email/digest-feedback?token=no',
}

const mail = (d: DigestData, extra: Partial<Parameters<typeof buildSummaryEmail>[0]> = {}) =>
	buildSummaryEmail({ ...base, digest: d, ...extra })

describe('digestSubject', () => {
	it('with a security card: how many are new, or nothing new', () => {
		const sec = section({ securityCount: 1, freshCount: 2 })
		expect(digestSubject(digest([sec]))).toBe('Vaerksted: security first, 2 new')
		expect(digestSubject(digest([section({ securityCount: 1 })]))).toBe(
			'Vaerksted: security first, nothing new',
		)
	})

	it('with no security card and something new: the number new', () => {
		expect(digestSubject(digest([section({ freshCount: 3, total: 5 })]))).toBe('Vaerksted: 3 new')
	})

	it('with no security card and nothing new: how many questions wait, one or many', () => {
		expect(digestSubject(digest([section({ total: 4 })]))).toBe(
			'Vaerksted: 4 questions wait on you',
		)
		expect(digestSubject(digest([section({ total: 1 })]))).toBe(
			'Vaerksted: 1 question waits on you',
		)
	})

	it('when nothing waits but something moved', () => {
		const moved = section({
			total: 0,
			waiting: [],
			mentions: { approvals: [], other: 2 },
		})
		expect(digestSubject(digest([moved]))).toBe('Vaerksted: nothing waits on you')
	})

	it('several workspaces name the count where the name would go', () => {
		const two = digest([
			section({ securityCount: 1, workspaceName: 'A' }),
			section({ workspaceName: 'B', workspaceId: WS2 }),
		])
		expect(digestSubject(two)).toBe('Maskin: security first, nothing new, 2 workspaces')
	})
})

describe('buildSummaryEmail', () => {
	it('opens with the date line, shows Waiting on you, and ends with Open and the footer', () => {
		const m = mail(digest([section({ total: 3, more: 2 })]))
		expect(m.subject).toBe('Vaerksted: 3 questions wait on you')
		expect(m.html).toContain('Maskin for Vaerksted')
		expect(m.html).toContain('Waiting on you')
		expect(m.html).toContain('>Open Vaerksted</a>')
		expect(m.html).toContain('Posted 22 Dec 17:03')
		expect(m.text).toContain('Maskin for Vaerksted · Thu 24 Dec, 08:30')
		expect(m.text).toContain('Open Vaerksted: https://app.maskin.test/')
		expect(m.text).toContain('You get this at 08:30 because questions wait on you in Vaerksted.')
		expect(m.html).toContain('Was this useful?')
		expect(m.html).toContain('Change when')
		expect(m.html).toContain('Stop these emails')
	})

	it('has no headline, no byline, no count in the footer and no object-type tag', () => {
		const m = mail(digest([section({ total: 3, more: 2 })]))
		expect(m.html).not.toContain('Briefing from')
		expect(m.html).not.toMatch(/<h1/)
		expect(m.text).not.toMatch(/because \d/)
		for (const tag of ['>Bet<', '>Task<', '>Insight<', '>Flow<', '>Card<', '>Chat<']) {
			expect(m.html).not.toContain(tag)
		}
	})

	it('the security card says only that something needs the person, never the card itself', () => {
		const sec = section({
			securityCount: 1,
			securitySince: new Date('2026-12-15T10:00:00Z'),
			securityPath: `/${WS}/objects/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
			waiting: [],
			total: 1,
		})
		const m = mail(digest([sec]))
		expect(m.html).toContain('A security item needs you')
		expect(m.html).toContain('Security · waiting since 15 Dec')
		expect(m.html).toContain('>Open the security item</a>')
		expect(m.html).toContain('Details are in Vaerksted, not in this email.')
		expect(m.html).not.toContain('Review and rotate')
		expect(m.text).toContain('A security item needs you')
		expect(m.html).toContain('block=security')
	})

	it('puts the security card first, then New since yesterday, then Waiting on you', () => {
		const s = section({
			securityCount: 1,
			securitySince: new Date('2026-12-15T10:00:00Z'),
			fresh: [question({ key: 'n:2', title: 'A new one' })],
			freshCount: 1,
			waiting: [question({ title: 'An old one' })],
			total: 3,
		})
		const html = mail(digest([s])).html
		const order = [
			'A security item needs you',
			'New since yesterday',
			'A new one',
			'Waiting on you',
			'An old one',
			'>Open Vaerksted</a>',
		].map((needle) => html.lastIndexOf(needle))
		expect(order.every((i) => i >= 0)).toBe(true)
		expect([...order].sort((a, b) => a - b)).toEqual(order)
	})

	it('shows Last 24 hours and Goals after the waiting cards, before the Open button, and only when they have data', () => {
		const briefing = {
			lastDay: {
				anchorWorkspaceId: WS,
				tiles: { tasksDone: 33, inReview: 12, findingsFiled: 154, contactsAdded: 10 },
				touched: { done: 33, inProgress: 19, inReview: 12, blocked: 2 },
				agents: [{ name: 'Prospector', finished: 4 }],
			},
			goals: [
				{
					title: 'Municipalities reached',
					actual: 44,
					target: 67,
					percent: 66,
					state: 'stalled' as const,
					changedAt: new Date('2026-12-22T10:00:00Z'),
					deadline: new Date('2027-03-31T00:00:00Z'),
					daysLeft: 97,
					path: `/${WS}/objects/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
				},
			],
		}
		const m = mail(digest([section()], { briefing }))
		for (const body of [m.html, m.text]) {
			const order = ['Waiting on you', 'Last 24 hours', 'Goals', 'Municipalities reached'].map(
				(n) => body.indexOf(n),
			)
			expect(order.every((i) => i >= 0)).toBe(true)
			expect([...order].sort((a, b) => a - b)).toEqual(order)
		}
		expect(m.html.indexOf('Goals')).toBeLessThan(m.html.lastIndexOf('>Open Vaerksted</a>'))
		expect(m.html).toContain('surface=email&amp;block=goals')
		for (const old of ['Needs you', 'Updates', 'Next step']) expect(m.html).not.toContain(old)

		const empty = mail(digest([section()], { briefing: { lastDay: null, goals: [] } }))
		expect(empty.html).not.toContain('Last 24 hours')
		expect(empty.html).not.toContain('Goals')
	})

	it('a work-moved day with no section still names the workspace and has the Open button', () => {
		const d = digest([], {
			movedAnchor: { workspaceId: WS, workspaceName: 'Vaerksted' },
			anchorWorkspaceId: WS,
			briefing: {
				lastDay: {
					anchorWorkspaceId: WS,
					tiles: { tasksDone: 1, inReview: 0, findingsFiled: 1, contactsAdded: 0 },
					touched: { done: 1, inProgress: 0, inReview: 0, blocked: 0 },
					agents: [{ name: 'Prospector', finished: 1 }],
				},
				goals: [],
			},
		})
		const m = mail(d)
		expect(m.subject).toBe('Vaerksted: nothing waits on you')
		for (const body of [m.html, m.text]) {
			expect(body).toContain('Maskin for Vaerksted')
			expect(body).toContain('Open Vaerksted')
			expect(body).toContain('because something moved in Vaerksted.')
			expect(body).not.toContain('Waiting on you')
		}
		expect(m.html).toContain(`${base.appUrl}/${WS}?surface=email&amp;block=summary`)
		expect(m.text).toContain('1 task done · 1 finding filed')
	})

	it('renders no block, and no heading, that has no data', () => {
		const m = mail(digest([section()]))
		expect(m.html).not.toContain('New since yesterday')
		expect(m.html).not.toContain('Same as yesterday')
		expect(m.html).not.toContain('Nothing new')
		expect(m.html).not.toContain('Security')
		expect(m.html).not.toContain('Last 24 hours')
		expect(m.html).not.toContain('Goals')
		expect(m.html).not.toContain('more waiting')
		expect(m.text).not.toContain('New since yesterday')
	})

	it('a week-one mail is Waiting on you and Open, nothing else', () => {
		const m = mail(digest([section()]))
		expect(m.html.match(/class="m-text" style="margin: 26px 0 10px/g)).toHaveLength(1)
		expect(m.html).toContain('Waiting on you')
		expect(m.html).toContain('>Open Vaerksted</a>')
	})

	it('a card with 1 to 3 short answers gets them as buttons that carry the answer; else Review', () => {
		const withAnswers = question({
			answers: [
				{ id: 'send_all_9', label: 'Send all 9' },
				{ id: 'read_them_first', label: 'Read them first' },
			],
		})
		const m = mail(digest([section({ waiting: [withAnswers, question({ key: 'n:9' })] })]))
		expect(m.html).toContain('>Send all 9</a>')
		expect(m.html).toContain('>Read them first</a>')
		expect(m.html).toContain('answer=send_all_9')
		expect(m.html).toContain('surface=email&amp;block=waiting&amp;answer=read_them_first')
		expect(m.html).toContain('>Review</a>')
		expect(m.text).toContain('Send all 9: https://app.maskin.test/')
	})

	it('a chat question shows its ask, who asked and when, with a Reply button', () => {
		const chat = question({
			kind: 'chat',
			title: 'Which tool should we connect first?',
			askedBy: 'Prospector',
			path: `/${WS}/chats/cccccccc-cccc-4ccc-8ccc-cccccccccccc`,
		})
		const m = mail(digest([section({ waiting: [chat] })]))
		expect(m.html).toContain('Which tool should we connect first?')
		expect(m.html).toContain('Prospector, posted 22 Dec 17:03')
		expect(m.html).toContain('>Reply</a>')
		expect(m.html).toContain(
			'/chats/cccccccc-cccc-4ccc-8ccc-cccccccccccc?surface=email&amp;block=waiting',
		)
		expect(m.text).toContain(
			'Which tool should we connect first? (Prospector, posted 22 Dec 17:03)',
		)
		expect(m.html).not.toContain('has a question')
		expect(m.html).not.toContain('asked you a question')
	})

	it('a generic chat row says the agent waits for a reply, with no asker line', () => {
		const chat = question({
			kind: 'chat',
			title: 'Strategist is waiting for your reply',
			path: `/${WS}/chats/cccccccc-cccc-4ccc-8ccc-cccccccccccc`,
		})
		const m = mail(digest([section({ waiting: [chat] })]))
		expect(m.html).toContain('Strategist is waiting for your reply')
		expect(m.html).toContain('Posted 22 Dec 17:03')
		expect(m.html).toContain('>Reply</a>')
	})

	it('Getting started sits above Waiting on you, below the security card, with a Reply button', () => {
		const started = question({
			key: 'chat:1',
			kind: 'chat',
			title: 'Which tool should we connect first?',
			askedBy: 'Chief of Staff',
			fromChief: true,
			path: `/${WS}/chats/cccccccc-cccc-4ccc-8ccc-cccccccccccc`,
		})
		const m = mail(
			digest([
				section({ securityCount: 1, total: 3, gettingStarted: [started], waiting: [question()] }),
			]),
		)
		const sec = m.html.indexOf('A security item needs you')
		const gs = m.html.indexOf('Getting started')
		const wait = m.html.indexOf('Waiting on you')
		expect(sec).toBeGreaterThan(-1)
		expect(gs).toBeGreaterThan(sec)
		expect(wait).toBeGreaterThan(gs)
		expect(m.html).toContain('Chats from your Chief of Staff.')
		expect(m.html).toContain('Chief of Staff, posted 22 Dec 17:03')
		expect(m.text.indexOf('Getting started')).toBeLessThan(m.text.indexOf('Waiting on you'))
		expect(m.text).toContain('Chats from your Chief of Staff.')
	})

	it('Getting started is not rendered when it has no chats', () => {
		const m = mail(digest([section()]))
		expect(m.html).not.toContain('Getting started')
		expect(m.text).not.toContain('Getting started')
	})

	it('shows the workspace in grey above each title', () => {
		const m = mail(digest([section()]))
		expect(m.html).toMatch(/>Vaerksted<\/div><div[^>]*>Send Jacob/)
	})

	it('a card that did not change is one grey line with its age in days', () => {
		const s = section({
			same: [{ title: 'Unblock the finance bet this week?', days: 4, path: '/x' }],
			total: 5,
			more: 3,
		})
		const m = mail(digest([s]))
		expect(m.html).toContain('Same as yesterday: Unblock the finance bet this week? (4 days)')
		expect(m.text).toContain('Same as yesterday: Unblock the finance bet this week? (4 days)')
		const one = mail(digest([section({ same: [{ title: 'T', days: 1, path: '/x' }] })]))
		expect(one.html).toContain('(1 day)')
	})

	it('the more link names the count, the workspace and the marker', () => {
		const m = mail(digest([section({ total: 178, more: 174 })]))
		expect(m.html).toContain('174 more waiting in Vaerksted')
		expect(m.html).toContain(`/${WS}?surface=email&amp;block=more`)
		expect(m.text).toContain('174 more waiting in Vaerksted: https://app.maskin.test/')
	})

	it('one mentions line, with approvals in plain words', () => {
		const s = section({
			mentions: { approvals: [{ count: 2, what: 'calendar changes' }], other: 37 },
		})
		const m = mail(digest([s]))
		expect(m.html).toContain('Approve 2 calendar changes · 37 other mentions')
		expect(m.html).not.toContain('google-calendar__update_event')
		expect(mentionsText({ approvals: [], other: 1 })).toBe('1 mention')
		expect(mentionsText({ approvals: [{ count: 1, what: 'calendar changes' }], other: 0 })).toBe(
			'Approve 1 calendar change',
		)
		expect(mentionsText({ approvals: [], other: 5 })).toBe('5 mentions')
	})

	it('several workspaces: a section each, its own link, a button and a text link', () => {
		const a = section({ total: 4, more: 2, workspaceName: 'Vaerksted' })
		const b = section({
			workspaceId: WS2,
			workspaceName: 'Second workspace',
			total: 3,
			more: 1,
			waiting: [question({ workspaceId: WS2, title: 'Approve the draft welcome email?' })],
		})
		const m = mail(digest([a, b]))
		expect(m.html).toContain('>Maskin · Thu 24 Dec, 08:30<')
		expect(m.html).not.toContain('Maskin for')
		expect(m.html).toContain('2 more waiting in Vaerksted')
		expect(m.html).toContain('1 more waiting in Second workspace')
		expect(m.html).toContain('>Open Vaerksted</a>')
		expect(m.html).toContain('>Open Second workspace</a>')
		expect(m.text).toContain('Open Second workspace: https://app.maskin.test/')
		expect(m.subject).toBe('Maskin: 7 questions wait on you, 2 workspaces')
	})

	it('says when more workspaces had something and did not fit', () => {
		const m = mail(digest([section()], { hiddenSections: 2 }))
		expect(m.html).toContain('2 more workspaces have something for you.')
	})

	it('every link carries surface=email and a block name', () => {
		const s = section({
			securityCount: 1,
			fresh: [question({ key: 'n:2' })],
			freshCount: 1,
			total: 9,
			more: 5,
		})
		const m = mail(digest([s]))
		const hrefs = [...m.html.matchAll(/href="(https:\/\/app\.maskin\.test[^"]*)"/g)]
			.map((x) => x[1] as string)
			.filter((h) => !h.includes('/api/email/'))
		expect(hrefs.length).toBeGreaterThanOrEqual(5)
		for (const href of hrefs) {
			expect(href).toMatch(/surface=email&amp;block=(security|new|waiting|more|summary|footer)/)
		}
	})

	it('uses the app blue, the lighter blue for dark-mode text links, and not the old design blue', () => {
		const m = mail(digest([section({ more: 3, total: 4 })]))
		expect(m.html).toContain('#2545c8')
		expect(m.html).toContain('.m-lk { color: #6a8cff !important; }')
		expect(m.html).not.toContain('#4f46e5')
	})

	it('body text is 16 px, secondary text 14 px, nothing is under 12 px, buttons are 44 px tall', () => {
		const s = section({
			securityCount: 1,
			more: 3,
			total: 5,
			mentions: { approvals: [], other: 2 },
			waiting: [question({ answers: [{ id: 'yes', label: 'Yes' }] })],
		})
		// Not the hidden inbox preview, which is 1 px on purpose.
		const html = mail(digest([s])).html.replace(
			/<div style="display: none;[^>]*>[\s\S]*?<\/div>/,
			'',
		)
		const sizes = [...html.matchAll(/font-size: (\d+)px/g)].map((x) => Number(x[1]))
		expect(Math.min(...sizes)).toBeGreaterThanOrEqual(12)
		expect(sizes).toContain(16)
		expect(sizes).toContain(14)
		const buttons = html.match(/min-height: 44px/g) ?? []
		// Security button, the answer, the more link, Open, Yes, No and the two footer links.
		expect(buttons.length).toBeGreaterThanOrEqual(8)
	})

	it('uses plain words: questions, never cards; findings, never insights; no bets', () => {
		const m = mail(
			digest([section({ securityCount: 1, freshCount: 1, fresh: [question({ key: 'n:2' })] })]),
		)
		const words = `${m.subject} ${m.text}`.toLowerCase()
		for (const banned of [' cards', ' card ', 'insight', ' bet ', ' bets', 'define', 'paused']) {
			expect(words).not.toContain(banned)
		}
	})

	it('a weekly person is told it comes once a week', () => {
		const m = mail(digest([section()]), { rhythm: 'weekly' })
		expect(m.text).toContain('You get this once a week, at 08:30')
	})

	it('leaves the Yes and No out when nothing can sign them', () => {
		const m = mail(digest([section()]), { feedbackYesUrl: null, feedbackNoUrl: null })
		expect(m.html).not.toContain('Was this useful?')
		expect(m.text).not.toContain('Was this useful?')
	})

	it('sets the one-click unsubscribe headers to the stop link', () => {
		const m = mail(digest([section()]))
		expect(m.headers['List-Unsubscribe']).toBe(`<${base.stopUrl}>`)
		expect(m.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
	})

	it('survives with the style block removed: the light layout is all inline', () => {
		const html = mail(digest([section({ securityCount: 1, more: 2, total: 4 })])).html.replace(
			/<style>[\s\S]*?<\/style>/,
			'',
		)
		expect(html).not.toContain('<style')
		expect(html).toContain('A security item needs you')
		expect(html).toContain('background-color: #2545c8')
		expect(html).toContain('color: #10131a')
	})

	it('has a hidden preview that never carries the security card text', () => {
		const m = mail(
			digest([section({ securityCount: 1, waiting: [question({ title: 'Reply to Jacob' })] })]),
		)
		expect(m.html).toContain('A security item needs you, Reply to Jacob')
	})

	it('escapes text that came from a card or a workspace name', () => {
		const m = mail(
			digest([
				section({
					workspaceName: 'A<b>&Co',
					waiting: [question({ title: '<script>alert(1)</script>' })],
				}),
			]),
		)
		expect(m.html).not.toContain('<script>alert(1)')
		expect(m.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
		expect(m.html).toContain('A&lt;b&gt;&amp;Co')
	})

	it('adds the Marketplace pick below the Open button when there is one', () => {
		const m = mail(digest([section()]), {
			pick: {
				name: 'Meeting Flow',
				description: 'Notes after every meeting.',
				why: 'You have meetings.',
				url: 'https://app.maskin.test/install/meeting-loop?surface=email&block=pick',
				dismissUrl: 'https://app.maskin.test/api/email/pick-dismiss?token=t',
			},
		})
		expect(m.html.indexOf('>Open Vaerksted</a>')).toBeLessThan(m.html.indexOf('Marketplace pick'))
		expect(m.text).toContain('Not useful: https://app.maskin.test/api/email/pick-dismiss?token=t')
	})
})

describe('time labels', () => {
	it('prints the posted time and the day in the same time zone as the person', () => {
		const at = new Date('2026-12-22T16:03:00Z')
		expect(postedLabel(at, 'Europe/Copenhagen')).toBe('22 Dec 17:03')
		expect(postedLabel(at, 'UTC')).toBe('22 Dec 16:03')
		expect(postedLabel(at, 'Not/AZone')).toBe('22 Dec 16:03')
		expect(dayLabel(NOW, 'Europe/Copenhagen')).toBe('Thu 24 Dec')
	})
})

describe('emailRole', () => {
	it('maps owner and admin to owner_admin and everything else to member', () => {
		expect(emailRole('owner')).toBe('owner_admin')
		expect(emailRole('admin')).toBe('owner_admin')
		expect(emailRole('member')).toBe('member')
		expect(emailRole(null)).toBe('member')
		expect(emailRole(undefined)).toBe('member')
	})
})

describe('Done on their own', () => {
	const briefing = {
		lastDay: {
			anchorWorkspaceId: WS,
			tiles: { tasksDone: 3, inReview: 0, findingsFiled: 0, contactsAdded: 0 },
			touched: { done: 3, inProgress: 0, inReview: 0, blocked: 0 },
			agents: [],
		},
		goals: [
			{
				title: 'Municipalities reached',
				actual: 44,
				target: 67,
				percent: 66,
				state: 'stalled' as const,
				changedAt: new Date('2026-12-22T10:00:00Z'),
				deadline: new Date('2027-03-31T00:00:00Z'),
				daysLeft: 97,
				path: `/${WS}/objects/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
			},
		],
	}
	const row = (over: Partial<AutoActionRow> = {}): AutoActionRow => ({
		actionId: 'a1',
		workspaceId: WS,
		workspaceName: 'Vaerksted',
		agentName: 'Sales Rep',
		kind: 'email',
		state: 'done',
		at: new Date('2026-12-24T05:20:00Z'),
		whyPath: `/${WS}/why/cccccccc-cccc-4ccc-8ccc-cccccccccccc`,
		tap: 'not_gone',
		...over,
	})
	const block = (rows: AutoActionRow[], more = 0): AutoActionsBlock => ({
		rows,
		more,
		anchorWorkspaceId: WS,
	})

	it('shows the row with its Why link and tap, between Last 24 hours and Goals', () => {
		const m = mail(digest([section()], { briefing, autoActions: block([row()]) }))
		for (const body of [m.html, m.text]) {
			const order = ['Last 24 hours', 'Done on their own', 'Goals'].map((n) => body.indexOf(n))
			expect(order.every((i) => i >= 0)).toBe(true)
			expect([...order].sort((a, b) => a - b)).toEqual(order)
		}
		expect(m.text).toContain('Sales Rep sent an email on its own.')
		expect(m.text).toContain('Why and review: https://app.maskin.test/')
		expect(m.text).not.toContain('It should not have gone')
		expect(m.html).toContain('surface=email&amp;block=auto-actions')
		expect(m.html).toContain('>Why and review</a>')
	})

	it('a dropped row offers review; a cancelled one has only Why; a sent-back one asks for a yes', () => {
		const m = mail(
			digest([section()], {
				autoActions: block([
					row({ state: 'dropped', tap: 'put_back' }),
					row({ actionId: 'a2', state: 'cancelled', tap: null }),
					row({ actionId: 'a3', state: 'back_to_ask', tap: null }),
				]),
			}),
		)
		expect(m.text).toContain('Why and review: ')
		expect(m.text).not.toContain('Put back')
		expect(m.text).toContain("Sales Rep's email came back to you for a yes.")
		expect(m.html).toContain('</b>&#39;s email came back to you for a yes.')
		expect(m.text).toContain('Sales Rep now asks first for email actions.')
		expect(m.text).toContain('Sales Rep had an email cancelled before it went.')
		expect(m.text.match(/Why and review/g)).toHaveLength(1)
	})

	it('names the rest in a more link', () => {
		const m = mail(digest([section()], { autoActions: block([row()], 4) }))
		expect(m.text).toContain('4 more actions: https://app.maskin.test/')
		expect(m.html).toContain('4 more actions')
	})

	it('is left out, heading included, when there is no block', () => {
		for (const autoActions of [undefined, null, block([])]) {
			const m = mail(digest([section()], { briefing, autoActions }))
			expect(m.html).not.toContain('Done on their own')
			expect(m.text).not.toContain('Done on their own')
		}
	})

	it('never prints message text, a recipient or an id', () => {
		const m = mail(digest([section()], { autoActions: block([row({ kind: 'weird_kind' })]) }))
		expect(m.text).toContain('Sales Rep sent an action on its own.')
		expect(m.text).not.toContain('a1')
	})
})
