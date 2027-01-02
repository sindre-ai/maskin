import { ACCESS_STRINGS } from '@/components/mandates/access-page'
import { MandatPage, type MandatSnapshot, type WhoMayData, WhoMaySheet } from '@mandat/ui'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// jsdom has no modal dialog. The sheet only needs it to open and close.
beforeAll(() => {
	HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
		this.setAttribute('open', '')
	}
	HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
		this.removeAttribute('open')
		this.dispatchEvent(new Event('close'))
	}
})

const data: WhoMayData = {
	v: 1,
	canEdit: true,
	thing: { id: 't-gmail', name: 'Gmail' },
	agents: [
		{ id: 'a1', name: 'Alma' },
		{ id: 'a2', name: 'Bo' },
	],
	capabilities: [
		{
			kind: 'tool:gmail',
			label: 'All writes on Gmail',
			tiers: ['ask'],
			scopes: { audience: false, initiator: false },
			editable: true,
			rules: [],
		},
		{
			kind: 'email',
			label: 'Email',
			tiers: ['ask', 'check_then_do', 'do_and_tell'],
			scopes: { audience: true, initiator: true },
			editable: true,
			rules: [
				{
					id: 'r1',
					agentId: 'a1',
					agentName: 'Alma',
					audience: 'first_contact',
					initiator: 'agent',
					tier: 'ask',
					maxAmount: null,
					maxPerDay: 5,
					actionTypes: null,
					sentence:
						'Alma asks a person first on Email, to someone new, when another agent started the run, up to 5 a day.',
				},
			],
		},
	],
}

function open(over: Partial<WhoMayData> = {}) {
	const onSaveRule = vi.fn().mockResolvedValue({ ok: true })
	const onRemoveRule = vi.fn().mockResolvedValue({ ok: true })
	const onClose = vi.fn()
	render(
		<WhoMaySheet
			data={{ ...data, ...over }}
			strings={ACCESS_STRINGS}
			onSaveRule={onSaveRule}
			onRemoveRule={onRemoveRule}
			onClose={onClose}
		/>,
	)
	return { onSaveRule, onRemoveRule, onClose }
}

describe('WhoMaySheet', () => {
	it('shows each rule as the host’s sentence, and says plainly when a capability has none', () => {
		open()
		expect(screen.getByText(/Alma asks a person first on Email, to someone new/)).toBeTruthy()
		expect(screen.getByText('No rules. Each agent follows its rung alone.')).toBeTruthy()
	})

	it('opens a rule with its scope and caps filled in', () => {
		open()
		fireEvent.click(screen.getByRole('button', { name: 'Change' }))
		expect((screen.getByLabelText('Agent') as HTMLSelectElement).value).toBe('a1')
		expect((screen.getByLabelText('To whom') as HTMLSelectElement).value).toBe('first_contact')
		expect((screen.getByLabelText('Who started the run') as HTMLSelectElement).value).toBe('agent')
		expect((screen.getByLabelText(/Most a day/) as HTMLInputElement).value).toBe('5')
	})

	it('sends one change with the new scope and the rule it replaces', async () => {
		const { onSaveRule } = open()
		fireEvent.click(screen.getByRole('button', { name: 'Change' }))
		fireEvent.change(screen.getByLabelText('To whom'), { target: { value: 'public' } })
		fireEvent.change(screen.getByLabelText(/Most a day/), { target: { value: '3' } })
		fireEvent.click(screen.getByRole('button', { name: 'Save' }))
		await waitFor(() => expect(onSaveRule).toHaveBeenCalledTimes(1))
		expect(onSaveRule.mock.calls[0]?.[0]).toMatchObject({
			kind: 'email',
			agentId: 'a1',
			audience: 'public',
			initiator: 'agent',
			tier: 'ask',
			maxPerDay: 3,
			maxAmount: null,
			replaces: 'r1',
			via: 'who_may',
		})
	})

	it('saves the action types that are ticked, and none when nothing is ticked', async () => {
		const { onSaveRule } = open()
		fireEvent.click(screen.getByRole('button', { name: 'Change' }))
		fireEvent.click(screen.getByLabelText('Create'))
		fireEvent.click(screen.getByLabelText('Update'))
		fireEvent.click(screen.getByRole('button', { name: 'Save' }))
		await waitFor(() => expect(onSaveRule).toHaveBeenCalledTimes(1))
		expect(onSaveRule.mock.calls[0]?.[0]).toMatchObject({ actionTypes: ['create', 'update'] })
		// The sheet closes the editor after the save resolves. Reopen only once it has.
		await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull())
		fireEvent.click(screen.getByRole('button', { name: 'Change' }))
		fireEvent.click(screen.getByRole('button', { name: 'Save' }))
		await waitFor(() => expect(onSaveRule).toHaveBeenCalledTimes(2))
		expect(onSaveRule.mock.calls[1]?.[0]).toMatchObject({ actionTypes: null })
	})

	it('adds a rule for every agent with no scope', async () => {
		const { onSaveRule } = open()
		fireEvent.click(screen.getAllByRole('button', { name: 'Add a rule' })[1] as HTMLElement)
		fireEvent.change(screen.getByLabelText('What happens'), { target: { value: 'do_and_tell' } })
		fireEvent.click(screen.getByRole('button', { name: 'Save' }))
		await waitFor(() => expect(onSaveRule).toHaveBeenCalledTimes(1))
		expect(onSaveRule.mock.calls[0]?.[0]).toMatchObject({
			kind: 'email',
			agentId: null,
			audience: null,
			initiator: null,
			tier: 'do_and_tell',
			replaces: null,
		})
	})

	it('offers only Ask and no audience or starter on a tool call', () => {
		open()
		fireEvent.click(screen.getAllByRole('button', { name: 'Add a rule' })[0] as HTMLElement)
		expect(screen.queryByLabelText('To whom')).toBeNull()
		expect(screen.queryByLabelText('Who started the run')).toBeNull()
		const options = Array.from((screen.getByLabelText('What happens') as HTMLSelectElement).options)
		expect(options.map((o) => o.value)).toEqual(['ask'])
	})

	it('removes a rule through the host', async () => {
		const { onRemoveRule } = open()
		fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
		await waitFor(() => expect(onRemoveRule).toHaveBeenCalledTimes(1))
		expect(onRemoveRule.mock.calls[0]?.[0]).toMatchObject({ id: 'r1', kind: 'email' })
	})

	it('refuses a limit at zero before anything is sent', () => {
		const { onSaveRule } = open()
		fireEvent.click(screen.getByRole('button', { name: 'Change' }))
		fireEvent.change(screen.getByLabelText(/Most a day/), { target: { value: '0' } })
		expect(screen.getByRole('alert').textContent).toContain('above zero')
		expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
		expect(onSaveRule).not.toHaveBeenCalled()
	})

	it('shows a moved capability read only, with no buttons to change it', () => {
		const moved = structuredClone(data)
		const email = moved.capabilities[1]
		if (email) email.editable = false
		open(moved)
		expect(screen.queryByRole('button', { name: 'Change' })).toBeNull()
		expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
		expect(screen.getByText(/moved to the new access store/)).toBeTruthy()
	})

	it('says a viewer cannot change anything', () => {
		const viewer = structuredClone(data)
		viewer.canEdit = false
		for (const c of viewer.capabilities) c.editable = false
		open(viewer)
		expect(screen.getByText(/Only a person who is an admin or owner/)).toBeTruthy()
		expect(screen.queryByRole('button', { name: 'Add a rule' })).toBeNull()
	})
})

describe('MandatPage Who may entry', () => {
	const snapshot: MandatSnapshot = {
		v: 1,
		canEdit: true,
		agents: [{ id: 'a1', name: 'Alma' }],
		things: [{ id: 't-gmail', name: 'Gmail', only: ['off', 'ask', 'do'], hasGroupLevels: false }],
		grants: [{ agent: 'a1', thing: 't-gmail', rung: 'ask', narrowedBy: 0 }],
		floors: [],
	}

	it('gives each thing a Who may button only when the host can draw the sheet', () => {
		const onOpenWhoMay = vi.fn()
		const { rerender } = render(
			<MandatPage
				data={snapshot}
				strings={ACCESS_STRINGS}
				onRungChange={vi.fn()}
				onOpenWhoMay={onOpenWhoMay}
			/>,
		)
		fireEvent.click(screen.getByRole('button', { name: 'Who may use Gmail' }))
		expect(onOpenWhoMay).toHaveBeenCalledWith(expect.objectContaining({ id: 't-gmail' }))
		rerender(<MandatPage data={snapshot} strings={ACCESS_STRINGS} onRungChange={vi.fn()} />)
		expect(screen.queryByRole('button', { name: 'Who may use Gmail' })).toBeNull()
	})
})
