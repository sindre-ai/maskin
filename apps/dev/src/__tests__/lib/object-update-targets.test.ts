import type { Transaction } from '@maskin/db'
import { describe, expect, it } from 'vitest'
import {
	TargetRowsDroppedError,
	applyObjectUpdate,
	droppedTargetLabels,
} from '../../lib/object-update'

const row = (label: string, source = 'Week of 23 Nov: 2 of 26 commitment-days kept') => ({
	label,
	source,
	actual: 2,
	target: 26,
})

describe('droppedTargetLabels', () => {
	it('names the stored rows a new list leaves out', () => {
		expect(droppedTargetLabels([row('Cadence'), row('Routing')], [row('Cadence')])).toEqual([
			'Routing',
		])
	})

	it('drops nothing when every stored row is sent again', () => {
		expect(
			droppedTargetLabels([row('Cadence'), row('Routing')], [row('Routing'), row('Cadence')]),
		).toEqual([])
	})

	it('lets an empty list clear the targets', () => {
		expect(droppedTargetLabels([row('Cadence')], [])).toEqual([])
		expect(droppedTargetLabels([row('Cadence')], null)).toEqual([])
	})

	it('drops nothing when no rows are stored', () => {
		expect(droppedTargetLabels(undefined, [row('Cadence')])).toEqual([])
	})
})

describe('applyObjectUpdate on a flow with targets', () => {
	function fakeTx(current: Record<string, unknown>) {
		let wrote = false
		const chain = {
			from: () => chain,
			where: () => chain,
			for: () => chain,
			limit: async () => [current],
		}
		const tx = {
			select: () => chain,
			update: () => {
				wrote = true
				throw new Error('update must not run')
			},
		}
		return { tx: tx as unknown as Transaction, wrote: () => wrote }
	}

	it('refuses an update that sends one target and names the ones it would drop', async () => {
		const { tx, wrote } = fakeTx({
			id: 'loop-1',
			type: 'loop',
			status: 'live',
			workspaceId: 'ws-1',
			content: null,
			metadata: { targets: [row('Cadence'), row('Routing'), row('Coverage')] },
		})
		const err = await applyObjectUpdate(tx, {
			id: 'loop-1',
			actorId: 'actor-1',
			body: {
				metadata: { targets: [row('Cadence', 'Read 30 Nov, 3 of 4, confirmed by the owner')] },
			},
		}).catch((e) => e)
		expect(err).toBeInstanceOf(TargetRowsDroppedError)
		expect(err.message).toContain('"Routing", "Coverage"')
		expect(err.message).toContain('Nothing was written')
		expect(wrote()).toBe(false)
	})
})
