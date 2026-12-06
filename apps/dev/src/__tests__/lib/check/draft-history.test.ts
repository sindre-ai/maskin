import { describe, expect, it } from 'vitest'
import { type HistoryEvent, classifyDraft } from '../../../lib/check/draft-history'

const edit = (id: number, byPerson: boolean, oldText: string, newText: string): HistoryEvent => ({
	id,
	action: 'updated',
	byPerson,
	data: { changes: [{ field: 'content', old: oldText, new: newText }] },
})
const approved = (id: number, byPerson = true): HistoryEvent => ({
	id,
	action: 'approved',
	byPerson,
	data: { content_hash: 'h' },
})
const discard = (id: number, byPerson = true, to = 'discarded'): HistoryEvent => ({
	id,
	action: 'status_changed',
	byPerson,
	data: { changes: [{ field: 'status', old: 'todo', new: to }] },
})

describe('classifying a draft from its events', () => {
	it('approved with no edit is as is', () => {
		expect(classifyDraft([approved(5)], 'Hello')).toEqual({
			personVerdict: 'as_is',
			proposedText: 'Hello',
			finalText: 'Hello',
		})
	})

	it('a person edit before the approval is edited, with the text the agent proposed and the edit', () => {
		expect(classifyDraft([edit(2, true, 'Hello', 'Hi there'), approved(5)], 'Hi there')).toEqual({
			personVerdict: 'edited',
			proposedText: 'Hello',
			finalText: 'Hi there',
		})
	})

	it('an agent revision before the approval is not a person edit', () => {
		expect(classifyDraft([edit(2, false, 'v1', 'v2'), approved(5)], 'v2')).toEqual({
			personVerdict: 'as_is',
			proposedText: 'v2',
			finalText: 'v2',
		})
	})

	it('an edit after the approval does not change what was approved', () => {
		expect(
			classifyDraft([approved(3), edit(6, true, 'Hello', 'Changed later')], 'Changed later'),
		).toEqual({
			personVerdict: 'as_is',
			proposedText: 'Hello',
			finalText: 'Hello',
		})
	})

	it('an approval written by an agent is not a person answer', () => {
		expect(classifyDraft([approved(5, false)], 'Hello')).toBeNull()
	})

	it('a person moving a never-approved draft to a discard status is a rejection', () => {
		expect(classifyDraft([discard(4)], 'No')).toEqual({
			personVerdict: 'rejected',
			proposedText: 'No',
			finalText: null,
		})
		expect(classifyDraft([discard(4, false)], 'No')).toBeNull()
		expect(classifyDraft([discard(4, true, 'done')], 'No')).toBeNull()
	})

	it('a draft nobody answered is no case', () => {
		expect(classifyDraft([edit(2, false, 'a', 'b')], 'b')).toBeNull()
	})
})
