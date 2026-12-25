import { describe, expect, it } from 'vitest'
import {
	builtinLaunchEnv,
	builtinOffFromMetadata,
	builtinOn,
	normalizeBuiltinOff,
} from '../../lib/agent-builtin-tools'

describe('built-in tool switches', () => {
	it('an agent with no entry has all three on', () => {
		expect(builtinOffFromMetadata(null)).toEqual([])
		expect(builtinOffFromMetadata({})).toEqual([])
		expect(builtinOn([])).toEqual(['web_fetch', 'web_search', 'computer'])
	})

	it('reads only known names, once each, in a fixed order', () => {
		expect(
			builtinOffFromMetadata({
				builtin_tools_off: ['computer', 'bash', 'web_fetch', 'computer', 7, null],
			}),
		).toEqual(['web_fetch', 'computer'])
		expect(normalizeBuiltinOff('computer')).toEqual([])
	})

	it('builtinOn is what the agent still has', () => {
		expect(builtinOn(['web_fetch', 'computer'])).toEqual(['web_search'])
	})

	describe('the session launch env', () => {
		it('is empty when all three are on', () => {
			expect(builtinLaunchEnv(null)).toEqual({})
			expect(builtinLaunchEnv({ builtin_tools_off: [] })).toEqual({})
		})

		it('switches off web fetch and web search, one variable each', () => {
			expect(builtinLaunchEnv({ builtin_tools_off: ['web_fetch'] })).toEqual({
				MASKIN_DISABLE_WEB_FETCH: '1',
			})
			expect(builtinLaunchEnv({ builtin_tools_off: ['web_search'] })).toEqual({
				MASKIN_DISABLE_WEB_SEARCH: '1',
			})
			expect(builtinLaunchEnv({ builtin_tools_off: ['web_fetch', 'web_search'] })).toEqual({
				MASKIN_DISABLE_WEB_FETCH: '1',
				MASKIN_DISABLE_WEB_SEARCH: '1',
			})
		})

		it('says nothing about the computer, which is gated where the call arrives', () => {
			expect(builtinLaunchEnv({ builtin_tools_off: ['computer'] })).toEqual({})
		})
	})
})
