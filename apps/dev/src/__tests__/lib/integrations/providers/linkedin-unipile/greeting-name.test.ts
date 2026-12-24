import { describe, expect, it } from 'vitest'
import {
	greetingFirstName,
	greetingMatchesProfile,
} from '../../../../../lib/integrations/providers/linkedin-unipile/greeting-name'

describe('greetingFirstName', () => {
	it.each([
		['Hej Thomas, tak for sidst.', 'Thomas'],
		['Hi Liz,\nloved your talk', 'Liz'],
		['hej Søren!', 'Søren'],
		['  Hi Anne-Marie. Nice to meet you', 'Anne-Marie'],
		['Hej Liz', 'Liz'],
	])('reads the name in %j', (note, name) => {
		expect(greetingFirstName(note)).toBe(name)
	})

	it.each([
		'Hej',
		'Hi there, nice to meet you',
		'Hej med dig, tak for sidst',
		"Hi I'm Magnus from Maskin",
		'Hi Mary Ann, welcome',
		'Nice to meet you, Thomas',
		'Hej from the pipeline',
		'',
	])('reads no name in %j', (note) => {
		expect(greetingFirstName(note)).toBeNull()
	})
})

describe('greetingMatchesProfile', () => {
	it('matches the first name', () => {
		expect(greetingMatchesProfile('Marinus', 'Marinus Tjellesen')).toBe(true)
	})

	it('refuses a colleague name', () => {
		expect(greetingMatchesProfile('Thomas', 'Marinus Tjellesen')).toBe(false)
	})

	it('ignores case and accents', () => {
		expect(greetingMatchesProfile('Soren', 'Søren Jensen')).toBe(true)
		expect(greetingMatchesProfile('Jose', 'José García')).toBe(true)
	})

	it('accepts a name behind a title and half of a double first name', () => {
		expect(greetingMatchesProfile('Thomas', 'Dr. Thomas Hansen')).toBe(true)
		expect(greetingMatchesProfile('Anne', 'Anne-Marie Hansen')).toBe(true)
	})

	it('cannot check a profile with no name, so it does not refuse', () => {
		expect(greetingMatchesProfile('Thomas', '')).toBe(true)
	})
})
