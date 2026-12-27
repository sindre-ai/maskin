import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { clearRemovedDrivers } from '../lib/clear-removed-drivers'
import { createTestContext } from './setup'

/**
 * The list of code paths that write an object's owner (objects.driver), kept true. An object keeps
 * its owner until it is finished: no trigger, cascade or sweep may rewrite it. This fails when a
 * new writer appears that is not listed, so adding one is a decision with a reason, and every
 * writer here records an event that says who did it.
 *
 * A writer is `.set({ ... driver ... })` or `x.driver = ...` in server code. Creating an object
 * with its first owner (a `values({ driver })` insert) is not a rewrite and is not listed. The
 * writers that spread a request body into the update (the single PATCH in lib/object-update.ts, the
 * import in services/import-processor.ts, the undo in routes/objects.ts) are listed by hand below
 * because no pattern can see them.
 */
const devSrc = new URL('..', import.meta.url).pathname

const EXPLICIT_WRITERS: Record<string, string> = {
	'lib/clear-removed-drivers.ts':
		'Clears the owner when the owning agent is removed (agent delete, flow uninstall, flow update). Writes one driver_cleared event per object with who and why.',
	'lib/integrations/providers/slack/interactive.ts':
		'A person picks an assignee in Slack. Writes an updated event with the person as actor and source slack_interactive.',
	'routes/objects.ts':
		'Bulk update_objects: the caller sends a driver. Writes an updated event with the driver change and the caller as actor.',
}

const SPREAD_WRITERS: Record<string, string> = {
	'lib/object-update.ts':
		'PATCH /objects/{id} and update_objects: the caller sends a driver. Writes an updated event with the driver change and the caller as actor.',
	'services/import-processor.ts':
		'A person runs an import that maps a column to the owner. Writes an updated event with the driver change.',
	'routes/objects.ts (undo)':
		'A workspace admin undoes a knowledge write: restores the old owner from the event. Writes an event.',
}

function sourceFiles(dir: string): string[] {
	const out: string[] = []
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry)
		if (statSync(full).isDirectory()) {
			if (entry === '__tests__' || entry === 'node_modules') continue
			out.push(...sourceFiles(full))
		} else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) out.push(full)
	}
	return out
}

const SET_WITH_DRIVER = /\.set\(\s*\{[^}]*\bdriver\s*[:,}]/
const ASSIGN_DRIVER = /\.driver\s*=[^=]/

describe('writers of an object owner', () => {
	const found = sourceFiles(devSrc)
		.filter((file) => {
			const text = readFileSync(file, 'utf8')
			return SET_WITH_DRIVER.test(text) || ASSIGN_DRIVER.test(text)
		})
		.map((file) => relative(devSrc, file))
		.sort()

	it('lists every file that writes objects.driver and none that does not', () => {
		expect(found).toEqual(Object.keys(EXPLICIT_WRITERS).sort())
	})

	it('names the writers no pattern can see', () => {
		expect(Object.keys(SPREAD_WRITERS).length).toBeGreaterThan(0)
	})

	it('never clears an owner outside the one helper that records an event', () => {
		for (const file of sourceFiles(devSrc)) {
			const rel = relative(devSrc, file)
			if (rel === 'lib/clear-removed-drivers.ts') continue
			expect(readFileSync(file, 'utf8'), rel).not.toMatch(/\.set\(\s*\{\s*driver:\s*null/)
		}
	})
})

describe('clearRemovedDrivers', () => {
	it('records one driver_cleared event per object with who and why', async () => {
		const { db, mockResults, calls } = createTestContext()
		mockResults.update = [
			{ id: 'obj-1', workspaceId: 'ws-1', type: 'bet' },
			{ id: 'obj-2', workspaceId: 'ws-1', type: 'task' },
		]

		const cleared = await clearRemovedDrivers(db as never, {
			removedActorIds: ['agent-1'],
			byActorId: 'person-1',
			reason: 'agent_deleted',
		})

		expect(cleared).toBe(2)
		const events = calls.inserts.flat() as Array<Record<string, unknown>>
		expect(events).toHaveLength(2)
		expect(events[0]).toMatchObject({
			workspaceId: 'ws-1',
			actorId: 'person-1',
			action: 'driver_cleared',
			entityType: 'bet',
			entityId: 'obj-1',
			data: {
				changes: [{ field: 'driver', old: 'agent-1', new: null }],
				reason: 'agent_deleted',
			},
		})
	})

	it('writes nothing when the agent owned no object', async () => {
		const { db, mockResults, calls } = createTestContext()
		mockResults.update = []
		const cleared = await clearRemovedDrivers(db as never, {
			removedActorIds: ['agent-1'],
			byActorId: 'person-1',
			reason: 'flow_uninstalled',
		})
		expect(cleared).toBe(0)
		expect(calls.inserts).toHaveLength(0)
	})
})
