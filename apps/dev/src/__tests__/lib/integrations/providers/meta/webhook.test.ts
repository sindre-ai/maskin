import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
	answerHandshake,
	mapMetaDelivery,
	verifyMetaSignature,
} from '../../../../../lib/integrations/providers/meta/webhook'

const SECRET = 'app-secret-123'
const sign = (body: string, secret = SECRET) =>
	`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`

describe('verifyMetaSignature', () => {
	const body = '{"object":"page","entry":[]}'
	it('accepts the signature made with the app secret', () => {
		expect(verifyMetaSignature(body, sign(body), SECRET)).toBe(true)
	})
	it('refuses a wrong secret, a changed body, a missing or malformed header', () => {
		expect(verifyMetaSignature(body, sign(body, 'other'), SECRET)).toBe(false)
		expect(verifyMetaSignature(`${body} `, sign(body), SECRET)).toBe(false)
		expect(verifyMetaSignature(body, undefined, SECRET)).toBe(false)
		expect(verifyMetaSignature(body, 'sha1=abc', SECRET)).toBe(false)
		expect(verifyMetaSignature(body, 'sha256=short', SECRET)).toBe(false)
	})
})

describe('answerHandshake', () => {
	it('returns the challenge only for subscribe with our verify token', () => {
		const q = { mode: 'subscribe', verifyToken: 'tok', challenge: '1158201444' }
		expect(answerHandshake(q, 'tok')).toEqual({ ok: true, challenge: '1158201444' })
		expect(answerHandshake({ ...q, verifyToken: 'nope' }, 'tok')).toEqual({ ok: false })
		expect(answerHandshake({ ...q, mode: 'unsubscribe' }, 'tok')).toEqual({ ok: false })
		expect(answerHandshake({ ...q, challenge: undefined }, 'tok')).toEqual({ ok: false })
		expect(answerHandshake({ ...q, verifyToken: undefined }, 'tok')).toEqual({ ok: false })
	})
})

describe('mapMetaDelivery', () => {
	it('maps a Messenger message, keyed by the sender id', () => {
		const items = mapMetaDelivery({
			object: 'page',
			entry: [
				{
					id: 'PAGE1',
					messaging: [
						{
							sender: { id: 'PSID9' },
							recipient: { id: 'PAGE1' },
							timestamp: 1_760_000_000_000,
							message: { mid: 'm_1', text: 'Hej', attachments: [{ type: 'image' }] },
						},
					],
				},
			],
		})
		expect(items).toHaveLength(1)
		expect(items[0]).toMatchObject({
			dedupeKey: 'messenger:message:m_1',
			entityType: 'meta.message',
			data: {
				channel: 'messenger',
				conversation_key: 'PSID9',
				key_kind: 'business_scoped_user_id',
				text: 'Hej',
				attachment_types: ['image'],
			},
		})
	})

	it('drops echoes of our own messages and receipts', () => {
		const items = mapMetaDelivery({
			object: 'instagram',
			entry: [
				{
					id: 'IG1',
					messaging: [
						{ sender: { id: 'IG1' }, message: { mid: 'e1', text: 'our reply', is_echo: true } },
						{ sender: { id: 'U1' }, read: { watermark: 1 } },
						{ sender: { id: 'U1' }, delivery: { mids: ['x'] } },
					],
				},
			],
		})
		expect(items).toEqual([])
	})

	it('maps an Instagram message and comment, and skips our own comment', () => {
		const items = mapMetaDelivery({
			object: 'instagram',
			entry: [
				{
					id: 'IG1',
					messaging: [{ sender: { id: 'IGSID7' }, message: { mid: 'i_1', text: 'Pris?' } }],
					changes: [
						{
							field: 'comments',
							value: {
								id: 'c1',
								text: 'Fedt!',
								from: { id: 'U5', username: 'mette' },
								media: { id: 'M1' },
							},
						},
						{
							field: 'comments',
							value: {
								id: 'c2',
								text: 'Tak',
								from: { id: 'IG1', username: 'us' },
								media: { id: 'M1' },
							},
						},
						{ field: 'mentions', value: { media_id: 'M2' } },
					],
				},
			],
		})
		expect(items.map((i) => i.dedupeKey)).toEqual(['instagram:message:i_1', 'instagram:comment:c1'])
		expect(items[1]?.data).toMatchObject({
			channel: 'instagram',
			comment_id: 'c1',
			post_id: 'M1',
			author_name: 'mette',
		})
	})

	it('maps only a new Page comment, not a like or an edit, and not one by the Page', () => {
		const items = mapMetaDelivery({
			object: 'page',
			entry: [
				{
					id: 'PAGE1',
					changes: [
						{
							field: 'feed',
							value: {
								item: 'comment',
								verb: 'add',
								comment_id: 'pc1',
								post_id: 'PAGE1_9',
								parent_id: 'PAGE1_9',
								from: { id: 'U1', name: 'Jens' },
								message: 'Hvornår åbner I?',
							},
						},
						{ field: 'feed', value: { item: 'comment', verb: 'edited', comment_id: 'pc1' } },
						{ field: 'feed', value: { item: 'like', verb: 'add' } },
						{
							field: 'feed',
							value: { item: 'comment', verb: 'add', comment_id: 'pc2', from: { id: 'PAGE1' } },
						},
					],
				},
			],
		})
		expect(items).toHaveLength(1)
		expect(items[0]).toMatchObject({
			dedupeKey: 'page:comment:pc1',
			data: { channel: 'facebook_page', parent_comment_id: null, text: 'Hvornår åbner I?' },
		})
	})

	it('keys WhatsApp by the business-scoped user id and says when it fell back to the phone number', () => {
		const delivery = (message: Record<string, unknown>, contact: Record<string, unknown>) => ({
			object: 'whatsapp_business_account',
			entry: [
				{
					changes: [
						{
							field: 'messages',
							value: {
								metadata: { phone_number_id: 'PN1' },
								contacts: [contact],
								messages: [message],
							},
						},
					],
				},
			],
		})
		const withBsuid = mapMetaDelivery(
			delivery(
				{
					id: 'wamid.1',
					from: '4512345678',
					type: 'text',
					text: { body: 'Hej' },
					timestamp: '1760000000',
				},
				{ wa_id: '4512345678', user_id: 'DK.abc', profile: { name: 'Mette' } },
			),
		)
		expect(withBsuid[0]).toMatchObject({
			dedupeKey: 'whatsapp:message:wamid.1',
			data: {
				conversation_key: 'DK.abc',
				key_kind: 'business_scoped_user_id',
				text: 'Hej',
				profile_name: 'Mette',
			},
		})
		const phoneOnly = mapMetaDelivery(
			delivery({ id: 'wamid.2', from: '4512345678', type: 'image' }, { wa_id: '4512345678' }),
		)
		expect(phoneOnly[0]?.data).toMatchObject({
			conversation_key: '4512345678',
			key_kind: 'phone_number',
			message_type: 'image',
			text: null,
		})
	})

	it('ignores anything else', () => {
		expect(mapMetaDelivery(null)).toEqual([])
		expect(mapMetaDelivery({ object: 'user', entry: [{}] })).toEqual([])
		expect(mapMetaDelivery({ object: 'page', entry: 'x' })).toEqual([])
	})
})
