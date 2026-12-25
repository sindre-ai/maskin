import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Drives the real create_file / update_file handlers registered by createMcpServer,
// with fetch stubbed so the request each one sends, and the reply it returns, can be read.
vi.mock('@modelcontextprotocol/ext-apps/server', () => ({
	registerAppTool: vi.fn(),
	registerAppResource: vi.fn(),
	RESOURCE_MIME_TYPE: 'text/html',
}))
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
	McpServer: vi.fn().mockImplementation(() => ({ registerResource: vi.fn(), connect: vi.fn() })),
	ResourceTemplate: vi.fn().mockImplementation(() => ({})),
}))
vi.mock('node:fs', () => ({
	readFileSync: vi.fn().mockReturnValue('<html>mock</html>'),
}))

const wsId = '00000000-0000-0000-0000-0000000000aa'
const fileId = '11111111-1111-1111-1111-111111111111'
const hash = 'c'.repeat(64)
const NUDGE =
	'Do not retype base64 above about 15,000 characters. Upload from the sandbox with the upload-binary-file skill instead.'

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text?: string }[] }>

describe('create_file and update_file write guard params', () => {
	const handlers: Record<string, Handler> = {}
	let tools: typeof import('../tools').tools
	let fetchMock: ReturnType<typeof vi.spyOn>
	let reply: Record<string, unknown>

	beforeEach(async () => {
		vi.clearAllMocks()
		vi.resetModules()
		reply = { id: fileId }
		const { registerAppTool } = await import('@modelcontextprotocol/ext-apps/server')
		vi.mocked(registerAppTool).mockImplementation((_server, name, _def, h) => {
			handlers[name] = h as Handler
		})
		tools = (await import('../tools')).tools
		const { createMcpServer } = await import('../server')
		createMcpServer({
			apiBaseUrl: 'http://localhost:3000',
			apiKey: 'ank_testkey',
			defaultWorkspaceId: wsId,
		})
		fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => new Response(JSON.stringify(reply)))
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	function sentBody(): Record<string, unknown> {
		return JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
	}

	async function resultOf(call: Promise<{ content: { text?: string }[] }>) {
		return JSON.parse((await call).content[0].text as string) as Record<string, unknown>
	}

	it('create_file forwards expected_size_bytes and expected_sha256', async () => {
		await handlers.create_file({
			workspace_id: wsId,
			name: 'a.bin',
			mime_type: 'application/octet-stream',
			content: 'AAAA',
			encoding: 'base64',
			expected_size_bytes: 3,
			expected_sha256: hash,
		})
		expect(sentBody()).toMatchObject({ expected_size_bytes: 3, expected_sha256: hash })
	})

	it('update_file forwards expected_size_bytes, expected_sha256 and allow_shrink', async () => {
		await handlers.update_file({
			workspace_id: wsId,
			id: fileId,
			content: 'AAAA',
			encoding: 'base64',
			expected_size_bytes: 3,
			expected_sha256: hash,
			allow_shrink: true,
		})
		expect(sentBody()).toEqual({
			content: 'AAAA',
			encoding: 'base64',
			expected_size_bytes: 3,
			expected_sha256: hash,
			allow_shrink: true,
		})
	})

	it('omits the three params from the request when they are not given', async () => {
		await handlers.update_file({ workspace_id: wsId, id: fileId, name: 'b.md' })
		expect(sentBody()).toEqual({ name: 'b.md' })
	})

	it('drops base64 content from the reply and says so', async () => {
		reply = { id: fileId, encoding: 'base64', content: 'AAAA', sizeBytes: 3, sha256: hash }
		const out = await resultOf(
			handlers.create_file({
				workspace_id: wsId,
				name: 'a.bin',
				mime_type: 'application/octet-stream',
				content: 'AAAA',
				encoding: 'base64',
			}),
		)
		expect(out).toEqual({
			id: fileId,
			encoding: 'base64',
			sizeBytes: 3,
			sha256: hash,
			content_omitted: true,
		})
	})

	it('drops base64 content from an update_file reply too', async () => {
		reply = { id: fileId, encoding: 'base64', content: 'AAAA', sizeBytes: 3, sha256: hash }
		const out = await resultOf(
			handlers.update_file({ workspace_id: wsId, id: fileId, content: 'AAAA', encoding: 'base64' }),
		)
		expect(out.content).toBeUndefined()
		expect(out.content_omitted).toBe(true)
		expect(out.sha256).toBe(hash)
	})

	it('keeps utf8 content in the reply', async () => {
		reply = { id: fileId, encoding: 'utf8', content: '# Hi', sizeBytes: 4, sha256: hash }
		const out = await resultOf(
			handlers.create_file({
				workspace_id: wsId,
				name: 'a.md',
				mime_type: 'text/markdown',
				content: '# Hi',
			}),
		)
		expect(out.content).toBe('# Hi')
		expect(out.content_omitted).toBeUndefined()
	})

	it('both tool descriptions carry the do-not-retype sentence', () => {
		expect(tools.create_file.description).toContain(NUDGE)
		expect(tools.update_file.description).toContain(NUDGE)
	})

	it('rejects a malformed expected_sha256 in both schemas', () => {
		expect(
			tools.update_file.inputSchema.safeParse({ id: fileId, content: 'x', expected_sha256: 'zz' })
				.success,
		).toBe(false)
		expect(
			tools.create_file.inputSchema.safeParse({
				name: 'a',
				mime_type: 'text/plain',
				content: 'x',
				expected_sha256: 'zz',
			}).success,
		).toBe(false)
	})
})
