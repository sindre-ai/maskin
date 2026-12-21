import { describe, expect, it } from 'vitest'
import { modelRefusal } from '../../lib/agent-model-check'
import { CLAUDE_SUBSCRIPTION_MODEL, readFallbackConfig } from '../../lib/llm-routing'
import {
	DEFAULT_MODEL_TIER,
	FUNDED_DEFAULT_MODEL,
	MODEL_CATALOG,
	MODEL_TIERS,
	deviceModel,
	getCatalogModel,
	knownContextWindow,
	listRoutableModels,
	routeKindFor,
	tierModel,
	withContextWindow,
} from '../../lib/model-catalog'

describe('model catalog', () => {
	it('has unique ids', () => {
		const ids = MODEL_CATALOG.map((m) => m.id)
		expect(new Set(ids).size).toBe(ids.length)
	})

	it('backs each tier with at most one entry per route kind', () => {
		for (const tier of MODEL_TIERS) {
			for (const route of ['subscription', 'openrouter', 'device'] as const) {
				expect(
					MODEL_CATALOG.filter((m) => m.tier === tier && m.route === route).length,
				).toBeLessThan(2)
			}
		}
	})

	it('carries the fields a reviewer needs on every entry', () => {
		for (const m of MODEL_CATALOG) {
			expect(m.displayName).not.toBe('')
			expect(m.dataHandling).not.toBe('')
			expect(m.priceSource).not.toBe('')
			expect(typeof m.toolUseProven).toBe('boolean')
			expect(m.smallFastModel).not.toBe('')
		}
	})

	it('points the default tier at what each route ran before the catalog existed', () => {
		expect(tierModel(DEFAULT_MODEL_TIER, 'subscription')?.id).toBe(CLAUDE_SUBSCRIPTION_MODEL)
		expect(tierModel(DEFAULT_MODEL_TIER, 'openrouter')?.id).toBe(FUNDED_DEFAULT_MODEL)
		expect(readFallbackConfig({}).model).toBe(FUNDED_DEFAULT_MODEL)
		expect(getCatalogModel(CLAUDE_SUBSCRIPTION_MODEL)?.effort).toBe('high')
		expect(getCatalogModel(FUNDED_DEFAULT_MODEL)).toMatchObject({
			effort: 'low',
			thinkingOff: true,
		})
	})

	it('never offers an enterprise workspace a funded-route model', () => {
		expect(routeKindFor(true)).toBe('subscription')
		expect(listRoutableModels(true).every((m) => m.route === 'subscription')).toBe(true)
		expect(listRoutableModels(false).every((m) => m.route === 'openrouter')).toBe(true)
	})
})

describe('modelRefusal', () => {
	it('accepts a catalog model on the route kind the workspace can reach', () => {
		expect(
			modelRefusal({ model: 'claude-opus-5-5', enterprise: true, honouredAsTyped: false }),
		).toBeNull()
		expect(
			modelRefusal({ model: FUNDED_DEFAULT_MODEL, enterprise: false, honouredAsTyped: false }),
		).toBeNull()
	})

	it('refuses a model that is not in the catalog and lists what would work', () => {
		const message = modelRefusal({ model: 'gpt-9', enterprise: false, honouredAsTyped: false })
		expect(message).toContain('"gpt-9" is not a model Maskin offers')
		expect(message).toContain(FUNDED_DEFAULT_MODEL)
	})

	it('refuses a funded-route model in an enterprise workspace', () => {
		const message = modelRefusal({
			model: FUNDED_DEFAULT_MODEL,
			enterprise: true,
			honouredAsTyped: false,
		})
		expect(message).toContain('enterprise workspaces do not use')
		expect(message).toContain('claude-sonnet-5-5')
	})

	it('refuses a Claude model in a workspace with no subscription route', () => {
		const message = modelRefusal({
			model: 'claude-sonnet-5-5',
			enterprise: false,
			honouredAsTyped: false,
		})
		expect(message).toContain('only enterprise workspaces have')
	})

	it('lets an enterprise own-key route pass the model as typed', () => {
		expect(
			modelRefusal({ model: 'anything-the-key-serves', enterprise: true, honouredAsTyped: true }),
		).toBeNull()
	})
})

describe('withContextWindow', () => {
	it('marks DeepSeek V4 ids, with or without a provider prefix, as 1M', () => {
		expect(withContextWindow('deepseek/deepseek-v4.1-flash')).toBe(
			'deepseek/deepseek-v4.1-flash[1m]',
		)
		expect(withContextWindow('deepseek-v4-pro')).toBe('deepseek-v4-pro[1m]')
		expect(withContextWindow('DeepSeek/DeepSeek-V4-Flash')).toBe('DeepSeek/DeepSeek-V4-Flash[1m]')
	})

	it('leaves ids with no known window alone', () => {
		expect(withContextWindow('claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
		expect(withContextWindow('llama3.1:8b')).toBe('llama3.1:8b')
	})

	it('does not add the marker twice', () => {
		expect(withContextWindow('deepseek-v4-flash[1m]')).toBe('deepseek-v4-flash[1m]')
	})

	it('marks the funded default model', () => {
		expect(withContextWindow(FUNDED_DEFAULT_MODEL)).toBe(`${FUNDED_DEFAULT_MODEL}[1m]`)
	})
})

describe('laptop (device) route kind', () => {
	const laptop = MODEL_CATALOG.find((m) => m.route === 'device')

	it('has one entry, with a location, a 64k window, and not proven', () => {
		expect(MODEL_CATALOG.filter((m) => m.route === 'device')).toHaveLength(1)
		expect(laptop).toMatchObject({
			location: 'your machine',
			contextWindow: 65_536,
			toolUseProven: false,
		})
		expect(deviceModel(laptop?.id)).toBe(laptop)
		expect(deviceModel(CLAUDE_SUBSCRIPTION_MODEL)).toBeUndefined()
	})

	it('is never a tier default and never in what a workspace can pick from', () => {
		for (const tier of MODEL_TIERS) {
			expect(tierModel(tier, 'subscription')?.route).not.toBe('device')
			expect(tierModel(tier, 'openrouter')?.route).not.toBe('device')
		}
		expect(listRoutableModels(true).some((m) => m.route === 'device')).toBe(false)
		expect(listRoutableModels(false).some((m) => m.route === 'device')).toBe(false)
	})

	it('tells the session its own window, not the 1M of the DeepSeek entry', () => {
		expect(knownContextWindow(laptop?.id)).toBe(65_536)
		expect(withContextWindow(laptop?.id ?? '')).toBe(laptop?.id)
	})

	it('is accepted by name in an enterprise workspace and refused elsewhere', () => {
		expect(
			modelRefusal({ model: laptop?.id ?? '', enterprise: true, honouredAsTyped: false }),
		).toBeNull()
		expect(
			modelRefusal({ model: laptop?.id ?? '', enterprise: false, honouredAsTyped: false }),
		).toMatch(/enterprise/)
	})
})
