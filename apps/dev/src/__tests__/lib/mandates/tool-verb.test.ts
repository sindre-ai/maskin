import { describe, expect, it } from 'vitest'
import {
	classifyUnplacedTool,
	firstWordOf,
	unrecognisedToolNames,
} from '../../../lib/mandates/tool-verb'

describe('firstWordOf', () => {
	it('reads snake case, kebab case, camel case and a fan-out prefix', () => {
		expect(firstWordOf('create_invoice')).toBe('create')
		expect(firstWordOf('list-contacts')).toBe('list')
		expect(firstWordOf('CreateFinanceVoucher')).toBe('create')
		expect(firstWordOf('acc__publish_post')).toBe('publish')
		expect(firstWordOf('GetContactByName')).toBe('get')
	})
})

describe('classifyUnplacedTool', () => {
	it('reads get, list, search and read as reads', () => {
		for (const name of ['get_thing', 'list_things', 'search_things', 'read_thing']) {
			expect(classifyUnplacedTool(name)).toMatchObject({ write: false, recognised: true })
		}
	})

	it('reads create, update, send and post as writes that can be undone', () => {
		for (const name of ['create_thing', 'update_thing', 'send_thing', 'post_thing']) {
			expect(classifyUnplacedTool(name)).toMatchObject({
				write: true,
				reversible: true,
				recognised: true,
			})
		}
	})

	it('reads delete and remove as writes that cannot be undone', () => {
		for (const name of ['delete_thing', 'remove_thing']) {
			expect(classifyUnplacedTool(name)).toMatchObject({ write: true, reversible: false })
		}
	})

	it('marks a destructive hint as not reversible, even on a verb that is normally reversible', () => {
		expect(classifyUnplacedTool('update_thing', { destructiveHint: true }).reversible).toBe(false)
	})

	it('counts a name it does not recognise as a write, and says so', () => {
		expect(classifyUnplacedTool('frobnicate_thing')).toMatchObject({
			write: true,
			recognised: false,
		})
	})

	it('believes a read-only hint only on an unrecognised name and only without a destructive hint', () => {
		expect(classifyUnplacedTool('frobnicate', { readOnlyHint: true }).write).toBe(false)
		expect(
			classifyUnplacedTool('frobnicate', { readOnlyHint: true, destructiveHint: true }).write,
		).toBe(true)
		// A recognised write verb is not talked into a read by a hint.
		expect(classifyUnplacedTool('delete_thing', { readOnlyHint: true }).write).toBe(true)
	})
})

describe('unrecognisedToolNames', () => {
	it('publishes the names whose first word is not recognised, sorted and without duplicates', () => {
		expect(
			unrecognisedToolNames(['get_a', 'zap_b', 'create_c', 'frob_d', 'zap_b', 'archive_e']),
		).toEqual(['archive_e', 'frob_d', 'zap_b'])
	})
})
