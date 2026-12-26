import '../../lib/prospekt'
import { chargeLookup } from '@prospekt/api/lookup-billing'
import { readProspectingUsage } from '@prospekt/api/prospecting-usage'
import { describe, expect, it } from 'vitest'
import { insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// The percent is read from the rows the charge writes: 0, half and full, against real rows.

const PERIOD_START_SEC = 1_700_000_000
const INCLUDED = 4

describe('readProspectingUsage (Integration)', () => {
	let seq = 0
	const nextCallId = () => `usage-${Date.now()}-${++seq}`

	async function seedWorkspace(billing: Record<string, unknown>) {
		const ws = await insertWorkspace(db, getTestActorId(), {
			enterpriseGranted: false,
			settings: {
				billing: { plan: 'pro', status: 'active', period_start: PERIOD_START_SEC, ...billing },
			},
		})
		if (!ws) throw new Error('workspace insert failed')
		return ws.id
	}

	async function lookup(workspaceId: string) {
		return chargeLookup({
			db,
			workspaceId,
			callId: nextCallId(),
			callName: 'find_firms',
			actorId: getTestActorId(),
		})
	}

	const tierBilling = { lookup_included: INCLUDED, lookup_period_start: PERIOD_START_SEC }

	it('is null for a workspace without a tier', async () => {
		const workspaceId = await seedWorkspace({ credit_balance_cents: 500 })
		expect(await readProspectingUsage(db, workspaceId, { credit_balance_cents: 500 })).toBeNull()
	})

	it('reads 0, half and full from the tier rows', async () => {
		const workspaceId = await seedWorkspace(tierBilling)
		expect(await readProspectingUsage(db, workspaceId, tierBilling)).toEqual({
			percent_used: 0,
			lookups_wait: false,
		})

		await lookup(workspaceId)
		await lookup(workspaceId)
		expect(await readProspectingUsage(db, workspaceId, tierBilling)).toEqual({
			percent_used: 50,
			lookups_wait: false,
		})

		await lookup(workspaceId)
		await lookup(workspaceId)
		expect(await readProspectingUsage(db, workspaceId, tierBilling)).toEqual({
			percent_used: 100,
			lookups_wait: true,
		})
	})

	it('does not count a retried call twice', async () => {
		const workspaceId = await seedWorkspace(tierBilling)
		const callId = nextCallId()
		const args = { db, workspaceId, callId, callName: 'find_firms', actorId: getTestActorId() }
		await chargeLookup(args)
		await chargeLookup(args)
		expect((await readProspectingUsage(db, workspaceId, tierBilling))?.percent_used).toBe(25)
	})

	it('at 100% keeps lookups going while credit pays, and counts only tier rows', async () => {
		const billing = { ...tierBilling, credit_balance_cents: 1_000 }
		const workspaceId = await seedWorkspace(billing)
		for (let i = 0; i < INCLUDED + 2; i++) await lookup(workspaceId)
		// Two lookups beyond the tier were paid from credit; they do not push the tier past 100.
		const read = await readProspectingUsage(db, workspaceId, billing)
		expect(read).toEqual({ percent_used: 100, lookups_wait: false })
	})
})
