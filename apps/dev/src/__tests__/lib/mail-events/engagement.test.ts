import { describe, expect, it } from 'vitest'
import {
	DIGEST_MAIL_KIND,
	MAIL_CLICKED_EVENT,
	MAIL_OPENED_EVENT,
	blockFromLink,
	mailEngagementFromDelivery,
} from '../../../lib/mail-events/engagement'

const ACTOR = '3f1c2b9e-1d7a-4c55-9a53-0a1d6a1c2b3d'
const WORKSPACE = '9b2e6f10-4c1a-4f0e-8d2f-5a7b3c9d1e00'
const tags = { mail_kind: DIGEST_MAIL_KIND, actor_id: ACTOR, workspace_id: WORKSPACE, step: '2' }

function delivery(type: string, extra: Record<string, unknown> = {}, t: unknown = tags) {
	return {
		type,
		created_at: '2026-12-29T07:31:00.000Z',
		data: {
			email_id: 'em_1',
			from: 'Maskin <notifications@maskin.io>',
			to: ['person@example.com'],
			subject: 'Vaerksted: 2 questions wait on you',
			tags: t,
			...extra,
		},
	}
}

describe('mailEngagementFromDelivery', () => {
	it('turns an open into email_opened with ids and categories only', () => {
		const hit = mailEngagementFromDelivery(delivery('email.opened'), 'msg_1')
		expect(hit?.event).toBe(MAIL_OPENED_EVENT)
		expect(hit?.distinctId).toBe(ACTOR)
		expect(hit?.properties).toEqual({
			workspace_id: WORKSPACE,
			actor_id: ACTOR,
			actor_type: 'system',
			kind: 'digest',
			step: '2',
			block: null,
			$insert_id: 'msg_1',
		})
		expect(hit?.timestamp.toISOString()).toBe('2026-12-29T07:31:00.000Z')
	})

	it('turns a click into email_clicked with the block from the link', () => {
		const hit = mailEngagementFromDelivery(
			delivery('email.clicked', {
				click: {
					link: 'https://app.maskin.io/e2877e32/objects/abc?surface=email&block=waiting',
					ipAddress: '203.0.113.9',
					userAgent: 'Mozilla',
				},
			}),
			'msg_2',
		)
		expect(hit?.event).toBe(MAIL_CLICKED_EVENT)
		expect(hit?.properties.block).toBe('waiting')
	})

	it('never carries an address, a subject, a link or an ip', () => {
		const hit = mailEngagementFromDelivery(
			delivery('email.clicked', {
				click: { link: 'https://x.test/?block=summary&token=secret', ipAddress: '203.0.113.9' },
			}),
			'msg_3',
		)
		const flat = JSON.stringify(hit)
		for (const leak of [
			'person@example.com',
			'questions wait',
			'token=secret',
			'203.0.113.9',
			'em_1',
		]) {
			expect(flat).not.toContain(leak)
		}
	})

	it('reads tags sent as a list of name and value pairs', () => {
		const list = Object.entries(tags).map(([name, value]) => ({ name, value }))
		expect(mailEngagementFromDelivery(delivery('email.opened', {}, list), 'm')?.distinctId).toBe(
			ACTOR,
		)
	})

	it('ignores other event types, other mail kinds and untagged mail', () => {
		expect(mailEngagementFromDelivery(delivery('email.delivered'), 'm')).toBeNull()
		expect(
			mailEngagementFromDelivery(
				delivery('email.opened', {}, { ...tags, mail_kind: 'invite' }),
				'm',
			),
		).toBeNull()
		expect(mailEngagementFromDelivery(delivery('email.opened', {}, {}), 'm')).toBeNull()
		expect(mailEngagementFromDelivery(delivery('email.opened', {}, null), 'm')).toBeNull()
		expect(mailEngagementFromDelivery(null, 'm')).toBeNull()
	})

	it('ignores a tag that is not an id', () => {
		expect(
			mailEngagementFromDelivery(delivery('email.opened', {}, { ...tags, actor_id: 'a@b.c' }), 'm'),
		).toBeNull()
	})

	it('drops a step that is not a plain word', () => {
		const hit = mailEngagementFromDelivery(
			delivery('email.opened', {}, { ...tags, step: 'x y z' }),
			'm',
		)
		expect(hit?.properties.step).toBeNull()
	})
})

describe('blockFromLink', () => {
	it('keeps a plain lower-case word and drops anything else', () => {
		expect(blockFromLink('https://a.test/?surface=email&block=pick')).toBe('pick')
		expect(blockFromLink('https://a.test/?block=Not Plain')).toBeNull()
		expect(blockFromLink('https://a.test/?block=a@b.c')).toBeNull()
		expect(blockFromLink('https://a.test/')).toBeNull()
		expect(blockFromLink('not a url')).toBeNull()
		expect(blockFromLink(undefined)).toBeNull()
	})
})
