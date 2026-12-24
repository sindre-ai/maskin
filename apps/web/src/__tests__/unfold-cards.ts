import { fireEvent, screen } from '@testing-library/react'

/** A link card starts as one folded row. Open every folded card on screen to test what is inside. */
export function unfoldCards(): void {
	for (const row of screen.queryAllByRole('button', { name: /^Unfold card/ })) fireEvent.click(row)
}
