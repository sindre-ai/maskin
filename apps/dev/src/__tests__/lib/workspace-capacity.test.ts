import { flowLimitState } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import {
	computeEffectiveTier,
	ownershipCapForTier,
	resolvePlanTier,
	seatCapForPlan,
	seatCapForWorkspace,
} from '../../lib/workspace-capacity'

describe('seatCapForPlan / ownershipCapForTier', () => {
	// Literal cap table assertions — mirrors the verify-billing-cap-literals.mjs
	// pinning pattern already used for token caps, so a future bump to these
	// numbers is a deliberate, visible change rather than a silent drift.
	it.each([
		['trial', 3],
		['starter', 5],
		['standard', 5],
		['pro', 5],
		['team', 25],
		['ultra', 25],
		['enterprise', null],
	] as const)('seatCapForPlan(%s) === %s', (plan, expected) => {
		expect(seatCapForPlan(plan)).toBe(expected)
	})

	it.each([
		['trial', 1],
		['starter', 5],
		['standard', 5],
		['pro', 5],
		['team', 25],
		['ultra', 25],
		['enterprise', null],
	] as const)('ownershipCapForTier(%s) === %s', (tier, expected) => {
		expect(ownershipCapForTier(tier)).toBe(expected)
	})
})

describe('seatCapForWorkspace', () => {
	it('caps Free (trial) at 3 humans, whatever seats say', () => {
		expect(seatCapForWorkspace({})).toEqual({ plan: 'trial', cap: 3 })
		expect(seatCapForWorkspace({ billing: { plan: 'trial', seats: 10 } })).toEqual({
			plan: 'trial',
			cap: 3,
		})
	})

	it('follows the seats paid on starter, standard, pro and ultra', () => {
		for (const plan of ['starter', 'standard', 'pro', 'ultra'] as const) {
			expect(seatCapForWorkspace({ billing: { plan, seats: 7 } })).toEqual({
				plan,
				cap: 7,
			})
		}
	})

	it('falls back to the static cap when a paid workspace has no seats (legacy payer)', () => {
		expect(seatCapForWorkspace({ billing: { plan: 'starter' } })).toEqual({
			plan: 'starter',
			cap: 5,
		})
		expect(seatCapForWorkspace({ billing: { plan: 'standard' } })).toEqual({
			plan: 'standard',
			cap: 5,
		})
		expect(seatCapForWorkspace({ billing: { plan: 'pro' } })).toEqual({ plan: 'pro', cap: 5 })
		expect(seatCapForWorkspace({ billing: { plan: 'ultra' } })).toEqual({ plan: 'ultra', cap: 25 })
	})

	it('ignores a malformed seats value and uses the static cap', () => {
		for (const seats of [0, -1, 1.5]) {
			expect(seatCapForWorkspace({ billing: { plan: 'pro', seats } })).toEqual({
				plan: 'pro',
				cap: 5,
			})
		}
	})

	it('keeps team at 25 and enterprise unlimited', () => {
		expect(seatCapForWorkspace({ billing: { plan: 'team' } })).toEqual({ plan: 'team', cap: 25 })
		expect(seatCapForWorkspace({ billing: { plan: 'enterprise' } })).toEqual({
			plan: 'enterprise',
			cap: null,
		})
	})
})

describe('resolvePlanTier', () => {
	it('defaults to trial when settings has no billing key', () => {
		expect(resolvePlanTier({})).toBe('trial')
		expect(resolvePlanTier(null)).toBe('trial')
		expect(resolvePlanTier(undefined)).toBe('trial')
	})

	it('reads the plan from settings.billing.plan', () => {
		expect(resolvePlanTier({ billing: { plan: 'pro' } })).toBe('pro')
		expect(resolvePlanTier({ billing: { plan: 'team' } })).toBe('team')
		expect(resolvePlanTier({ billing: { plan: 'starter' } })).toBe('starter')
		expect(resolvePlanTier({ billing: { plan: 'standard' } })).toBe('standard')
		expect(resolvePlanTier({ billing: { plan: 'ultra' } })).toBe('ultra')
		expect(resolvePlanTier({ billing: { plan: 'enterprise' } })).toBe('enterprise')
	})

	it('falls back to trial on malformed settings', () => {
		expect(resolvePlanTier({ billing: { plan: 'not-a-real-plan' } })).toBe('trial')
		expect(resolvePlanTier('not an object')).toBe('trial')
	})
})

describe('computeEffectiveTier', () => {
	it('returns the candidate plan when the actor owns nothing yet', () => {
		expect(computeEffectiveTier([], 'trial')).toBe('trial')
		expect(computeEffectiveTier([], 'pro')).toBe('pro')
	})

	it('returns the MAX tier across owned workspaces, not the candidate alone', () => {
		expect(computeEffectiveTier(['trial'], 'trial')).toBe('trial')
		expect(computeEffectiveTier(['pro'], 'trial')).toBe('pro')
		expect(computeEffectiveTier(['team', 'pro', 'pro'], 'trial')).toBe('team')
	})

	it('governs total owned-workspace count via a single MAX tier, not per-tier buckets', () => {
		// An actor owning 1 team + 24 pro workspaces (25 total) is at the team
		// cap (25) regardless of what tier a NEW claim would be at — a trial
		// candidate does not get its own separate 1-workspace allowance.
		const owned = ['team', ...Array(24).fill('pro')] as const
		const tier = computeEffectiveTier([...owned], 'trial')
		expect(tier).toBe('team')
		expect(ownershipCapForTier(tier)).toBe(25)
	})

	it('enterprise anywhere in the owned set dominates (unlimited effective tier)', () => {
		expect(computeEffectiveTier(['enterprise', 'trial'], 'trial')).toBe('enterprise')
		expect(ownershipCapForTier('enterprise')).toBeNull()
	})
})

describe('flowLimitState', () => {
	it('blocks Free at 3 flows with no warning', () => {
		expect(flowLimitState('trial', 2)).toEqual({ cap: 3, blocked: false, warn: false })
		expect(flowLimitState('trial', 3)).toEqual({ cap: 3, blocked: true, warn: false })
	})

	it('warns Starter at 3 flows and blocks the 4th', () => {
		expect(flowLimitState('starter', 2)).toEqual({ cap: 3, blocked: false, warn: false })
		expect(flowLimitState('starter', 3)).toEqual({ cap: 3, blocked: true, warn: true })
	})

	it.each(['standard', 'pro', 'team', 'ultra', 'enterprise'] as const)(
		'never limits %s',
		(plan) => {
			expect(flowLimitState(plan, 500)).toEqual({ cap: null, blocked: false, warn: false })
		},
	)

	it('never limits an enterprise-granted workspace', () => {
		expect(flowLimitState('trial', 500, true).blocked).toBe(false)
	})
})
