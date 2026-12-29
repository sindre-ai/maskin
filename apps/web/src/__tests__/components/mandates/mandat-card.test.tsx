import { MandatCard, type MandatHold } from '@mandat/ui'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const strings = {
	'card.wants': '{agent} wants to use {tool}',
	'card.approve': 'Approve',
	'card.reject': 'Reject',
	'card.auto': 'Approve and let {agent} do this alone',
	'card.done.approve': 'Approved',
	'card.done.reject': 'Rejected',
	'error.save': 'Could not save. Try again.',
}

const hold: MandatHold = {
	id: '4711',
	agent: 'a1',
	tool: 'linear__create_issue',
	text: 'Create an issue called Fix login',
	at: '2026-12-24T09:00:00.000Z',
}

const renderCard = (onAnswer = vi.fn().mockResolvedValue({ ok: true }), canEdit = true) =>
	render(
		<MandatCard
			hold={hold}
			agentName="Alma"
			strings={strings}
			canEdit={canEdit}
			onAnswer={onAnswer}
		/>,
	)

describe('MandatCard', () => {
	it('shows the card in the host’s words, with no network call of its own', () => {
		const fetchSpy = vi.spyOn(globalThis, 'fetch')
		renderCard()
		expect(
			screen.getByRole('heading', { name: 'Alma wants to use linear__create_issue' }),
		).toBeTruthy()
		expect(screen.getByText('Create an issue called Fix login')).toBeTruthy()
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	it('sends one answer with a request id and says so when the host says ok', async () => {
		const onAnswer = vi.fn().mockResolvedValue({ ok: true })
		renderCard(onAnswer)
		fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
		await waitFor(() => expect(screen.getByText('Approved')).toBeTruthy())
		expect(onAnswer).toHaveBeenCalledOnce()
		expect(onAnswer.mock.calls[0]?.[0]).toMatchObject({ hold: '4711', answer: 'approve' })
		expect(onAnswer.mock.calls[0]?.[0].requestId).toMatch(/^[0-9a-f-]{36}$/)
		expect(onAnswer.mock.calls[0]?.[0].makeAutomatic).toBeUndefined()
	})

	it('asks to make the call automatic only on its own button', async () => {
		const onAnswer = vi.fn().mockResolvedValue({ ok: true })
		renderCard(onAnswer)
		fireEvent.click(screen.getByRole('button', { name: 'Approve and let Alma do this alone' }))
		await waitFor(() => expect(onAnswer).toHaveBeenCalledOnce())
		expect(onAnswer.mock.calls[0]?.[0]).toMatchObject({
			answer: 'approve',
			makeAutomatic: { to: 'tell' },
		})
	})

	it('keeps the buttons and shows the error when the host refuses', async () => {
		renderCard(vi.fn().mockResolvedValue({ ok: false }))
		fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
		await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not save'))
		expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy()
	})

	it('is read only when the person may not answer', () => {
		renderCard(vi.fn(), false)
		expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(
			true,
		)
	})
})
