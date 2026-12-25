import { ApiError } from '@/lib/api'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

const mockList = vi.fn()
const mockRemove = vi.fn()
const mockAdd = vi.fn()
const mockToastError = vi.fn()

vi.mock('@/lib/api', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@/lib/api')>()
	return {
		...actual,
		api: {
			auth: {
				passkeys: (...a: unknown[]) => mockList(...a),
				passkeyRemove: (...a: unknown[]) => mockRemove(...a),
			},
		},
	}
})

vi.mock('@/lib/passkey-client', () => ({
	addPasskeyToAccount: (...a: unknown[]) => mockAdd(...a),
	isPasskeyCancelled: (e: unknown) => e instanceof Error && e.name === 'NotAllowedError',
	isPasskeyAlreadyOnDevice: (e: unknown) => e instanceof Error && e.name === 'InvalidStateError',
	passkeysSupported: () => true,
}))

vi.mock('sonner', () => ({
	toast: { success: vi.fn(), error: (...a: unknown[]) => mockToastError(...a) },
}))

import { PasskeysSection } from '@/components/profile/passkeys-section'

const row = (id: string, label: string | null) => ({
	id,
	label,
	created_at: '2026-12-01T10:00:00.000Z',
	last_used_at: null,
})

describe('PasskeysSection', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockList.mockResolvedValue([row('b', 'Phone'), row('a', 'Laptop'), row('c', null)])
		mockRemove.mockResolvedValue({ ok: true })
		mockAdd.mockResolvedValue({ id: 'new' })
	})

	it('lists passkeys A to Z by label, unnamed last', async () => {
		render(<PasskeysSection />, { wrapper: TestWrapper })
		await screen.findByText('Laptop')
		const names = screen.getAllByText(/^(Laptop|Phone|Passkey)$/).map((n) => n.textContent)
		expect(names).toEqual(['Laptop', 'Phone', 'Passkey'])
	})

	it('adds a passkey and reloads the list', async () => {
		render(<PasskeysSection />, { wrapper: TestWrapper })
		await screen.findByText('Laptop')
		fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }))
		await waitFor(() => expect(mockAdd).toHaveBeenCalled())
		await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2))
	})

	it('stays quiet when the person closes the device prompt', async () => {
		mockAdd.mockRejectedValue(Object.assign(new Error('cancelled'), { name: 'NotAllowedError' }))
		render(<PasskeysSection />, { wrapper: TestWrapper })
		await screen.findByText('Laptop')
		fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }))
		await waitFor(() => expect(mockAdd).toHaveBeenCalled())
		expect(mockToastError).not.toHaveBeenCalled()
	})

	it('says so when this device already has a passkey for the account', async () => {
		mockAdd.mockRejectedValue(Object.assign(new Error('x'), { name: 'InvalidStateError' }))
		render(<PasskeysSection />, { wrapper: TestWrapper })
		await screen.findByText('Laptop')
		fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }))
		await waitFor(() =>
			expect(mockToastError).toHaveBeenCalledWith(
				'This device already has a passkey for your account',
			),
		)
	})

	it('shows the server reason when the last passkey cannot go', async () => {
		mockList.mockResolvedValue([row('a', 'Laptop')])
		mockRemove.mockRejectedValue(new ApiError(409, 'Add another passkey first.'))
		render(<PasskeysSection />, { wrapper: TestWrapper })
		await screen.findByText('Laptop')
		fireEvent.click(screen.getByRole('button', { name: 'Remove passkey Laptop' }))
		await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Add another passkey first.'))
	})
})
