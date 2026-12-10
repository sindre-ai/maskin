import {
	booleanValueLabel,
	fieldLabel,
	operatorFor,
	pillValueLabel,
	pluralNoun,
	splitValues,
	toggleValue,
	valueText,
} from '@/lib/items-filter-bar'

describe('items-filter-bar', () => {
	it('reads a stored value the same in the list, the pill and the chip', () => {
		expect(valueText('manufacturing_industrial')).toBe('Manufacturing industrial')
		expect(fieldLabel('business_type')).toBe('Business type')
		expect(booleanValueLabel('true')).toBe('Yes')
		expect(booleanValueLabel('false')).toBe('No')
	})

	it('shows one value, or the first value and how many more', () => {
		expect(pillValueLabel(['retail'])).toBe('Retail')
		expect(pillValueLabel(['manufacturing_industrial', 'retail'])).toBe(
			'Manufacturing industrial +1',
		)
		expect(pillValueLabel([])).toBe('')
	})

	it('picks the operator from the values and the negate flag', () => {
		expect(operatorFor(1, false)).toBe('is')
		expect(operatorFor(2, false)).toBe('is_any_of')
		expect(operatorFor(2, true)).toBe('is_not')
	})

	it('toggles a value in a comma list and drops an emptied list', () => {
		expect(toggleValue(undefined, 'a')).toBe('a')
		expect(toggleValue('a', 'b')).toBe('a,b')
		expect(toggleValue('a,b', 'a')).toBe('b')
		expect(toggleValue('a', 'a')).toBeUndefined()
		expect(splitValues(undefined)).toEqual([])
	})

	it('pluralises a type name for the caption', () => {
		expect(pluralNoun('company')).toBe('companies')
		expect(pluralNoun('task')).toBe('tasks')
		expect(pluralNoun('day')).toBe('days')
	})
})
