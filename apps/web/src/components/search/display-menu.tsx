import { st } from '@/lib/search/t'
import type { SearchSort, UpdatedFilter } from '@/lib/search/url-state'
import { useTranslation } from 'react-i18next'
import { RadioFilter } from './search-chips'

// Called while rendering, so the labels follow the language.
export function sortOptions(): Array<{ value: SearchSort; label: string }> {
	return [
		{ value: 'rel', label: st('sort.rel') },
		{ value: 'recent', label: st('sort.recent') },
		{ value: 'az', label: st('sort.az') },
	]
}

export function updatedOptions(): Array<{ value: UpdatedFilter; label: string }> {
	return [
		{ value: '', label: st('updated.any') },
		{ value: 'day', label: st('updated.day') },
		{ value: 'week', label: st('updated.week') },
		{ value: 'month', label: st('updated.month') },
	]
}

// Radix radio items cannot hold an empty value, so "no Updated window" is this word in the menu.
const ANY_TIME = 'any'

/** The Updated pill: a window on how recently a row changed. */
export function UpdatedPill({
	value,
	onChange,
}: {
	value: UpdatedFilter
	onChange: (value: UpdatedFilter) => void
}) {
	const { t } = useTranslation('search')
	const all = updatedOptions()
	const options = all.map((o) => ({ ...o, value: o.value || ANY_TIME }))
	const label = all.find((o) => o.value === value)?.label ?? t('updated.any')
	return (
		<RadioFilter
			name={t('updated.name')}
			value={value || ANY_TIME}
			options={options}
			onChange={(next) => onChange(next === ANY_TIME ? '' : (next as UpdatedFilter))}
			summary={value === '' ? t('updated.name') : t('updated.summary', { label })}
			active={value !== ''}
		/>
	)
}

/** The Sort pill, at the right end of the filter row. */
export function SortPill({
	value,
	onChange,
}: {
	value: SearchSort
	onChange: (value: SearchSort) => void
}) {
	const { t } = useTranslation('search')
	const options = sortOptions()
	const label = options.find((o) => o.value === value)?.label ?? t('sort.rel')
	return (
		<RadioFilter
			name={t('sort.name')}
			value={value}
			options={options}
			onChange={onChange}
			summary={t('sort.summary', { label })}
			active={value !== 'rel'}
			className="ml-auto"
		/>
	)
}
