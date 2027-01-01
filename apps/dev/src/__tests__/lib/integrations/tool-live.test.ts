import { beforeEach, describe, expect, it, vi } from 'vitest'

const { probe } = vi.hoisted(() => ({ probe: vi.fn() }))
vi.mock('../../../lib/integrations/mcp-probe', () => ({ probeMcpToolsWithHeaders: probe }))

const { clearLiveToolCache, liveToolDefinitions } = await import(
	'../../../lib/integrations/tool-live'
)

const target = async () => ({ url: 'https://books.example.com/mcp', headers: { 'X-Key': 'k' } })
const listing = {
	ok: true,
	tools: [{ name: 'get_a', definition: { name: 'get_a', description: 'A' } }],
}

describe('liveToolDefinitions', () => {
	beforeEach(() => {
		probe.mockReset()
		clearLiveToolCache()
	})

	it('asks the server with its own headers and returns the definitions as it sent them', async () => {
		probe.mockResolvedValue(listing)
		expect(await liveToolDefinitions('k', target)).toEqual([{ name: 'get_a', description: 'A' }])
		expect(probe).toHaveBeenCalledWith('https://books.example.com/mcp', { 'X-Key': 'k' }, 5000)
	})

	it('asks once for a burst of calls, and again after a minute', async () => {
		probe.mockResolvedValue(listing)
		let now = 1_000
		await Promise.all([1, 2, 3].map(() => liveToolDefinitions('k', target, () => now)))
		await liveToolDefinitions('k', target, () => now)
		expect(probe).toHaveBeenCalledTimes(1)
		now += 61_000
		await liveToolDefinitions('k', target, () => now)
		expect(probe).toHaveBeenCalledTimes(2)
	})

	it('returns null, and keeps nothing, when the server cannot be read', async () => {
		probe.mockResolvedValueOnce({ ok: false, reason: 'unreachable', message: 'no' })
		expect(await liveToolDefinitions('k', target)).toBeNull()
		probe.mockResolvedValueOnce(listing)
		expect(await liveToolDefinitions('k', target)).not.toBeNull()
		probe.mockRejectedValueOnce(new Error('boom'))
		clearLiveToolCache()
		expect(await liveToolDefinitions('k', target)).toBeNull()
	})
})
