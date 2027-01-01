import { beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue('sent'),
}))
vi.mock('../../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

import { trackResendInboundSessionStarted } from '../../../lib/analytics/resend-events'

beforeEach(() => {
	capturePosthogEventMock.mockClear()
})

describe('trackResendInboundSessionStarted', () => {
	it('sends the integration id and two yes or no values, nothing from the email', async () => {
		await trackResendInboundSessionStarted({
			workspaceId: 'ws-1',
			integrationId: 'int-1',
			bodyPresent: 'yes',
			duplicate: false,
		})

		expect(capturePosthogEventMock).toHaveBeenCalledOnce()
		expect(capturePosthogEventMock).toHaveBeenCalledWith('resend_inbound_session_started', 'ws-1', {
			workspace_id: 'ws-1',
			integration_id: 'int-1',
			body_present: 'yes',
			duplicate: 'no',
		})
	})

	it('marks a re-delivery as a duplicate', async () => {
		await trackResendInboundSessionStarted({
			workspaceId: 'ws-1',
			integrationId: 'int-1',
			bodyPresent: 'unknown',
			duplicate: true,
		})

		const props = capturePosthogEventMock.mock.calls[0]?.[2] as Record<string, unknown>
		expect(props.duplicate).toBe('yes')
		expect(props.body_present).toBe('unknown')
	})
})
