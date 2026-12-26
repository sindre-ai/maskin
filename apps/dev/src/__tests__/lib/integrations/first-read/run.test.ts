import { beforeEach, describe, expect, it, vi } from 'vitest'

const listTools = vi.fn()
const callTool = vi.fn()
const connect = vi.fn()
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
	Client: class {
		connect = connect
		listTools = listTools
		callTool = callTool
		close = vi.fn().mockResolvedValue(undefined)
	},
}))
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
	StreamableHTTPClientTransport: class {},
}))
const readEventCount = vi.fn()
vi.mock('../../../../lib/integrations/providers/posthog/first-data-check', async (orig) => ({
	...(await orig<
		typeof import('../../../../lib/integrations/providers/posthog/first-data-check')
	>()),
	readEventCount: (...args: unknown[]) => readEventCount(...args),
}))

const { readFirst, runFirstRead } = await import('../../../../lib/integrations/first-read/run')
const { KeyRejectedError, UnreadableProjectError, POSTHOG_CHECK_MESSAGES } = await import(
	'../../../../lib/integrations/providers/posthog/first-data-check'
)

const getToken = async () => 'secret-token'
const ctx = { db: {} as never, integrationId: 'int-1', config: null, getToken }

beforeEach(() => {
	for (const m of [listTools, callTool, connect, readEventCount]) m.mockReset()
	connect.mockResolvedValue(undefined)
})

describe('readFirst: hosted tool servers', () => {
	const text = (t: string) => ({ content: [{ type: 'text', text: t }] })

	it('is rows when the read comes back with a list, with only a count kept', async () => {
		listTools.mockResolvedValue({ tools: [{ name: 'list_teams', inputSchema: {} }] })
		callTool.mockResolvedValue(text('{"teams":[{"name":"Secret"},{"name":"Team"}]}'))
		const outcome = await readFirst('linear', ctx)
		expect(outcome).toEqual({ result: 'rows', rows: 2, message: null })
		expect(JSON.stringify(outcome)).not.toContain('Secret')
		expect(callTool).toHaveBeenCalledWith(
			{ name: 'list_teams', arguments: {} },
			undefined,
			expect.anything(),
		)
	})

	it('is empty when the list is empty, with a plain sentence', async () => {
		listTools.mockResolvedValue({ tools: [{ name: 'list_teams', inputSchema: {} }] })
		callTool.mockResolvedValue(text('[]'))
		const outcome = await readFirst('linear', ctx)
		expect(outcome.result).toBe('empty')
		expect(outcome.rows).toBe(0)
		expect(outcome.message).toMatch(/Linear/)
	})

	it('is error when the tool answers with an error, and shows none of its text', async () => {
		listTools.mockResolvedValue({ tools: [{ name: 'list_teams', inputSchema: {} }] })
		callTool.mockResolvedValue({
			isError: true,
			content: [{ type: 'text', text: 'token abc123 bad' }],
		})
		const outcome = await readFirst('linear', ctx)
		expect(outcome.result).toBe('error')
		expect(outcome.message).not.toContain('abc123')
	})

	it('is error with the reconnect sentence when the vendor refuses the sign-in', async () => {
		connect.mockRejectedValue(Object.assign(new Error('boom secret-token'), { code: 401 }))
		const outcome = await readFirst('linear', ctx)
		expect(outcome.result).toBe('error')
		expect(outcome.message).toMatch(/Reconnect/)
		expect(outcome.message).not.toContain('secret-token')
	})

	it('is error when the saved sign-in cannot be loaded', async () => {
		const outcome = await readFirst('linear', {
			...ctx,
			getToken: async () => {
				throw new Error('revoked')
			},
		})
		expect(outcome.result).toBe('error')
	})

	it('is not_checked when every read needs a choice, such as a board', async () => {
		listTools.mockResolvedValue({
			tools: [{ name: 'get_board', inputSchema: { required: ['board_id'] } }],
		})
		const outcome = await readFirst('miro', ctx)
		expect(outcome.result).toBe('not_checked')
		expect(outcome.message).toMatch(/board/)
		expect(callTool).not.toHaveBeenCalled()
	})

	it('is not_checked, never rows, when the answer is prose', async () => {
		listTools.mockResolvedValue({ tools: [{ name: 'list_teams', inputSchema: {} }] })
		callTool.mockResolvedValue(text('You have some teams.'))
		expect((await readFirst('linear', ctx)).result).toBe('not_checked')
	})
})

describe('readFirst: other entries', () => {
	it('is not_checked with a reason for a tool Maskin serves itself', async () => {
		const outcome = await readFirst('slack', ctx)
		expect(outcome.result).toBe('not_checked')
		expect(outcome.message).toMatch(/Slack/)
	})

	it('keeps PostHog wording for each result', async () => {
		readEventCount.mockResolvedValueOnce(42)
		expect(await readFirst('posthog', { ...ctx, config: { project_id: '7' } })).toEqual({
			result: 'rows',
			rows: 42,
			message: null,
		})
		readEventCount.mockResolvedValueOnce(0)
		const empty = await readFirst('posthog', { ...ctx, config: { project_id: '7' } })
		expect(empty).toEqual({
			result: 'empty',
			rows: 0,
			message: POSTHOG_CHECK_MESSAGES.noEvents('7'),
		})
		readEventCount.mockRejectedValueOnce(new KeyRejectedError('x'))
		expect((await readFirst('posthog', ctx)).message).toBe(POSTHOG_CHECK_MESSAGES.keyRejected)
		readEventCount.mockRejectedValueOnce(new UnreadableProjectError('x'))
		expect((await readFirst('posthog', ctx)).message).toBe(POSTHOG_CHECK_MESSAGES.projectUnreadable)
	})

	it('reads one Deepdots topic, and reports each result', async () => {
		const ok = (body: unknown, status = 200) =>
			vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }))
		expect(
			await readFirst('deepdots', { ...ctx, fetchImpl: ok([{ topic: 'Billing' }]) as never }),
		).toEqual({ result: 'rows', rows: 1, message: null })
		expect((await readFirst('deepdots', { ...ctx, fetchImpl: ok([]) as never })).result).toBe(
			'empty',
		)
		expect((await readFirst('deepdots', { ...ctx, fetchImpl: ok({}, 401) as never })).result).toBe(
			'error',
		)
		expect((await readFirst('deepdots', { ...ctx, fetchImpl: ok({}, 500) as never })).result).toBe(
			'error',
		)
	})
})

describe('runFirstRead', () => {
	const makeDb = (config: Record<string, unknown> | null) => {
		const set = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) })
		const db = {
			select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ config }] }) }) }),
			update: () => ({ set }),
		}
		return { db: db as never, set }
	}
	const input = { integrationId: 'int-1', workspaceId: 'ws-1', actorId: 'a-1', provider: 'slack' }

	it('saves the result and sends one event with numbers and words only', async () => {
		const { db, set } = makeDb(null)
		const track = vi.fn().mockResolvedValue(undefined)
		const outcome = await runFirstRead(db, input, { getToken, track })
		expect(outcome.result).toBe('not_checked')
		expect(set).toHaveBeenCalledTimes(1)
		expect(track).toHaveBeenCalledWith({
			provider: 'slack',
			workspaceId: 'ws-1',
			actorId: 'a-1',
			integrationId: 'int-1',
			result: 'not_checked',
			rows: null,
		})
	})

	it('still sends the event and never throws when saving fails', async () => {
		const db = {
			select: () => ({
				from: () => ({
					where: () => ({
						limit: async () => {
							throw new Error('db down')
						},
					}),
				}),
			}),
		} as never
		const track = vi.fn().mockResolvedValue(undefined)
		const outcome = await runFirstRead(db, input, { track })
		expect(outcome.result).toBe('error')
		expect(track).toHaveBeenCalledWith(expect.objectContaining({ result: 'error', rows: null }))
	})
})
