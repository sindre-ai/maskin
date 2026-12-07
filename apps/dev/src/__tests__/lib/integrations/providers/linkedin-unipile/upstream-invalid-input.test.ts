import { describe, expect, it } from 'vitest'
import { isLinkedInIntegrationError } from '../../../../../lib/integrations/providers/linkedin-unipile/errors'
import { callLinkedInWithRetry } from '../../../../../lib/integrations/providers/linkedin-unipile/operations'

/**
 * An upstream 4xx or 501 with no class of its own is INVALID_INPUT. The upstream status and a
 * redacted reason must survive on the error, or two different failures read the same.
 */
async function failWith(status: number, body: unknown) {
	try {
		await callLinkedInWithRetry(async () => ({ status, body, headers: {} }))
	} catch (err) {
		if (isLinkedInIntegrationError(err)) return err
		throw err
	}
	throw new Error('expected the call to fail')
}

describe('callLinkedInWithRetry on an upstream INVALID_INPUT', () => {
	it('keeps the status and a redacted reason for a 400', async () => {
		const err = await failWith(400, { type: 'errors/invalid_parameters', detail: 'bad limit' })
		expect(err.code).toBe('INVALID_INPUT')
		expect(err.upstreamStatus).toBe(400)
		expect(err.upstreamReason).toBe('errors/invalid_parameters: bad limit')
		expect(err.message).toBe(
			'LinkedIn rejected the request with HTTP 400: errors/invalid_parameters: bad limit',
		)
	})

	it('says so when the body gives no reason', async () => {
		const err = await failWith(422, {})
		expect(err.upstreamStatus).toBe(422)
		expect(err.upstreamReason).toBeUndefined()
		expect(err.message).toBe('LinkedIn rejected the request with HTTP 422 and gave no reason')
	})

	it('keeps the status for a 501 and does not retry it', async () => {
		let calls = 0
		try {
			await callLinkedInWithRetry(async () => {
				calls++
				return {
					status: 501,
					body: { type: 'api/not_implemented', detail: 'Use List inbox Chats endpoint' },
					headers: {},
				}
			})
		} catch (err) {
			expect(isLinkedInIntegrationError(err) && err.upstreamStatus).toBe(501)
		}
		expect(calls).toBe(1)
	})
})
