import { describe, expect, it, vi } from 'vitest'
import { placeAiCall } from '../../lib/telnyx-calls'
import { TelnyxApiError } from '../../lib/telnyx-recordings'

const params = {
	connectionId: 'conn 1',
	from: '+4570000000',
	to: '+4512345678',
	assistantId: 'a-1',
}
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('placeAiCall', () => {
	it('posts the Telnyx AI call body and reads the call id', async () => {
		const fetchFn = vi.fn(async () => json({ call_sid: 'v3:abc', status: 'queued' }))
		const result = await placeAiCall('key', params, fetchFn as unknown as typeof fetch)
		expect(result).toEqual({ callSid: 'v3:abc', status: 'queued' })
		const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
		expect(url).toBe('https://api.telnyx.com/v2/texml/ai_calls/conn%201')
		expect(init.method).toBe('POST')
		expect(JSON.parse(String(init.body))).toEqual({
			From: '+4570000000',
			To: '+4512345678',
			AIAssistantId: 'a-1',
		})
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer key')
	})

	it('throws a Telnyx error when Telnyx refuses', async () => {
		const fetchFn = vi.fn(async () =>
			json({ errors: [{ code: '10009', detail: 'Authentication failed' }] }, 401),
		)
		await expect(placeAiCall('bad', params, fetchFn as unknown as typeof fetch)).rejects.toThrow(
			TelnyxApiError,
		)
	})
})
