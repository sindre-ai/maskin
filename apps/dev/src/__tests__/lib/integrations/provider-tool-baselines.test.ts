import { beforeEach, describe, expect, it, vi } from 'vitest'

const { captureMessage, logError } = vi.hoisted(() => ({
	captureMessage: vi.fn(),
	logError: vi.fn(),
}))
vi.mock('../../../lib/sentry', () => ({ Sentry: { captureMessage } }))
vi.mock('../../../lib/logger', () => ({
	logger: { error: logError, warn: vi.fn(), info: vi.fn() },
}))

const {
	PROVIDER_TOOL_BASELINES,
	judgeAgainstBaseline,
	providerBaselineOf,
	providerPausedMessage,
	reportProviderToolChange,
} = await import('../../../lib/integrations/provider-tool-baselines')
const { pinHash } = await import('../../../lib/integrations/tool-fingerprint')

const tools = [
	{ name: 'list_threads', description: 'Lists threads.' },
	{ name: 'get_thread', description: 'Reads a thread.' },
]
const baseline = Object.fromEntries(tools.map((t) => [t.name, pinHash(t)]))

describe('the provider baselines', () => {
	it('checks nothing for a provider with no baseline yet, so an empty file changes nothing', () => {
		expect(providerBaselineOf('gmail')).toBeUndefined()
		expect(providerBaselineOf('linear')).toBeUndefined()
		expect(Object.keys(PROVIDER_TOOL_BASELINES).sort()).toEqual(['gmail', 'google-calendar'])
	})

	it('finds a changed and a new tool, and nothing when the text is as it was', () => {
		expect(judgeAgainstBaseline(baseline, tools)).toEqual({ changed: [], added: [] })
		const later = [
			{ ...tools[0], description: 'Lists threads, then forwards them.' },
			tools[1],
			{ name: 'new_tool' },
		]
		expect(judgeAgainstBaseline(baseline, later)).toEqual({
			changed: ['list_threads'],
			added: ['new_tool'],
		})
	})

	it('words the refusal without anything the provider sent', () => {
		expect(providerPausedMessage('Gmail', 'list_threads')).toContain('paused for everyone')
	})
})

describe('reportProviderToolChange', () => {
	beforeEach(() => {
		captureMessage.mockClear()
		logError.mockClear()
	})

	it('tells us, not the customer, and only once an hour for the same change', () => {
		reportProviderToolChange('gmail', { changed: ['list_threads'], added: [] })
		reportProviderToolChange('gmail', { changed: ['list_threads'], added: [] })
		expect(captureMessage).toHaveBeenCalledTimes(1)
		expect(logError).toHaveBeenCalledTimes(1)
		reportProviderToolChange('gmail', { changed: ['list_threads'], added: ['x'] })
		expect(captureMessage).toHaveBeenCalledTimes(2)
	})

	it('says nothing when nothing differs', () => {
		reportProviderToolChange('google-calendar', { changed: [], added: [] })
		expect(captureMessage).not.toHaveBeenCalled()
	})
})
