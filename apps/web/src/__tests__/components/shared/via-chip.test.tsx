import { ViaChip } from '@/components/shared/via-chip'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const { flag } = vi.hoisted(() => ({ flag: { on: true } }))
vi.mock('@/hooks/use-feature-flag', () => ({ useFeatureFlag: () => flag.on }))

describe('ViaChip', () => {
	it('shows "via Claude" for a stored tool key', () => {
		flag.on = true
		render(<ViaChip via="claude_ai" />)
		expect(screen.getByTestId('via-chip').textContent).toBe('via Claude')
	})

	it('shows nothing without a stored tool, so web and agent writes carry no mark', () => {
		flag.on = true
		render(<ViaChip via={undefined} />)
		expect(screen.queryByTestId('via-chip')).toBeNull()
	})

	it('shows nothing for a value that is not a known tool', () => {
		flag.on = true
		render(<ViaChip via="<b>x</b>" />)
		expect(screen.queryByTestId('via-chip')).toBeNull()
	})

	it('shows nothing while the flag is off', () => {
		flag.on = false
		render(<ViaChip via="claude_ai" />)
		expect(screen.queryByTestId('via-chip')).toBeNull()
	})
})
