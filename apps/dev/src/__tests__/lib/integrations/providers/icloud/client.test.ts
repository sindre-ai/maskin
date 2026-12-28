import { describe, expect, it, vi } from 'vitest'
import {
	ICLOUD_CALDAV_URL,
	ICLOUD_CARDDAV_URL,
	ICloudError,
	type ImapClient,
	checkDav,
	checkLogins,
	checkMail,
	fromTransportError,
	withImap,
} from '../../../../../lib/integrations/providers/icloud/client'
import {
	cleanAppPassword,
	decodeICloudCredentials,
	encodeICloudCredentials,
} from '../../../../../lib/integrations/providers/icloud/credentials'

const creds = { apple_id: 'jane@icloud.com', app_password: 'abcdefghijklmnop' }

function fakeImap(overrides: Partial<Record<keyof ImapClient, unknown>> = {}) {
	const client = {
		connect: vi.fn(async () => undefined),
		logout: vi.fn(async () => undefined),
		close: vi.fn(),
		...overrides,
	}
	return client as unknown as ImapClient & typeof client
}

describe('iCloud credentials', () => {
	it('round-trips, and takes dashes and spaces out of a pasted app password', () => {
		expect(decodeICloudCredentials(encodeICloudCredentials(creds))).toEqual(creds)
		expect(cleanAppPassword('abcd-efgh ijkl-mnop')).toBe('abcdefghijklmnop')
	})

	it('reads an empty or wiped value as no connection', () => {
		expect(decodeICloudCredentials('{}')).toBeNull()
		expect(decodeICloudCredentials('not json')).toBeNull()
	})
})

describe('withImap', () => {
	it('always logs out, also when the work fails', async () => {
		const imap = fakeImap()
		await expect(
			withImap(
				creds,
				async () => Promise.reject(new Error('boom')),
				() => imap,
			),
		).rejects.toBeInstanceOf(ICloudError)
		expect(imap.logout).toHaveBeenCalledOnce()
	})

	it('maps a refused login to AUTH_REJECTED without keeping the original message', async () => {
		const err = Object.assign(new Error('LOGIN failed for jane@icloud.com pw abcdefghijklmnop'), {
			authenticationFailed: true,
		})
		const imap = fakeImap({ connect: vi.fn(async () => Promise.reject(err)) })
		const thrown = await withImap(
			creds,
			async () => 1,
			() => imap,
		).catch((e) => e)
		expect(thrown).toBeInstanceOf(ICloudError)
		expect(thrown.code).toBe('AUTH_REJECTED')
		expect(thrown.message).not.toContain('abcdefghijklmnop')
		expect(imap.close).toHaveBeenCalled()
	})

	it('maps a network failure to NOT_REACHABLE', () => {
		expect(fromTransportError(new Error('ECONNRESET')).code).toBe('NOT_REACHABLE')
	})
})

describe('login checks', () => {
	it('mail: ok when the login works, rejected when Apple refuses, unreachable otherwise', async () => {
		expect(await checkMail(creds, () => fakeImap())).toBe('ok')
		const refused = fakeImap({
			connect: vi.fn(async () =>
				Promise.reject(Object.assign(new Error('x'), { authenticationFailed: true })),
			),
		})
		expect(await checkMail(creds, () => refused)).toBe('rejected')
		const down = fakeImap({ connect: vi.fn(async () => Promise.reject(new Error('ETIMEDOUT'))) })
		expect(await checkMail(creds, () => down)).toBe('unreachable')
	})

	it('calendar and contacts: 207 is ok, 401 and 403 are rejected, anything else is unreachable', async () => {
		const answer = (status: number) =>
			vi.fn(async () => new Response(null, { status })) as unknown as typeof fetch
		expect(await checkDav(ICLOUD_CALDAV_URL, creds, answer(207))).toBe('ok')
		expect(await checkDav(ICLOUD_CALDAV_URL, creds, answer(401))).toBe('rejected')
		expect(await checkDav(ICLOUD_CALDAV_URL, creds, answer(403))).toBe('rejected')
		// A redirect or a server error says nothing about the login: never counted as a pass.
		expect(await checkDav(ICLOUD_CALDAV_URL, creds, answer(302))).toBe('unreachable')
		expect(await checkDav(ICLOUD_CALDAV_URL, creds, answer(503))).toBe('unreachable')
		const down = vi.fn(async () =>
			Promise.reject(new Error('ECONNRESET')),
		) as unknown as typeof fetch
		expect(await checkDav(ICLOUD_CALDAV_URL, creds, down)).toBe('unreachable')
	})

	it('sends a Basic login with PROPFIND and does not follow redirects', async () => {
		const fetchImpl = vi.fn(async () => new Response(null, { status: 207 }))
		await checkDav(ICLOUD_CARDDAV_URL, creds, fetchImpl as unknown as typeof fetch)
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
		expect(url).toBe(ICLOUD_CARDDAV_URL)
		expect(init.method).toBe('PROPFIND')
		expect(init.redirect).toBe('manual')
		const header = (init.headers as Record<string, string>).Authorization
		expect(Buffer.from(header.replace('Basic ', ''), 'base64').toString()).toBe(
			'jane@icloud.com:abcdefghijklmnop',
		)
	})

	it('tries all three services and reports each one', async () => {
		const fetchImpl = vi.fn(async (url: string | URL | Request) =>
			String(url) === ICLOUD_CALDAV_URL
				? new Response(null, { status: 207 })
				: new Response(null, { status: 401 }),
		)
		const result = await checkLogins(creds, {
			imapFactory: () => fakeImap(),
			fetchImpl: fetchImpl as unknown as typeof fetch,
		})
		expect(result).toEqual({ mail: 'ok', calendar: 'ok', contacts: 'rejected' })
	})
})
