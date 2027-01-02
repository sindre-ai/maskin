import { describe, expect, it } from 'vitest'
import {
	AGENT_RESET_FIELDS,
	maskValues,
	pendingChangeHash,
	touchedPayloadFields,
	unstorableReason,
} from '../../lib/pending-item-changes'

const base = {
	entityType: 'agent' as const,
	entityId: 'a1',
	operation: 'update',
	payload: { description: 'New' },
	current: { description: 'Old' },
}

describe('pendingChangeHash', () => {
	it('is the same for the same change, whatever the key order', () => {
		const a = pendingChangeHash(base)
		const b = pendingChangeHash({
			...base,
			payload: { description: 'New' },
			current: { description: 'Old' },
		})
		expect(a).toBe(b)
		expect(pendingChangeHash({ ...base, payload: { b: 1, a: 2 }, current: {} })).toBe(
			pendingChangeHash({ ...base, payload: { a: 2, b: 1 }, current: {} }),
		)
	})

	it('changes when the item, the operation, the payload or a touched stored value changes', () => {
		const hash = pendingChangeHash(base)
		expect(pendingChangeHash({ ...base, entityId: 'a2' })).not.toBe(hash)
		expect(pendingChangeHash({ ...base, entityType: 'trigger' })).not.toBe(hash)
		expect(pendingChangeHash({ ...base, operation: 'reset' })).not.toBe(hash)
		expect(pendingChangeHash({ ...base, payload: { description: 'Other' } })).not.toBe(hash)
		expect(pendingChangeHash({ ...base, current: { description: 'Edited by a person' } })).not.toBe(
			hash,
		)
	})
})

describe('touchedPayloadFields', () => {
	it('lists the fields an update sends, never the lock', () => {
		expect(
			touchedPayloadFields('agent', 'update', {
				description: 'x',
				edit_locked: true,
				name: undefined,
			}),
		).toEqual(['description'])
	})

	it('names what a reset puts back', () => {
		expect(touchedPayloadFields('agent', 'reset', {})).toEqual([...AGENT_RESET_FIELDS])
	})
})

describe('touchedPayloadFields for an item or a flow', () => {
	it('names title, content, status, driver and one field per metadata key, never the lock', () => {
		expect(
			touchedPayloadFields('object', 'update', {
				title: 'T',
				append: 'more',
				status: 'done',
				driver: null,
				metadata: { priority: 'P1', edit_locked: true },
				expected_updated_at: '2026-12-01T00:00:00.000Z',
			}),
		).toEqual(['title', 'status', 'driver', 'content', 'metadata.priority'])
		expect(touchedPayloadFields('object', 'update', { replace: { find: 'a', with: 'b' } })).toEqual(
			['content'],
		)
		expect(touchedPayloadFields('object', 'update', { metadata: { edit_locked: true } })).toEqual(
			[],
		)
	})
})

describe('tool secrets in a proposal', () => {
	const stored = {
		tools: {
			mcpServers: {
				crm: {
					type: 'http',
					url: 'https://crm.example.test/mcp',
					headers: { Authorization: 's3cret' },
				},
			},
		},
	}

	it('are stored masked', () => {
		const masked = maskValues('agent', stored) as typeof stored
		expect(JSON.stringify(masked)).not.toContain('s3cret')
	})

	it('can be kept (sent back as the mask) but a new one cannot wait for approval', () => {
		const keep = {
			tools: {
				mcpServers: { crm: { ...stored.tools.mcpServers.crm, headers: { Authorization: 'x' } } },
			},
		}
		// An unchanged server keeps its secret: the stored value is restored when approved.
		expect(unstorableReason('agent', stored, stored)).toBeNull()
		// A new header value for a server that is not stored has nothing to restore from.
		expect(unstorableReason('agent', keep, { tools: { mcpServers: {} } })).toMatch(/tool secret/i)
	})

	it('leaves a trigger’s values alone', () => {
		expect(maskValues('trigger', { config: { a: 1 } })).toEqual({ config: { a: 1 } })
	})
})
