import { ACCESS_STRINGS } from '@/components/mandates/access-page'
import { MandatPage, type MandatSnapshot } from '@mandat/ui'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// jsdom has no modal dialog. The page only needs it to open and close.
beforeAll(() => {
	HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
		this.setAttribute('open', '')
	}
	HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
		this.removeAttribute('open')
		this.dispatchEvent(new Event('close'))
	}
})

const data: MandatSnapshot = {
	v: 1,
	canEdit: true,
	agents: [
		{ id: 'a1', name: 'Alma' },
		{ id: 'a2', name: 'Bo' },
	],
	things: [
		{ id: 't-slack', name: 'Slack', only: ['off', 'read', 'ask', 'do'], hasGroupLevels: false },
		{ id: 't-gmail', name: 'Gmail', only: ['off', 'read', 'ask', 'do'], hasGroupLevels: true },
	],
	grants: [
		{ agent: 'a1', thing: 't-gmail', rung: 'ask', narrowedBy: 0 },
		{ agent: 'a1', thing: 't-slack', rung: 'do', narrowedBy: 2 },
		{ agent: 'a2', thing: 't-gmail', rung: 'read', narrowedBy: 0 },
	],
	floors: [{ id: 'finance_write', name: 'Writing in the books' }],
}

describe('MandatPage', () => {
	it('lists one agent’s things A to Z with the rung word of each', () => {
		render(<MandatPage data={data} strings={ACCESS_STRINGS} onRungChange={vi.fn()} />)
		const items = screen.getAllByRole('listitem').slice(0, 2)
		expect(items[0]?.textContent).toContain('Gmail')
		expect(items[0]?.textContent).toContain('Ask')
		expect(items[1]?.textContent).toContain('Slack')
		expect(items[1]?.textContent).toContain('Do')
		expect(screen.getByText(/Rules that narrow this: 2/)).toBeTruthy()
		expect(screen.getByText('Writing in the books')).toBeTruthy()
	})

	it('shows only the picked agent’s things', () => {
		render(<MandatPage data={data} strings={ACCESS_STRINGS} onRungChange={vi.fn()} />)
		fireEvent.click(screen.getByRole('tab', { name: 'Bo' }))
		expect(screen.queryByText('Slack')).toBeNull()
		expect(screen.getByText('Gmail')).toBeTruthy()
	})

	it('sends one change for the picked rung and closes when the host says ok', async () => {
		const onRungChange = vi.fn().mockResolvedValue({ ok: true })
		render(<MandatPage data={data} strings={ACCESS_STRINGS} onRungChange={onRungChange} />)
		fireEvent.click(screen.getByRole('button', { name: /Change what Alma may do with Gmail/ }))
		fireEvent.click(screen.getByRole('radio', { name: /Read/ }))
		expect(screen.getByText(/can look at Gmail but not change anything/)).toBeTruthy()
		fireEvent.click(screen.getByRole('button', { name: 'Save' }))
		await waitFor(() => expect(onRungChange).toHaveBeenCalledTimes(1))
		expect(onRungChange.mock.calls[0]?.[0]).toMatchObject({
			agent: 'a1',
			thing: 't-gmail',
			from: 'ask',
			to: 'read',
		})
		await waitFor(() => expect(screen.getByText('Gmail is now Read.')).toBeTruthy())
	})

	it('keeps the sheet open and says so when the host refuses', async () => {
		const onRungChange = vi.fn().mockResolvedValue({ ok: false })
		render(<MandatPage data={data} strings={ACCESS_STRINGS} onRungChange={onRungChange} />)
		fireEvent.click(screen.getByRole('button', { name: /Change what Alma may do with Gmail/ }))
		fireEvent.click(screen.getByRole('radio', { name: /Off/ }))
		fireEvent.click(screen.getByRole('button', { name: 'Save' }))
		await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Nothing changed'))
	})

	it('is read only for a caller who cannot edit', () => {
		render(
			<MandatPage
				data={{ ...data, canEdit: false }}
				strings={ACCESS_STRINGS}
				onRungChange={vi.fn()}
			/>,
		)
		for (const b of screen.getAllByRole('button', { name: /Change what/ })) {
			expect((b as HTMLButtonElement).disabled).toBe(true)
		}
	})
})
