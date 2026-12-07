import { TriggerForm } from '@/components/triggers/trigger-form'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { buildTriggerResponse, buildWorkspaceWithRole } from '../../factories'
import { TestWrapper } from '../../setup'

const { useAutoSave, useEntityEvents } = vi.hoisted(() => {
	const useAutoSave = vi.fn()
	const useEntityEvents = vi.fn()
	return { useAutoSave, useEntityEvents }
})

vi.mock('@/hooks/use-auto-save', () => ({
	useAutoSave: (args: unknown) => useAutoSave(args),
}))

vi.mock('@/hooks/use-enabled-modules', () => ({
	useEnabledModules: () => ['work'],
}))

vi.mock('@/hooks/use-integrations', () => ({
	useIntegrations: () => ({ data: [] }),
	useProviders: () => ({ data: [] }),
}))

vi.mock('@/hooks/use-custom-extensions', () => ({
	useCustomExtensions: () => [],
}))

vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({
		data: [
			{ id: 'agent-1', name: 'Scout', type: 'agent' },
			{ id: 'human-1', name: 'Magnus', type: 'human' },
		],
	}),
}))

vi.mock('@/hooks/use-sessions', () => ({
	useWorkspaceSessions: () => ({ data: [] }),
}))

vi.mock('@/hooks/use-events', () => ({
	useEntityEvents: (...args: unknown[]) => useEntityEvents(...args),
}))

vi.mock('@tanstack/react-router', () => ({
	useNavigate: () => vi.fn(),
	Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}))

// RECENT RUNS / CHANGES read the workspace event + session feeds; they have
// their own coverage and would otherwise drag the whole query stack in here.
vi.mock('@/components/triggers/trigger-history', () => ({
	TriggerHistory: () => null,
}))

// The real Composer reaches for uploads and the slash picker; this form only
// needs the language bar to exist and forward what was said.
vi.mock('@/components/chat/chat', () => ({
	Composer: ({ placeholder, textareaLabel }: { placeholder: string; textareaLabel?: string }) => (
		<textarea aria-label={textareaLabel} placeholder={placeholder} />
	),
}))

vi.mock('@maskin/module-sdk', () => ({
	getAllWebModules: () => [
		{
			id: 'work',
			name: 'Work',
			objectTypeTabs: [
				{ value: 'insight', label: 'Insights' },
				{ value: 'bet', label: 'Bets' },
			],
		},
	],
}))

describe('TriggerForm', () => {
	const workspace = buildWorkspaceWithRole({ settings: {} })
	const agents = [
		{ id: 'agent-1', name: 'Scout' },
		{ id: 'agent-2', name: 'Analyst' },
	]
	const defaultProps = {
		workspaceId: 'ws-1',
		workspace,
		agents,
	}

	beforeEach(() => {
		vi.clearAllMocks()
		useAutoSave.mockReturnValue({ showSaved: false })
		useEntityEvents.mockReturnValue({ data: [] })
	})

	it('renders the trigger name as an in-place editable heading', () => {
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })
		expect(screen.getByPlaceholderText('Trigger name')).toBeInTheDocument()
	})

	it('renders type cards (event, cron, reminder) as focusable radios', () => {
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })
		expect(screen.getByRole('radio', { name: /Event/i })).toBeInTheDocument()
		expect(screen.getByRole('radio', { name: /Schedule/i })).toBeInTheDocument()
		expect(screen.getByRole('radio', { name: /Reminder/i })).toBeInTheDocument()
	})

	it('shows every trigger section as a v2 eyebrow label', () => {
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })
		expect(screen.getByRole('heading', { name: 'TRIGGER TYPE' })).toBeInTheDocument()
		expect(screen.getByRole('heading', { name: 'WHEN THIS HAPPENS' })).toBeInTheDocument()
		expect(screen.getByRole('heading', { name: 'DO THIS' })).toBeInTheDocument()
		expect(screen.getByRole('heading', { name: 'USING THIS AGENT' })).toBeInTheDocument()
	})

	it('renders the meta row with the type chip and the agent', () => {
		render(<TriggerForm {...defaultProps} isCreated />, { wrapper: TestWrapper })
		// The type chip and the selected radio chip both read "Event".
		expect(screen.getAllByText('Event').length).toBeGreaterThan(1)
		expect(screen.getAllByText('Scout').length).toBeGreaterThan(0)
		expect(screen.getByText(/not tied to a flow/)).toBeInTheDocument()
	})

	it('renders the config-driven sections only when their fields are present', () => {
		const { rerender } = render(<TriggerForm {...defaultProps} isCreated />, {
			wrapper: TestWrapper,
		})
		expect(screen.queryByRole('heading', { name: 'WHAT IT WRITES' })).not.toBeInTheDocument()
		expect(screen.queryByRole('heading', { name: 'IT STOPS FOR YOU WHEN' })).not.toBeInTheDocument()

		rerender(
			<TriggerForm
				{...defaultProps}
				isCreated
				initialValues={buildTriggerResponse({
					type: 'event',
					config: {
						entity_type: 'insight',
						action: 'created',
						skill: 'triage',
						writes: [{ act: 'creates', type: 'insight', state: 'new' }],
						stops_for_you: 'before anything is published',
					},
				})}
			/>,
		)
		expect(screen.getByText('skill · triage')).toBeInTheDocument()
		expect(screen.getByRole('heading', { name: 'WHAT IT WRITES' })).toBeInTheDocument()
		expect(screen.getByText('before anything is published')).toBeInTheDocument()
	})

	it('pins a plain-language summary that re-renders live on config edits', async () => {
		const user = userEvent.setup()
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })

		const summary = screen.getByText('What happens').closest('section')
		expect(summary).not.toBeNull()

		await user.click(screen.getByRole('radio', { name: /Reminder/i }))
		const dateInput = document.querySelector('input[type="date"]')
		expect(dateInput).not.toBeNull()
		fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-09-01' } })

		await waitFor(() => {
			expect(summary?.textContent).toContain('2026-09-01')
		})
	})

	it('updates the section description text in place when the type changes', async () => {
		const user = userEvent.setup()
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })

		expect(screen.getByText(/Fires when something happens/i)).toBeInTheDocument()

		await user.click(screen.getByRole('radio', { name: /Schedule/i }))

		expect(screen.getByText(/Fires on a recurring schedule/i)).toBeInTheDocument()
		expect(screen.queryByText(/Fires when something happens/i)).not.toBeInTheDocument()
	})

	it('publishes autosave state upward so the header can render the Saved marker', () => {
		const onSavedChange = vi.fn()
		useAutoSave.mockReturnValue({ showSaved: true })
		render(<TriggerForm {...defaultProps} isCreated onSavedChange={onSavedChange} />, {
			wrapper: TestWrapper,
		})
		expect(onSavedChange).toHaveBeenCalledWith(true)
	})

	it('replaces the bottom save bar with the sticky language edit bar', () => {
		render(<TriggerForm {...defaultProps} isCreated />, { wrapper: TestWrapper })
		expect(screen.queryByText('Editing — every change saves automatically')).not.toBeInTheDocument()
		const caption = screen.getByText('Say what should change — it edits the trigger above')
		expect(caption.parentElement?.parentElement?.className).toMatch(/sticky bottom-0/)
	})

	it('gives radios a 44px touch target on mobile and collapses to one column', async () => {
		const user = userEvent.setup()
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })

		const eventRadio = screen.getByRole('radio', { name: /Event/i })
		expect(eventRadio.closest('label')?.className).toMatch(/min-h-11/)

		await user.click(screen.getByRole('radio', { name: /Reminder/i }))
		const controls = document.querySelectorAll('input[type="date"], input[type="time"]')
		for (const control of controls) {
			expect((control as HTMLInputElement).className).toMatch(/min-h-11/)
		}

		const container = document.querySelector('input[type="date"]')?.parentElement
		expect(container?.className).toMatch(/flex-col/)
		expect(container?.className).toMatch(/sm:flex-row/)
	})

	it('type cards are keyboard-reachable and operable with Space', async () => {
		const user = userEvent.setup()
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })

		const scheduleRadio = screen.getByRole('radio', { name: /Schedule/i })
		scheduleRadio.focus()
		expect(document.activeElement).toBe(scheduleRadio)

		await user.keyboard(' ')

		expect(screen.getByText(/Fires on a recurring schedule/i)).toBeInTheDocument()
	})

	it('announces the summary region to assistive tech via aria-live', () => {
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })
		const summary = screen.getByText('What happens').closest('section')
		expect(summary?.getAttribute('aria-live')).toBe('polite')
	})

	it('shows warning when agents array is empty', () => {
		render(<TriggerForm {...defaultProps} agents={[]} />, { wrapper: TestWrapper })
		expect(
			screen.getByText('No agents available. Create an agent first before setting up triggers.'),
		).toBeInTheDocument()
	})

	it('shows agent selector when agents provided', () => {
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })
		expect(screen.getByRole('combobox', { name: 'Agent' })).toHaveTextContent('Scout')
	})

	it('event type shows entity type and action selects', () => {
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })
		// Default type is 'event', should show entity type values
		expect(screen.getByText('Insights')).toBeInTheDocument()
		expect(screen.getByText('created')).toBeInTheDocument()
	})

	describe('commented action', () => {
		const commentedTrigger = () =>
			buildTriggerResponse({
				name: 'Comment trigger',
				type: 'event',
				config: { entity_type: 'object', action: 'commented' },
				targetActorId: 'agent-1',
			})

		it('shows "On comment posted" and lists every action for a saved commented trigger', async () => {
			const user = userEvent.setup()
			render(<TriggerForm {...defaultProps} initialValues={commentedTrigger()} isCreated />, {
				wrapper: TestWrapper,
			})

			const select = screen.getByLabelText('Changes to')
			expect(select).toHaveTextContent('On comment posted')

			await user.click(select)
			const options = screen.getAllByRole('option').map((o) => o.textContent)
			expect(options).toEqual([
				expect.stringContaining('created'),
				expect.stringContaining('updated'),
				expect.stringContaining('status_changed'),
				expect.stringContaining('On comment posted'),
			])
		})

		it('resets Subject to a real type when the author leaves commented', async () => {
			const user = userEvent.setup()
			render(<TriggerForm {...defaultProps} initialValues={commentedTrigger()} isCreated />, {
				wrapper: TestWrapper,
			})

			await user.click(screen.getByLabelText('Changes to'))
			await user.click(screen.getByRole('option', { name: /^updated/ }))

			expect(screen.getByLabelText('Changes to')).toHaveTextContent('updated')
			expect(screen.getByLabelText('Subject')).toHaveTextContent('Insights')
		})
	})

	it('cron type shows frequency buttons', async () => {
		const user = userEvent.setup()
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })

		await user.click(screen.getByRole('radio', { name: /Schedule/i }))

		expect(screen.getByRole('button', { name: 'Hourly' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Daily' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Weekly' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Monthly' })).toBeInTheDocument()
	})

	it('reminder type shows date and time inputs', async () => {
		const user = userEvent.setup()
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })

		await user.click(screen.getByRole('radio', { name: /Reminder/i }))

		const dateInput = document.querySelector('input[type="date"]')
		const timeInput = document.querySelector('input[type="time"]')
		expect(dateInput).toBeInTheDocument()
		expect(timeInput).toBeInTheDocument()
	})

	it('shows prompt textarea', () => {
		render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })
		expect(
			screen.getByPlaceholderText('Describe what the agent should do when this trigger fires...'),
		).toBeInTheDocument()
	})

	it('shows enabled/disabled toggle for created triggers and flips on click', async () => {
		const user = userEvent.setup()
		const onToggleEnabled = vi.fn()
		render(<TriggerForm {...defaultProps} isCreated onToggleEnabled={onToggleEnabled} />, {
			wrapper: TestWrapper,
		})

		expect(screen.getByText('Enabled')).toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'Disable' }))

		expect(onToggleEnabled).toHaveBeenCalledTimes(1)
		expect(screen.getByText('Disabled')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Enable' })).toBeInTheDocument()
	})

	it('shows an enabled trigger in backoff as in backoff until a time, not plain enabled', () => {
		render(<TriggerForm {...defaultProps} isCreated backoffUntil="2030-01-05T08:30:00.000Z" />, {
			wrapper: TestWrapper,
		})

		expect(screen.getByText(/^In backoff until /)).toBeInTheDocument()
		expect(screen.queryByText('Enabled')).not.toBeInTheDocument()
	})

	it('shows an enabled trigger whose schedule failed to register as not registered, not enabled', () => {
		render(<TriggerForm {...defaultProps} isCreated registrationFailed />, {
			wrapper: TestWrapper,
		})

		expect(screen.getByText('Schedule not registered')).toBeInTheDocument()
		expect(screen.queryByText('Enabled')).not.toBeInTheDocument()
	})

	it('pre-fills form when initialValues provided', () => {
		const trigger = buildTriggerResponse({
			name: 'My Trigger',
			type: 'cron',
			config: { expression: '0 9 * * *' },
			actionPrompt: 'Do the thing',
			targetActorId: 'agent-1',
			enabled: false,
		})

		render(<TriggerForm {...defaultProps} initialValues={trigger} isCreated />, {
			wrapper: TestWrapper,
		})

		expect(screen.getByDisplayValue('My Trigger')).toBeInTheDocument()
		expect(screen.getByDisplayValue('Do the thing')).toBeInTheDocument()
		expect(screen.getByText('Disabled')).toBeInTheDocument()
	})

	it('shows a stored 20:00 UTC schedule as 21:00 in winter and 22:00 in summer', () => {
		const trigger = buildTriggerResponse({
			type: 'cron',
			config: { expression: '0 20 * * *' },
			targetActorId: 'agent-1',
		})
		vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-05T08:00:00Z') })
		const winter = render(<TriggerForm {...defaultProps} initialValues={trigger} isCreated />, {
			wrapper: TestWrapper,
		})
		expect(screen.getByText(/every day at 21:00/)).toBeInTheDocument()
		winter.unmount()

		vi.setSystemTime(new Date('2026-07-06T08:00:00Z'))
		render(<TriggerForm {...defaultProps} initialValues={trigger} isCreated />, {
			wrapper: TestWrapper,
		})
		expect(screen.getByText(/every day at 22:00/)).toBeInTheDocument()
		expect(screen.queryByText(/UTC/)).not.toBeInTheDocument()
		vi.useRealTimers()
	})

	it('shows a stored reminder time as Copenhagen date and time', () => {
		const trigger = buildTriggerResponse({
			type: 'reminder',
			config: { scheduled_at: '2026-11-17T23:30:00.000Z' },
			targetActorId: 'agent-1',
		})
		render(<TriggerForm {...defaultProps} initialValues={trigger} isCreated />, {
			wrapper: TestWrapper,
		})
		expect(document.querySelector('input[type="date"]')).toHaveValue('2026-11-18')
		expect(document.querySelector('input[type="time"]')).toHaveValue('00:30')
	})

	it('reconciles the title to a rename that landed while the field was dirty', async () => {
		const user = userEvent.setup()
		const trigger = buildTriggerResponse({ name: 'Original name' })
		const { rerender } = render(
			<TriggerForm {...defaultProps} initialValues={trigger} isCreated />,
			{ wrapper: TestWrapper },
		)

		// Both rename paths stay live by decision, so the field must never write
		// a stale local name back over a rename the language bar already landed.
		const title = screen.getByPlaceholderText('Trigger name')
		await user.click(title)
		await user.type(title, ' edited locally')
		expect(screen.getByDisplayValue('Original name edited locally')).toBeInTheDocument()

		rerender(
			<TriggerForm
				{...defaultProps}
				initialValues={buildTriggerResponse({ name: 'Renamed by an agent' })}
				isCreated
			/>,
		)

		expect(screen.getByDisplayValue('Renamed by an agent')).toBeInTheDocument()
	})

	it('leaves the title alone while the saved name is unchanged', async () => {
		const user = userEvent.setup()
		const trigger = buildTriggerResponse({ name: 'Original name' })
		const { rerender } = render(
			<TriggerForm {...defaultProps} initialValues={trigger} isCreated />,
			{ wrapper: TestWrapper },
		)

		await user.type(screen.getByPlaceholderText('Trigger name'), ' edited locally')
		// An unrelated re-render (any other field autosaving) must not reset it.
		rerender(<TriggerForm {...defaultProps} initialValues={trigger} isCreated />)

		expect(screen.getByDisplayValue('Original name edited locally')).toBeInTheDocument()
	})

	// Agents create triggers via MCP, which writes the destination status filter
	// as `config.filter.status` — NOT `config.to_status`. Before the fix the
	// summary + trigger row read only the form's `from_status`/`to_status`
	// fields, so every agent-authored status_changed trigger rendered as
	// "changes from any status to any status".
	it('displays filter.status (MCP shape) as the "to" status in the summary', () => {
		const workspaceWithStatuses = buildWorkspaceWithRole({
			settings: { statuses: { insight: ['new', 'in_progress', 'done'] } },
		})
		const trigger = buildTriggerResponse({
			type: 'event',
			config: {
				entity_type: 'insight',
				action: 'status_changed',
				filter: { status: 'in_progress' },
			},
			targetActorId: 'agent-2',
		})

		render(
			<TriggerForm
				{...defaultProps}
				workspace={workspaceWithStatuses}
				initialValues={trigger}
				isCreated
			/>,
			{ wrapper: TestWrapper },
		)

		// Summary text is the "What happens" plain-language read-back; also
		// verify the target agent (agent-2 = Analyst) is picked, not agents[0].
		expect(
			screen.getByText(/changes from any status to in_progress.*"Analyst".*prompted/),
		).toBeInTheDocument()
	})

	// A rendered snapshot cannot lock in the initialValues-arrives-late race
	// on its own, so simulate it with a rerender: first mount with no
	// initialValues (fresh, cache-miss), then rerender with the trigger loaded.
	it('re-adopts targetActorId when initialValues arrives after the form mounted', () => {
		const { rerender } = render(<TriggerForm {...defaultProps} />, { wrapper: TestWrapper })

		// Zero state: no server row → useState fell back to agents[0] = Scout.
		expect(screen.getByRole('combobox', { name: 'Agent' })).toHaveTextContent('Scout')

		rerender(
			<TriggerForm
				{...defaultProps}
				initialValues={buildTriggerResponse({ targetActorId: 'agent-2' })}
				isCreated
			/>,
		)

		expect(screen.getByRole('combobox', { name: 'Agent' })).toHaveTextContent('Analyst')
	})

	describe("the item's driver as the agent", () => {
		const itemDriverTrigger = (config: Record<string, unknown>, type = 'event') =>
			buildTriggerResponse({
				type,
				config,
				// A saved item's-driver trigger keeps only a placeholder actor here.
				targetActorId: 'human-1',
			})
		const savedBuildPayload = () =>
			(
				useAutoSave.mock.calls.at(-1)?.[0] as {
					buildPayload: () => { target_actor_id: string; config: Record<string, unknown> } | null
				}
			).buildPayload()

		it('reopens a saved one as the agent', () => {
			render(
				<TriggerForm
					{...defaultProps}
					isCreated
					initialValues={itemDriverTrigger({
						entity_type: 'task',
						action: 'status_changed',
						to_status: 'todo',
						target: 'item_driver',
					})}
				/>,
				{ wrapper: TestWrapper },
			)

			expect(screen.getByRole('combobox', { name: 'Agent' })).toHaveTextContent("The item's driver")
			expect(savedBuildPayload()?.config).toMatchObject({ target: 'item_driver' })
		})

		it('saves the choice in the config and drops it when an agent is picked', async () => {
			const user = userEvent.setup()
			render(
				<TriggerForm
					{...defaultProps}
					isCreated
					initialValues={itemDriverTrigger({ entity_type: 'task', action: 'created' })}
				/>,
				{ wrapper: TestWrapper },
			)
			expect(savedBuildPayload()?.config).not.toHaveProperty('target')

			await user.click(screen.getByRole('combobox', { name: 'Agent' }))
			await user.click(await screen.findByRole('option', { name: "The item's driver" }))
			await waitFor(() =>
				expect(savedBuildPayload()?.config).toMatchObject({ target: 'item_driver' }),
			)

			await user.click(screen.getByRole('combobox', { name: 'Agent' }))
			await user.click(await screen.findByRole('option', { name: 'Analyst' }))
			await waitFor(() => {
				expect(savedBuildPayload()?.config).not.toHaveProperty('target')
				expect(savedBuildPayload()?.target_actor_id).toBe('agent-2')
			})
		})

		it('is not offered on a schedule', async () => {
			const user = userEvent.setup()
			render(
				<TriggerForm
					{...defaultProps}
					isCreated
					initialValues={itemDriverTrigger({ expression: '0 9 * * *' }, 'cron')}
				/>,
				{ wrapper: TestWrapper },
			)

			await user.click(screen.getByRole('combobox', { name: 'Agent' }))
			expect(await screen.findByRole('option', { name: 'Analyst' })).toBeInTheDocument()
			expect(screen.queryByRole('option', { name: "The item's driver" })).not.toBeInTheDocument()
		})
	})

	it('shows error message when error prop set', () => {
		render(<TriggerForm {...defaultProps} error={new Error('Something broke')} />, {
			wrapper: TestWrapper,
		})
		expect(screen.getByText('Something broke')).toBeInTheDocument()
	})

	it('stacks the status-transition row on mobile breakpoints', async () => {
		const user = userEvent.setup()
		const workspaceWithStatuses = buildWorkspaceWithRole({
			settings: { statuses: { insight: ['new', 'reviewed', 'done'] } },
		})

		render(<TriggerForm {...defaultProps} workspace={workspaceWithStatuses} />, {
			wrapper: TestWrapper,
		})

		// The default trigger is event/created — switch action to status_changed
		// to reveal the transition row. The action select is the second combobox.
		const comboboxes = screen.getAllByRole('combobox')
		await user.click(comboboxes[1])
		await user.click(screen.getByRole('option', { name: 'status_changed' }))

		const transitionRow = screen
			.getByRole('heading', { name: 'STATUS TRANSITION' })
			.parentElement?.querySelector('div')
		expect(transitionRow?.className).toMatch(/flex-col/)
		expect(transitionRow?.className).toMatch(/sm:flex-row/)
	})

	it('calls onAutoCreate when form becomes valid', async () => {
		const user = userEvent.setup()
		const onAutoCreate = vi.fn()

		render(<TriggerForm {...defaultProps} onAutoCreate={onAutoCreate} />, {
			wrapper: TestWrapper,
		})

		await user.type(screen.getByPlaceholderText('Trigger name'), 'New trigger')
		await user.type(
			screen.getByPlaceholderText('Describe what the agent should do when this trigger fires...'),
			'Run analysis',
		)

		expect(onAutoCreate).toHaveBeenCalledTimes(1)
		expect(onAutoCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				name: expect.any(String),
				type: 'event',
				action_prompt: expect.any(String),
				target_actor_id: 'agent-1',
			}),
		)
	})

	it('offers ADDITIONAL CONDITIONS on any event trigger, even with no field definitions', async () => {
		const user = userEvent.setup()
		// An integration-sourced type has no workspace field definitions, so the
		// condition field is free text.
		render(
			<TriggerForm
				{...defaultProps}
				isCreated
				initialValues={buildTriggerResponse({
					type: 'event',
					config: { entity_type: 'github.pull_request', action: 'created' },
				})}
			/>,
			{ wrapper: TestWrapper },
		)

		expect(screen.getByRole('heading', { name: 'ADDITIONAL CONDITIONS' })).toBeInTheDocument()

		await user.click(screen.getByRole('button', { name: /add condition/i }))
		const field = screen.getByRole('textbox', { name: 'Condition field' })
		expect(field).toBeInTheDocument()

		await user.type(field, 'action')
		expect(field).toHaveValue('action')
	})

	describe('driver condition', () => {
		const driverField = () => screen.getByRole('combobox', { name: 'Condition field' })

		it('offers Driver in Add condition and picks the driver by name', async () => {
			const user = userEvent.setup()
			render(
				<TriggerForm
					{...defaultProps}
					isCreated
					initialValues={buildTriggerResponse({
						type: 'event',
						config: { entity_type: 'insight', action: 'created' },
					})}
				/>,
				{ wrapper: TestWrapper },
			)

			await user.click(screen.getByRole('button', { name: /add condition/i }))
			expect(driverField()).toHaveTextContent('Driver')

			await user.click(screen.getByRole('combobox', { name: 'Pick a person or agent' }))
			await user.click(await screen.findByRole('option', { name: /Scout/ }))

			await waitFor(() => {
				const { buildPayload } = useAutoSave.mock.calls.at(-1)?.[0] as {
					buildPayload: () => { config: { conditions?: unknown[] } } | null
				}
				expect(buildPayload()?.config.conditions).toEqual([
					expect.objectContaining({ field: 'driver', operator: 'equals', value: 'agent-1' }),
				])
			})
		})

		it('reopens a saved driver condition in the actor picker', () => {
			render(
				<TriggerForm
					{...defaultProps}
					isCreated
					initialValues={buildTriggerResponse({
						type: 'event',
						config: {
							entity_type: 'insight',
							action: 'created',
							conditions: [{ field: 'driver', operator: 'not_equals', value: 'human-1' }],
						},
					})}
				/>,
				{ wrapper: TestWrapper },
			)

			expect(driverField()).toHaveTextContent('Driver')
			expect(screen.getByText('does not equal')).toBeInTheDocument()
			expect(screen.getAllByText('Magnus').length).toBeGreaterThan(0)
			expect(screen.queryByRole('textbox', { name: 'Condition field' })).not.toBeInTheDocument()
		})
	})

	it("keeps the suggestion chips when the only event is the trigger's own creation", () => {
		const trigger = buildTriggerResponse()
		// `POST /api/triggers` writes this event, so every trigger has one from
		// birth — it is not something the operator changed.
		useEntityEvents.mockReturnValue({
			data: [{ id: 1, entityId: trigger.id, action: 'created', actorId: 'a-1', createdAt: null }],
		})
		render(<TriggerForm {...defaultProps} isCreated initialValues={trigger} />, {
			wrapper: TestWrapper,
		})

		expect(screen.getByRole('button', { name: 'Run it weekly instead' })).toBeInTheDocument()
	})

	it('drops the suggestion chips once the trigger has a CHANGES transcript', () => {
		const trigger = buildTriggerResponse()
		const { rerender } = render(
			<TriggerForm {...defaultProps} isCreated initialValues={trigger} />,
			{ wrapper: TestWrapper },
		)
		expect(screen.getByRole('button', { name: 'Run it weekly instead' })).toBeInTheDocument()

		useEntityEvents.mockReturnValue({
			data: [{ id: 1, entityId: trigger.id, action: 'updated', actorId: 'a-1', createdAt: null }],
		})
		rerender(<TriggerForm {...defaultProps} isCreated initialValues={trigger} />)

		expect(screen.queryByRole('button', { name: 'Run it weekly instead' })).not.toBeInTheDocument()
	})
})
