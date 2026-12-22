import { describe, expect, it } from 'vitest'
import {
	extractAnswerSources,
	messageMetadataSchema,
	messagePlanSchema,
	messageProposedEditSchema,
	messageSourcesSchema,
	proposedEditToUpdate,
	stripServerOwnedMetadata,
} from '../schemas/conversations'

const OBJECT_ID = '11111111-1111-1111-1111-111111111111'
const plan = { version: 1, steps: [{ title: 'Draft', status: 'pending' }, { title: 'Send' }] }
const edit = (field: string, after: string | number | boolean | null) => ({
	version: 1,
	object_id: OBJECT_ID,
	field,
	before: 'old',
	after,
})

describe('message plan', () => {
	it('accepts steps with an optional status', () => {
		expect(messagePlanSchema.safeParse(plan).success).toBe(true)
	})

	it('rejects an unknown version, no steps and an unknown status', () => {
		expect(messagePlanSchema.safeParse({ ...plan, version: 2 }).success).toBe(false)
		expect(messagePlanSchema.safeParse({ version: 1, steps: [] }).success).toBe(false)
		expect(
			messagePlanSchema.safeParse({ version: 1, steps: [{ title: 'x', status: 'blocked' }] })
				.success,
		).toBe(false)
	})
})

describe('message proposed edit', () => {
	it('accepts a field and a metadata key, and rejects anything else', () => {
		expect(messageProposedEditSchema.safeParse(edit('title', 'New')).success).toBe(true)
		expect(messageProposedEditSchema.safeParse(edit('metadata.cadence', 'daily')).success).toBe(
			true,
		)
		expect(messageProposedEditSchema.safeParse(edit('driver', 'x')).success).toBe(false)
		expect(messageProposedEditSchema.safeParse(edit('metadata.a.b', 'x')).success).toBe(false)
	})
})

describe('proposedEditToUpdate', () => {
	it('builds the normal object update body', () => {
		expect(proposedEditToUpdate(edit('title', 'New') as never)).toEqual({ title: 'New' })
		expect(proposedEditToUpdate(edit('status', 'done') as never)).toEqual({ status: 'done' })
		expect(proposedEditToUpdate(edit('metadata.cadence', 'daily') as never)).toEqual({
			metadata: { cadence: 'daily' },
		})
	})

	it('returns null for a non-text title, content or status', () => {
		expect(proposedEditToUpdate(edit('title', 3) as never)).toBeNull()
	})
})

describe('stripServerOwnedMetadata with plan and proposed_edit', () => {
	const metadata = { plan, proposed_edit: edit('title', 'New'), mentions: [OBJECT_ID] }

	it('drops them for a person and for an unspecified caller', () => {
		expect(stripServerOwnedMetadata(metadata, { callerType: 'human' })).toEqual({
			mentions: [OBJECT_ID],
		})
		expect(stripServerOwnedMetadata(metadata)).toEqual({ mentions: [OBJECT_ID] })
	})

	it('keeps them for an agent, but still drops the cards only the server writes', () => {
		const kept = stripServerOwnedMetadata(
			{ ...metadata, source: 'final_output' },
			{ callerType: 'agent' },
		)
		expect(kept).toEqual(metadata)
	})

	it('leaves old clients unaffected: metadata without the keys parses as before', () => {
		expect(messageMetadataSchema.parse({ mentions: [OBJECT_ID] })).toEqual({
			mentions: [OBJECT_ID],
		})
	})
})

describe('message sources', () => {
	const sources = {
		version: 1,
		items: [
			{ name: 'Tasks list, done in the last 7 days', as_of: '2026-12-05T20:16:00+01:00' },
			{ name: 'Bets list, active', as_of: '2026-12-05T19:17:00Z' },
		],
	}

	it('accepts a list of sources, each with a name and a time', () => {
		expect(messageSourcesSchema.safeParse(sources).success).toBe(true)
	})

	it('rejects an unknown version, no items, a missing time and too many items', () => {
		expect(messageSourcesSchema.safeParse({ ...sources, version: 2 }).success).toBe(false)
		expect(messageSourcesSchema.safeParse({ version: 1, items: [] }).success).toBe(false)
		expect(
			messageSourcesSchema.safeParse({ version: 1, items: [{ name: 'Tasks list' }] }).success,
		).toBe(false)
		expect(
			messageSourcesSchema.safeParse({
				version: 1,
				items: Array.from({ length: 6 }, () => sources.items[0]),
			}).success,
		).toBe(false)
	})

	it('is kept for an agent and dropped for a person', () => {
		expect(stripServerOwnedMetadata({ sources }, { callerType: 'agent' })).toEqual({ sources })
		expect(stripServerOwnedMetadata({ sources }, { callerType: 'human' })).toEqual({})
	})
})

describe('extractAnswerSources', () => {
	const sources = {
		version: 1,
		items: [{ name: 'Tasks list, done in the last 7 days', as_of: '2026-12-05T20:16:00+01:00' }],
	}
	const line = (value: unknown) => `<!--sources ${JSON.stringify(value)}-->`

	it('takes a valid last line out of the text and returns the sources', () => {
		expect(extractAnswerSources(`21 tasks.\n${line(sources)}`)).toEqual({
			text: '21 tasks.',
			sources,
		})
	})

	it('leaves text without the line exactly as it was', () => {
		expect(extractAnswerSources('Plain answer.')).toEqual({ text: 'Plain answer.', sources: null })
	})

	it('removes a broken, empty or wrong-version line and saves no sources', () => {
		for (const bad of [{ version: 1, items: [] }, { version: 2, items: sources.items }, 'x']) {
			expect(extractAnswerSources(`Answer.\n${line(bad)}`)).toEqual({
				text: 'Answer.',
				sources: null,
			})
		}
		expect(extractAnswerSources('Answer.\n<!--sources {not json-->')).toEqual({
			text: 'Answer.',
			sources: null,
		})
	})

	it('removes a last line that was cut off halfway and saves no sources', () => {
		const whole = line(sources)
		for (const cut of [whole.slice(0, 20), whole.slice(0, 45), whole.slice(0, -8)]) {
			expect(extractAnswerSources(`Answer.\n${cut}`)).toEqual({ text: 'Answer.', sources: null })
		}
	})

	it('removes a too long line and saves no sources', () => {
		const long = { version: 1, items: [{ name: 'x'.repeat(500), as_of: '2026-12-05T20:16:00Z' }] }
		expect(extractAnswerSources(`Answer.\n${line(long)}`)).toEqual({
			text: 'Answer.',
			sources: null,
		})
	})

	it('only reads the last line, not a mention in the middle', () => {
		const text = `Use ${line(sources)} to cite.\nMore text.`
		expect(extractAnswerSources(text)).toEqual({ text, sources: null })
		const second = `${line(sources)}\nMore text after it.`
		expect(extractAnswerSources(second)).toEqual({ text: second, sources: null })
	})

	it('takes the line out when a newline or spaces follow it', () => {
		for (const tail of ['\n', '\n\n', '  ', ' \t\n  ']) {
			expect(extractAnswerSources(`21 tasks.\n${line(sources)}${tail}`)).toEqual({
				text: '21 tasks.',
				sources,
			})
		}
		expect(extractAnswerSources(`${line(sources)}\n`)).toEqual({ text: '', sources })
	})

	it('still leaves a line alone when more text follows it after a blank line', () => {
		const text = `${line(sources)}\n\nMore text after it.`
		expect(extractAnswerSources(text)).toEqual({ text, sources: null })
	})

	it('leaves empty text when the line is all there was', () => {
		expect(extractAnswerSources(line(sources))).toEqual({ text: '', sources })
	})
})
