// A stand-in for the formatting box in unit tests: the rich editor does not run in jsdom, so a
// plain textarea carries the same label, value and onChange shape.
import { forwardRef, useImperativeHandle } from 'react'

interface StubProps {
	ariaLabel?: string
	value: string
	readOnly?: boolean
	placeholder?: string
	onChange: (next: { markdown: string; mentionIds: string[] }) => void
}

export const RichComposerInput = forwardRef<unknown, StubProps>(function RichComposerInput(
	{ ariaLabel, value, readOnly, placeholder, onChange },
	ref,
) {
	useImperativeHandle(ref, () => ({ focus() {}, setMarkdown() {}, getMarkdown: () => value }), [
		value,
	])
	return (
		<textarea
			aria-label={ariaLabel}
			placeholder={placeholder}
			value={value}
			readOnly={readOnly}
			onChange={(e) => onChange({ markdown: e.target.value, mentionIds: [] })}
		/>
	)
})
