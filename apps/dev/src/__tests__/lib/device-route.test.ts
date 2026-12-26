import type { Database } from '@maskin/db'
import { describe, expect, it, vi } from 'vitest'
import {
	agentHoldsSendOrCredential,
	classifyDeviceFailure,
	customEndpointServesAllSessions,
	deviceFailureName,
	isDeviceAnswer,
	laptopEventProps,
	onDeviceAllowList,
	probeDeviceEndpoint,
	readDeviceFakeCallCount,
} from '../../lib/device-route'

describe('isDeviceAnswer', () => {
	it('counts any reply from the machine, even a refusal', () => {
		for (const status of [200, 204, 400, 401, 404, 429, 500])
			expect(isDeviceAnswer(status)).toBe(true)
	})
	it('does not count a gateway answering for a machine that is gone', () => {
		for (const status of [502, 503, 504, 520, 524, 530]) expect(isDeviceAnswer(status)).toBe(false)
	})
})

describe('probeDeviceEndpoint', () => {
	const ok = (status: number) => vi.fn(async () => ({ status }))

	it('is true when the endpoint answers, and sends the tunnel key', async () => {
		const fetchImpl = ok(401)
		expect(await probeDeviceEndpoint('https://x.example', 'key', { fetchImpl })).toBe(true)
		expect(fetchImpl.mock.calls[0]?.[1].headers.authorization).toBe('Bearer key')
	})
	it('is false on a gateway error', async () => {
		expect(await probeDeviceEndpoint('https://x', 'k', { fetchImpl: ok(530) })).toBe(false)
	})
	it('is false when the connection fails or the answer never comes', async () => {
		const fetchImpl = vi.fn(async () => {
			throw new Error('ECONNREFUSED')
		})
		expect(await probeDeviceEndpoint('https://x', 'k', { fetchImpl })).toBe(false)
		const hang = vi.fn(
			(_url: string, init: { signal: AbortSignal }) =>
				new Promise<{ status: number }>((_resolve, reject) =>
					init.signal.addEventListener('abort', () => reject(new Error('aborted'))),
				),
		)
		expect(await probeDeviceEndpoint('https://x', 'k', { fetchImpl: hang, timeoutMs: 20 })).toBe(
			false,
		)
	})
})

describe('customEndpointServesAllSessions', () => {
	it('is the old rule unless only-when-named is on', () => {
		expect(customEndpointServesAllSessions(undefined)).toBe(false)
		expect(customEndpointServesAllSessions({ enabled: false })).toBe(false)
		expect(customEndpointServesAllSessions({ enabled: true })).toBe(true)
		expect(
			customEndpointServesAllSessions({
				enabled: true,
				device: { only_when_named: false, allowed_agent_ids: [] },
			}),
		).toBe(true)
		expect(
			customEndpointServesAllSessions({
				enabled: true,
				device: { only_when_named: true, allowed_agent_ids: [] },
			}),
		).toBe(false)
	})
})

describe('allow list', () => {
	it('holds only the agents it names', () => {
		const device = { only_when_named: true, allowed_agent_ids: ['a'] }
		expect(onDeviceAllowList(device, 'a')).toBe(true)
		expect(onDeviceAllowList(device, 'b')).toBe(false)
		expect(onDeviceAllowList(undefined, 'a')).toBe(false)
	})
})

describe('failure reason', () => {
	it('names the laptop reasons apart from every other failure', () => {
		expect(deviceFailureName('device_unreachable')).toBe('device_unreachable')
		expect(deviceFailureName('device_not_allowed')).toBe('not_allowed')
		expect(deviceFailureName('device_repeated_call')).toBe('repeated_call')
		expect(deviceFailureName('weekly_limit')).toBe('other')
		expect(deviceFailureName(undefined)).toBe('other')
	})

	it('is read from either marker the proxy leaves', () => {
		expect(classifyDeviceFailure('x [maskin-device:device_unreachable] y')?.reason_code).toBe(
			'device_unreachable',
		)
		expect(classifyDeviceFailure('[maskin-device] stopped=repeated_call')?.reason_code).toBe(
			'device_repeated_call',
		)
		expect(classifyDeviceFailure('nothing here')).toBeNull()
	})
})

describe('readDeviceFakeCallCount', () => {
	it('takes the last count line, and is undefined without one', () => {
		expect(
			readDeviceFakeCallCount('[maskin-device] fake_calls=1\nmore\n[maskin-device] fake_calls=3'),
		).toBe(3)
		expect(readDeviceFakeCallCount('no count')).toBeUndefined()
	})
})

describe('laptopEventProps', () => {
	it('adds location and fake_call_count only for a laptop session', () => {
		expect(laptopEventProps({ llm_route: 'workspace_custom' }, null)).toEqual({})
		expect(laptopEventProps({ llm_location: 'your machine' }, null)).toEqual({
			location: 'your machine',
			fakeCallCount: 0,
		})
		expect(
			laptopEventProps(
				{ llm_location: 'your machine', device_fake_call_count: 2 },
				'device_unreachable',
			),
		).toEqual({ location: 'your machine', fakeCallCount: 2, failureReason: 'device_unreachable' })
	})
	it('names every failed session, other when it is not a laptop reason', () => {
		expect(laptopEventProps({}, 'weekly_limit')).toEqual({ failureReason: 'other' })
	})
})

describe('agentHoldsSendOrCredential', () => {
	function dbWith(rows: Record<string, unknown>[]): Database {
		return {
			select: () => ({
				from: () => ({ leftJoin: () => ({ where: async () => rows }) }),
			}),
		} as unknown as Database
	}
	const base = { defaultGroupLevels: null, grant: null, grantGroupLevels: null }

	it('is false for an agent with only read or draft access', async () => {
		const db = dbWith([
			{ ...base, providerMode: 'registered', defaultAgentAccess: 'read' },
			{ ...base, providerMode: 'registered', defaultAgentAccess: 'read', grant: 'draft' },
		])
		expect(await agentHoldsSendOrCredential(db, 'ws', 'a')).toBe(false)
	})
	it('is false with no integrations', async () => {
		expect(await agentHoldsSendOrCredential(dbWith([]), 'ws', 'a')).toBe(false)
	})
	it('is true for Full access on an integration', async () => {
		const db = dbWith([
			{ ...base, providerMode: 'registered', defaultAgentAccess: 'read', grant: 'read_write' },
		])
		expect(await agentHoldsSendOrCredential(db, 'ws', 'a')).toBe(true)
	})
	it('is true when a group of actions is set to Full', async () => {
		const db = dbWith([
			{
				...base,
				providerMode: 'registered',
				defaultAgentAccess: 'read',
				grant: 'read',
				grantGroupLevels: { posts: 'read_write' },
			},
		])
		expect(await agentHoldsSendOrCredential(db, 'ws', 'a')).toBe(true)
	})
	it('is true for a saved key or login the agent may use, and false when it is off', async () => {
		const keychain = { ...base, providerMode: 'byo_apikey' }
		expect(
			await agentHoldsSendOrCredential(
				dbWith([{ ...keychain, defaultAgentAccess: 'none' }]),
				'ws',
				'a',
			),
		).toBe(false)
		expect(
			await agentHoldsSendOrCredential(
				dbWith([{ ...keychain, defaultAgentAccess: 'none', grant: 'read' }]),
				'ws',
				'a',
			),
		).toBe(true)
		expect(
			await agentHoldsSendOrCredential(
				dbWith([{ ...keychain, defaultAgentAccess: 'read' }]),
				'ws',
				'a',
			),
		).toBe(true)
	})
})
