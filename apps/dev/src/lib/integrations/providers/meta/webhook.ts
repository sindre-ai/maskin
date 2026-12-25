import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Meta's webhook, the pure parts: the signature check, the handshake and turning a delivery into
 * workspace events. routes/webhooks-meta.ts does the lookup, the dedupe claim and the commit.
 *
 * One delivery can carry several entries and several messages, so the mapping returns a list.
 * Every item has a dedupe key (the message or comment id Meta gives it), so a retried delivery
 * writes nothing twice.
 *
 * Conversations are keyed by the sender's business-scoped user id (tech spec, decision 4): the
 * page-scoped id for Messenger, the Instagram-scoped id for Instagram and, for WhatsApp, the
 * business-scoped user id when Meta sends one. A phone number is only a fallback, and the event
 * says so in key_kind so nothing mistakes it for the stable key.
 *
 * What is stored is what the existing inbound mail event stores: the text and the ids it came
 * with. Nothing is fetched and nothing else is kept.
 */

export type MetaChannel = 'messenger' | 'instagram' | 'whatsapp'
export type MetaEntityType = 'meta.message' | 'meta.comment'

export interface MetaEventItem {
	/** Unique per message or comment. The dedupe claim is keyed on it, with the channel. */
	dedupeKey: string
	entityType: MetaEntityType
	data: Record<string, unknown>
}

/** Meta signs the raw body with the app secret: X-Hub-Signature-256: sha256=<hex>. */
export function verifyMetaSignature(
	rawBody: string,
	signatureHeader: string | undefined,
	appSecret: string,
): boolean {
	if (!signatureHeader?.startsWith('sha256=')) return false
	const expected = Buffer.from(
		`sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`,
	)
	const actual = Buffer.from(signatureHeader)
	return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export type HandshakeResult = { ok: true; challenge: string } | { ok: false }

/**
 * Meta's GET: hub.mode=subscribe, hub.verify_token and hub.challenge. Answered with the challenge
 * only when the token is the one minted for this connection.
 */
export function answerHandshake(
	query: { mode?: string; verifyToken?: string; challenge?: string },
	expectedVerifyToken: string,
): HandshakeResult {
	if (query.mode !== 'subscribe' || !query.challenge || !query.verifyToken) return { ok: false }
	const expected = Buffer.from(expectedVerifyToken)
	const actual = Buffer.from(query.verifyToken)
	if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return { ok: false }
	return { ok: true, challenge: query.challenge }
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** Messenger and Instagram direct messages: entry.messaging[]. Echoes and receipts are skipped. */
function mapMessaging(channel: 'messenger' | 'instagram', entry: Obj): MetaEventItem[] {
	const out: MetaEventItem[] = []
	for (const m of arr(entry.messaging)) {
		if (!isObj(m) || !isObj(m.message)) continue
		const message = m.message
		// Our own sent message coming back, or a delivery or read receipt.
		if (message.is_echo === true) continue
		const mid = str(message.mid)
		const sender = isObj(m.sender) ? str(m.sender.id) : null
		if (!mid || !sender) continue
		out.push({
			dedupeKey: `${channel}:message:${mid}`,
			entityType: 'meta.message',
			data: {
				channel,
				message_id: mid,
				conversation_key: sender,
				key_kind: 'business_scoped_user_id',
				recipient_id: isObj(m.recipient) ? str(m.recipient.id) : null,
				page_or_account_id: str(entry.id),
				text: str(message.text),
				attachment_types: arr(message.attachments)
					.map((a) => (isObj(a) ? str(a.type) : null))
					.filter((t): t is string => t !== null),
				sent_at: typeof m.timestamp === 'number' ? new Date(m.timestamp).toISOString() : null,
			},
		})
	}
	return out
}

/** A new comment on a Page post (field feed) or on an Instagram post (field comments). */
function mapComments(channel: 'messenger' | 'instagram', entry: Obj): MetaEventItem[] {
	const out: MetaEventItem[] = []
	for (const change of arr(entry.changes)) {
		if (!isObj(change) || !isObj(change.value)) continue
		const v = change.value
		if (channel === 'messenger') {
			// Page feed: only a new comment (item comment, verb add), never a like or an edit.
			if (change.field !== 'feed' || v.item !== 'comment' || v.verb !== 'add') continue
			const id = str(v.comment_id)
			if (!id) continue
			const from = isObj(v.from) ? v.from : {}
			// A comment by the Page itself is our own reply coming back.
			if (str(from.id) && str(from.id) === str(entry.id)) continue
			out.push({
				dedupeKey: `page:comment:${id}`,
				entityType: 'meta.comment',
				data: {
					channel: 'facebook_page',
					comment_id: id,
					post_id: str(v.post_id),
					parent_comment_id: str(v.parent_id) !== str(v.post_id) ? str(v.parent_id) : null,
					author_id: str(from.id),
					author_name: str(from.name),
					text: str(v.message),
					page_or_account_id: str(entry.id),
					key_kind: 'business_scoped_user_id',
				},
			})
		} else {
			if (change.field !== 'comments') continue
			const id = str(v.id)
			if (!id) continue
			const from = isObj(v.from) ? v.from : {}
			if (str(from.id) && str(from.id) === str(entry.id)) continue
			out.push({
				dedupeKey: `instagram:comment:${id}`,
				entityType: 'meta.comment',
				data: {
					channel: 'instagram',
					comment_id: id,
					post_id: isObj(v.media) ? str(v.media.id) : null,
					parent_comment_id: str(v.parent_id),
					author_id: str(from.id),
					author_name: str(from.username),
					text: str(v.text),
					page_or_account_id: str(entry.id),
					key_kind: 'business_scoped_user_id',
				},
			})
		}
	}
	return out
}

/** WhatsApp: entry.changes[].value.messages[] with the contact beside it. */
function mapWhatsapp(entry: Obj): MetaEventItem[] {
	const out: MetaEventItem[] = []
	for (const change of arr(entry.changes)) {
		if (!isObj(change) || change.field !== 'messages' || !isObj(change.value)) continue
		const v = change.value
		const contacts = arr(v.contacts).filter(isObj)
		const phoneNumberId = isObj(v.metadata) ? str(v.metadata.phone_number_id) : null
		for (const m of arr(v.messages)) {
			if (!isObj(m)) continue
			const id = str(m.id)
			if (!id) continue
			const from = str(m.from)
			// The business-scoped user id is on the message or on its contact, depending on the payload.
			const contact = contacts.find((c) => str(c.wa_id) === from) ?? contacts[0] ?? {}
			const bsuid = str(m.user_id) ?? str(contact.user_id)
			const key = bsuid ?? from
			if (!key) continue
			const type = str(m.type)
			out.push({
				dedupeKey: `whatsapp:message:${id}`,
				entityType: 'meta.message',
				data: {
					channel: 'whatsapp',
					message_id: id,
					conversation_key: key,
					key_kind: bsuid ? 'business_scoped_user_id' : 'phone_number',
					message_type: type,
					text: isObj(m.text) ? str(m.text.body) : null,
					profile_name: isObj(contact.profile) ? str(contact.profile.name) : null,
					page_or_account_id: phoneNumberId,
					sent_at: str(m.timestamp) ? new Date(Number(m.timestamp) * 1000).toISOString() : null,
				},
			})
		}
	}
	return out
}

/** Every message and comment in one delivery, in the order Meta sent them. Anything else is dropped. */
export function mapMetaDelivery(payload: unknown): MetaEventItem[] {
	if (!isObj(payload)) return []
	const out: MetaEventItem[] = []
	for (const entry of arr(payload.entry)) {
		if (!isObj(entry)) continue
		if (payload.object === 'page') {
			out.push(...mapMessaging('messenger', entry), ...mapComments('messenger', entry))
		} else if (payload.object === 'instagram') {
			out.push(...mapMessaging('instagram', entry), ...mapComments('instagram', entry))
		} else if (payload.object === 'whatsapp_business_account') {
			out.push(...mapWhatsapp(entry))
		}
	}
	return out
}
