import { beforeEach, describe, expect, it, vi } from 'vitest'

const { probe, fill } = vi.hoisted(() => ({ probe: vi.fn(), fill: vi.fn() }))

vi.mock('../../../lib/integrations/mcp-probe', () => ({ probeMcpToolsWithHeaders: probe }))
vi.mock('../../../lib/integrations/custom-mcp-keychain', () => ({
	fillKeychainReferences: fill,
}))

const { captureToolBaseline } = await import('../../../lib/integrations/tool-baseline')

const db = {} as never
const input = (server: Record<string, unknown>) => ({
	workspaceId: 'w',
	callerId: 'u',
	label: 'Books',
	server: server as never,
})
const HTTP = { type: 'http', url: 'https://tools.example.com/mcp', headers: { 'X-Key': 'k' } }

describe('captureToolBaseline', () => {
	beforeEach(() => {
		probe.mockReset()
		fill.mockReset()
		fill.mockImplementation(async (_db, _ctx, headers) => headers)
	})

	it("probes with the server's own saved headers and returns the hash of each tool", async () => {
		probe.mockResolvedValue({
			ok: true,
			tools: [
				{ name: 'get_a', fingerprint: 'a'.repeat(64) },
				{ name: 'update_b', fingerprint: 'b'.repeat(64) },
			],
		})
		const out = await captureToolBaseline(db, input(HTTP))
		expect(out).toEqual({ get_a: 'a'.repeat(64), update_b: 'b'.repeat(64) })
		expect(probe).toHaveBeenCalledWith('https://tools.example.com/mcp', { 'X-Key': 'k' }, undefined)
	})

	it('hands the caller timeout to the probe, so a save can cap it', async () => {
		probe.mockResolvedValue({ ok: true, tools: [{ name: 'get_a', fingerprint: 'a'.repeat(64) }] })
		await captureToolBaseline(db, { ...input(HTTP), timeoutMs: 5000 })
		expect(probe).toHaveBeenCalledWith('https://tools.example.com/mcp', { 'X-Key': 'k' }, 5000)
	})

	it('drops a header that still holds a placeholder', async () => {
		fill.mockResolvedValue({ 'X-Key': 'k', 'X-Other': '${SOMETHING}' })
		probe.mockResolvedValue({ ok: true, tools: [{ name: 'get_a', fingerprint: 'a'.repeat(64) }] })
		await captureToolBaseline(db, input(HTTP))
		expect(probe).toHaveBeenCalledWith('https://tools.example.com/mcp', { 'X-Key': 'k' }, undefined)
	})

	it('returns nothing, without throwing, when the probe fails', async () => {
		probe.mockResolvedValue({ ok: false, reason: 'unreachable', message: 'no' })
		expect(await captureToolBaseline(db, input(HTTP))).toBeUndefined()
	})

	it('returns nothing, without throwing, when a saved credential cannot be filled', async () => {
		fill.mockRejectedValue(new Error('no credential'))
		expect(await captureToolBaseline(db, input(HTTP))).toBeUndefined()
		expect(probe).not.toHaveBeenCalled()
	})

	it('does not probe a server the gateway cannot reach', async () => {
		expect(await captureToolBaseline(db, input({ type: 'stdio', command: 'npx' }))).toBeUndefined()
		expect(
			await captureToolBaseline(db, input({ type: 'http', url: 'https://10.0.0.1/mcp' })),
		).toBeUndefined()
		expect(probe).not.toHaveBeenCalled()
	})
})
