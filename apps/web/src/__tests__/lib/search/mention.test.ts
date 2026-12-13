import {
	MAX_MENU_ROWS,
	findMention,
	matchParticipants,
	matchTypes,
	mentionRows,
	menuRows,
	pickParticipant,
	pickTypes,
} from '@/lib/search/mention'
import { EMPTY_PARTS, addPill, removePill } from '@/lib/search/parts'
import { type ParticipantOption, buildVocabulary } from '@/lib/search/vocabulary'
import { describe, expect, it } from 'vitest'

const opt = (id: string, name: string, type: 'human' | 'agent' = 'agent'): ParticipantOption => ({
	id,
	name,
	type,
})
const PM = opt('00000000-0000-4000-8000-0000000000a1', 'Product Marketing')
const DEV = opt('00000000-0000-4000-8000-0000000000a2', 'Developer')
const MAYA = opt('00000000-0000-4000-8000-0000000000a3', 'Maya Lindqvist', 'human')
const OPTIONS = [PM, DEV, MAYA]

describe('findMention', () => {
	it('finds an @ that starts a word, with everything typed after it', () => {
		expect(findMention('@prod')).toEqual({ start: 0, query: 'prod' })
		expect(findMention('chats @product marketing')).toEqual({
			start: 6,
			query: 'product marketing',
		})
		expect(findMention('@')).toEqual({ start: 0, query: '' })
	})

	it('ignores an @ inside a word, such as an email address', () => {
		expect(findMention('hans@acme.com')).toBeNull()
		expect(findMention('plain words')).toBeNull()
	})

	it('uses the last @', () => {
		expect(findMention('@dev then @maya')).toEqual({ start: 10, query: 'maya' })
	})
})

describe('matchParticipants', () => {
	it('matches the start of the name or of any word in it, names that start with the query first', () => {
		const rows = matchParticipants(OPTIONS, 'ma', [])
		expect(rows.map((r) => r.name)).toEqual(['Maya Lindqvist', 'Product Marketing'])
		expect(matchParticipants(OPTIONS, 'arket', [])).toEqual([])
	})

	it('reads a name with a space and ignores case and a trailing space', () => {
		expect(matchParticipants(OPTIONS, 'PRODUCT mark ', []).map((r) => r.id)).toEqual([PM.id])
	})

	it('shows everyone for a bare @, minus the ones already picked', () => {
		expect(matchParticipants(OPTIONS, '', [DEV.id]).map((r) => r.name)).toEqual([
			'Maya Lindqvist',
			'Product Marketing',
		])
	})

	it('offers nobody once the cap is reached, and never more than the menu holds', () => {
		expect(matchParticipants(OPTIONS, '', ['a', 'b', 'c', 'd', 'e'])).toEqual([])
		const many = Array.from({ length: 20 }, (_, i) => opt(`id-${i}`, `Agent ${i}`))
		expect(matchParticipants(many, '', [])).toHaveLength(MAX_MENU_ROWS)
	})
})

describe('mentionRows', () => {
	it('is empty when nobody matches, so the @word stays plain text', () => {
		expect(mentionRows({ ...EMPTY_PARTS, text: '@zzz' }, OPTIONS)).toEqual([])
		expect(mentionRows({ ...EMPTY_PARTS, text: 'no at sign' }, OPTIONS)).toEqual([])
	})

	it('leaves out an actor that already has a pill', () => {
		const parts = addPill(
			{ ...EMPTY_PARTS, text: '@product' },
			{ kind: 'participant', value: PM.id },
		)
		expect(mentionRows(parts, OPTIONS)).toEqual([])
	})
})

describe('pickParticipant', () => {
	it('takes the @word out of the text and adds a participant pill', () => {
		const parts = pickParticipant({ ...EMPTY_PARTS, text: 'pricing @product mark' }, PM.id)
		expect(parts.text).toBe('pricing ')
		expect(parts.pills).toEqual([{ kind: 'participant', value: PM.id }])
	})

	it('does nothing when there is no @word', () => {
		const parts = { ...EMPTY_PARTS, text: 'pricing' }
		expect(pickParticipant(parts, PM.id)).toBe(parts)
	})

	it('removing the pill only drops the filter: no word comes back, so the menu stays shut', () => {
		const picked = pickParticipant({ ...EMPTY_PARTS, text: '@dev' }, DEV.id)
		const removed = removePill(picked, 0)
		expect(removed.pills).toEqual([])
		expect(removed.text).toBe('')
	})
})

const VOCAB = buildVocabulary([
	{ key: 'bet', label: 'Bet' },
	{ key: 'task', label: 'Task' },
	{ key: 'insight', label: 'Insight' },
])
const at = (text: string) => ({ ...EMPTY_PARTS, text })

describe('matchTypes', () => {
	it('lists the scopes for a bare @ and keeps item types out until letters start them', () => {
		const labels = matchTypes(VOCAB, '', at('@')).map((o) => o.label)
		expect(labels).toEqual(['Chats', 'Flows', 'Agents', 'People', 'Items', 'Automations', 'Files'])
	})

	it('filters by the start of a word in the name or the alias', () => {
		expect(matchTypes(VOCAB, 'ch', at('@ch')).map((o) => o.label)).toEqual(['Chats'])
		expect(matchTypes(VOCAB, 'be', at('@be')).map((o) => o.label)).toEqual(['Bets'])
		expect(matchTypes(VOCAB, 'i', at('@i')).map((o) => o.label)).toEqual([
			'Items',
			'Images',
			'Insights',
		])
		expect(matchTypes(VOCAB, 'p', at('@p')).map((o) => o.label)).toEqual([
			'People',
			'Pages',
			'Documents',
		])
		expect(matchTypes(VOCAB, 'xy', at('@xy'))).toEqual([])
	})

	it('offers Files at once and the kinds of file only once letters start them', () => {
		expect(matchTypes(VOCAB, '', at('@')).map((o) => o.alias)).toContain('@file')
		expect(matchTypes(VOCAB, '', at('@')).map((o) => o.label)).not.toContain('Images')
		expect(matchTypes(VOCAB, 'im', at('@im')).map((o) => o.label)).toEqual(['Images'])
		expect(matchTypes(VOCAB, 'html', at('@html')).map((o) => o.label)).toEqual(['Pages'])
		expect(matchTypes(VOCAB, 'pdf', at('@pdf')).map((o) => o.label)).toEqual(['Documents'])
	})

	it('picks Files as one pill that stands for every kind, and a kind as its own pill', () => {
		const file = matchTypes(VOCAB, 'file', at('@file'))[0]
		expect(file?.keys).toEqual(['file'])
		const image = matchTypes(VOCAB, 'im', at('@im'))[0]
		expect(image?.keys).toEqual(['file_image'])
	})

	it('leaves out a type that already has a pill', () => {
		const parts = addPill(at('@'), { kind: 'type', value: 'chat' })
		expect(matchTypes(VOCAB, '', parts).map((o) => o.label)).not.toContain('Chats')
	})

	it('has no Items row in a workspace without bets, tasks or insights', () => {
		expect(matchTypes(buildVocabulary([]), '', at('@')).map((o) => o.label)).not.toContain('Items')
	})
})

describe('menuRows', () => {
	it('is null without an @word and has both sections, possibly empty, with one', () => {
		expect(menuRows(at('plain'), VOCAB, OPTIONS)).toBeNull()
		const rows = menuRows(at('@zzz'), VOCAB, OPTIONS)
		expect(rows).toEqual({ query: 'zzz', types: [], people: [] })
	})
})

describe('pickTypes', () => {
	it('takes the @word out of the text and adds one type pill per key', () => {
		const parts = pickTypes(at('pricing @i'), ['bet', 'task'])
		expect(parts.text).toBe('pricing ')
		expect(parts.pills).toEqual([
			{ kind: 'type', value: 'bet' },
			{ kind: 'type', value: 'task' },
		])
	})
})
