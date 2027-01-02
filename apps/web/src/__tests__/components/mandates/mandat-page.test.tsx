import { ACCESS_STRINGS } from '@/components/mandates/access-page'
import { MandatPage, type MandatProtection, type MandatSnapshot } from '@mandat/ui'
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

	describe('Pause, Stop and Resume', () => {
		const stopped = (stops: MandatSnapshot['stops']): MandatSnapshot => ({ ...data, stops })
		const handlers = () => ({
			onStop: vi.fn().mockResolvedValue({ ok: true }),
			onResume: vi.fn().mockResolvedValue({ ok: true }),
		})

		it('pauses one agent and stops the whole workspace with one press each', async () => {
			const h = handlers()
			render(<MandatPage data={data} strings={ACCESS_STRINGS} onRungChange={vi.fn()} {...h} />)
			fireEvent.click(screen.getByRole('button', { name: 'Pause Alma' }))
			await waitFor(() => expect(h.onStop).toHaveBeenCalledWith('a1'))
			// One press at a time: the buttons are off until the first call has settled.
			await waitFor(() =>
				expect(
					(screen.getByRole('button', { name: 'Stop all agents' }) as HTMLButtonElement).disabled,
				).toBe(false),
			)
			fireEvent.click(screen.getByRole('button', { name: 'Stop all agents' }))
			await waitFor(() => expect(h.onStop).toHaveBeenCalledWith(null))
		})

		it('says who paused an agent and when, and resumes it with no confirm', async () => {
			const h = handlers()
			render(
				<MandatPage
					data={stopped([{ agent: 'a1', by: 'Sam', at: '2026-12-24T08:00:00.000Z' }])}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
					{...h}
				/>,
			)
			expect(screen.getByText(/Alma is paused\. Sam paused it on/)).toBeTruthy()
			expect(screen.getByText(/Resume puts back every setting as it was/)).toBeTruthy()
			expect(screen.getByRole('button', { name: 'Stop all agents' })).toBeTruthy()
			fireEvent.click(screen.getByRole('button', { name: 'Resume Alma' }))
			await waitFor(() => expect(h.onResume).toHaveBeenCalledWith('a1'))
		})

		it('says what Pause holds, and that it does not stop token use, under the button', () => {
			render(
				<MandatPage data={data} strings={ACCESS_STRINGS} onRungChange={vi.fn()} {...handlers()} />,
			)
			expect(screen.getByText(/Pause holds what leaves the company or changes things/)).toBeTruthy()
			expect(screen.getByText(/does not stop token use/)).toBeTruthy()
		})

		it('shows the reason when an agent paused itself, and the chip on its tab', () => {
			render(
				<MandatPage
					data={stopped([
						{
							agent: 'a1',
							by: null,
							at: '2026-12-24T08:00:00.000Z',
							reason: 'Paused after 14 sends',
						},
					])}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
					{...handlers()}
				/>,
			)
			expect(screen.getByText(/Alma is paused\. Paused after 14 sends\. Since/)).toBeTruthy()
			expect(screen.getByRole('tab', { name: /Alma\s*Paused/ })).toBeTruthy()
			expect(screen.queryByRole('tab', { name: /Bo\s*Paused/ })).toBeNull()
		})

		it('asks before it resumes everyone and offers no single resume meanwhile', async () => {
			const h = handlers()
			render(
				<MandatPage
					data={stopped([
						{ agent: null, by: 'Sam', at: '2026-12-24T08:00:00.000Z' },
						{ agent: 'a1', by: null, at: '2026-12-24T09:00:00.000Z' },
					])}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
					{...h}
				/>,
			)
			expect(screen.getByText(/All agents are stopped\. Sam stopped them on/)).toBeTruthy()
			expect(screen.queryByRole('button', { name: 'Resume Alma' })).toBeNull()
			expect(screen.queryByRole('button', { name: 'Pause Alma' })).toBeNull()
			fireEvent.click(screen.getByRole('button', { name: 'Resume all agents' }))
			expect(h.onResume).not.toHaveBeenCalled()
			const confirm = screen.getAllByRole('button', { name: 'Resume all agents' })
			fireEvent.click(confirm[confirm.length - 1] as HTMLElement)
			await waitFor(() => expect(h.onResume).toHaveBeenCalledWith(null))
		})

		it('says so and changes nothing on screen when the host refuses', async () => {
			const h = { onStop: vi.fn().mockResolvedValue({ ok: false }), onResume: vi.fn() }
			render(<MandatPage data={data} strings={ACCESS_STRINGS} onRungChange={vi.fn()} {...h} />)
			fireEvent.click(screen.getByRole('button', { name: 'Pause Alma' }))
			await waitFor(() =>
				expect(screen.getByRole('alert').textContent).toContain('Nothing changed'),
			)
		})

		it('shows no buttons to a caller who cannot edit, but still shows the state', () => {
			render(
				<MandatPage
					data={{
						...stopped([{ agent: 'a1', by: 'Sam', at: '2026-12-24T08:00:00.000Z' }]),
						canEdit: false,
					}}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
					{...handlers()}
				/>,
			)
			expect(screen.getByText(/Alma is paused\./)).toBeTruthy()
			expect(screen.queryByRole('button', { name: /Resume|Stop|Pause/ })).toBeNull()
		})
	})

	describe('Tools tab', () => {
		const withTools: MandatSnapshot = {
			...data,
			things: [
				{
					id: 't-slack',
					name: 'Slack',
					only: ['off', 'read', 'ask', 'do'],
					hasGroupLevels: false,
					tools: [],
				},
				{
					id: 't-li',
					name: 'LinkedIn',
					only: ['off', 'read', 'ask', 'do'],
					hasGroupLevels: true,
					tools: [
						{ name: 'publish_post', tag: 'send', group: 'posts' },
						{ name: 'get_profile', tag: 'read', group: null },
					],
					groups: [{ key: 'posts', label: 'Posts' }],
				},
			],
			grants: [
				{ agent: 'a1', thing: 't-slack', rung: 'do', narrowedBy: 0 },
				{
					agent: 'a1',
					thing: 't-li',
					rung: 'do',
					narrowedBy: 1,
					groupRungs: { posts: 'ask' },
					limits: [
						{
							rung: 'tell',
							audience: null,
							initiator: null,
							maxAmount: null,
							maxPerDay: 3,
							actionTypes: null,
						},
					],
				},
			],
		}

		it('lists every tool with the picked agent’s rung and how many tools it names', () => {
			render(<MandatPage data={withTools} strings={ACCESS_STRINGS} onRungChange={vi.fn()} />)
			fireEvent.click(screen.getByRole('tab', { name: 'Tools' }))
			const items = screen.getAllByRole('listitem')
			expect(items[0]?.textContent).toContain('LinkedIn')
			expect(items[0]?.textContent).toContain('2 tools')
			expect(items[1]?.textContent).toContain('Slack')
			expect(items[1]?.textContent).toContain('No tools listed')
		})

		it('opens one tool with each tool’s tag and rung, and the caps on it', () => {
			render(<MandatPage data={withTools} strings={ACCESS_STRINGS} onRungChange={vi.fn()} />)
			fireEvent.click(screen.getByRole('tab', { name: 'Tools' }))
			fireEvent.click(screen.getByRole('button', { name: 'Open LinkedIn' }))
			const publish = screen.getByText('Publish post').closest('li')
			expect(publish?.textContent).toContain('Sends')
			expect(publish?.textContent).toContain('Posts')
			// The group has its own rung, so the tool shows Ask while the tool as a whole is on Do.
			expect(publish?.textContent).toContain('Ask')
			expect(screen.getByText('Get profile').closest('li')?.textContent).toContain('Do')
			expect(screen.getByText(/At most 3 a day/)).toBeTruthy()
			fireEvent.click(screen.getByRole('button', { name: 'All tools' }))
			expect(screen.getByRole('button', { name: 'Open LinkedIn' })).toBeTruthy()
		})

		it('says so when no tools are listed, and opens on a linked tool', () => {
			render(
				<MandatPage
					data={withTools}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
					initialTab="tools"
					initialTool="t-slack"
				/>,
			)
			expect(screen.getByText('No tools are listed for this one.')).toBeTruthy()
		})
		describe('Changed since you approved it', () => {
			const changed: MandatSnapshot = {
				...data,
				things: [
					{
						id: 't-c',
						name: 'Books server',
						only: ['off', 'read', 'ask', 'do'],
						hasGroupLevels: false,
						tools: [],
						changedTools: ['delete_report'],
					},
					{
						id: 't-ok',
						name: 'Calendar server',
						only: ['off', 'read', 'ask', 'do'],
						hasGroupLevels: false,
						tools: [],
					},
				],
				grants: [
					{ agent: 'a1', thing: 't-c', rung: 'ask', narrowedBy: 0 },
					{ agent: 'a1', thing: 't-ok', rung: 'ask', narrowedBy: 0 },
				],
			}

			it('shows the line on the Tools tab for a changed tool and not for an unchanged one', () => {
				render(<MandatPage data={changed} strings={ACCESS_STRINGS} onRungChange={vi.fn()} />)
				fireEvent.click(screen.getByRole('tab', { name: 'Tools' }))
				const items = screen.getAllByRole('listitem')
				expect(items[0]?.textContent).toContain('Books server')
				expect(items[0]?.textContent).toContain('Changed since you approved it')
				expect(items[1]?.textContent).not.toContain('Changed since you approved it')
			})

			it('shows the line and the changed names on the tool page, and nothing on an unchanged one', () => {
				const { unmount } = render(
					<MandatPage
						data={changed}
						strings={ACCESS_STRINGS}
						onRungChange={vi.fn()}
						initialTab="tools"
						initialTool="t-c"
					/>,
				)
				expect(screen.getByText('Changed since you approved it')).toBeTruthy()
				expect(screen.getByText(/Delete report/)).toBeTruthy()
				unmount()
				render(
					<MandatPage
						data={changed}
						strings={ACCESS_STRINGS}
						onRungChange={vi.fn()}
						initialTab="tools"
						initialTool="t-ok"
					/>,
				)
				expect(screen.queryByText('Changed since you approved it')).toBeNull()
			})

			it('only the Approve the change tap asks the host, and it changes no rung', async () => {
				const onApprove = vi.fn().mockResolvedValue({ ok: true })
				const onRungChange = vi.fn()
				render(
					<MandatPage
						data={changed}
						strings={ACCESS_STRINGS}
						onRungChange={onRungChange}
						onApproveToolChange={onApprove}
						initialTab="tools"
						initialTool="t-c"
					/>,
				)
				fireEvent.click(screen.getByRole('button', { name: 'Approve the change' }))
				await waitFor(() => expect(onApprove).toHaveBeenCalledWith('t-c'))
				expect(onRungChange).not.toHaveBeenCalled()
			})

			it('does not offer Approve to someone who cannot edit', () => {
				render(
					<MandatPage
						data={{ ...changed, canEdit: false }}
						strings={ACCESS_STRINGS}
						onRungChange={vi.fn()}
						onApproveToolChange={vi.fn()}
						initialTab="tools"
						initialTool="t-c"
					/>,
				)
				expect(
					(screen.getByRole('button', { name: 'Approve the change' }) as HTMLButtonElement)
						.disabled,
				).toBe(true)
			})
		})
	})

	describe('Trust of a tool server', () => {
		const server = (
			trust: NonNullable<MandatSnapshot['things'][number]['trust']>,
		): MandatSnapshot => ({
			...data,
			things: [
				{
					id: 't-s',
					name: 'Books server',
					only: ['off', 'read', 'ask', 'do'],
					hasGroupLevels: false,
					tools: [],
					trust,
				},
				{
					id: 't-slack',
					name: 'Slack',
					only: ['off', 'read', 'ask', 'do'],
					hasGroupLevels: false,
					tools: [],
				},
			],
			grants: [{ agent: 'a1', thing: 't-s', rung: 'ask', narrowedBy: 0 }],
		})
		const base = {
			trustedBy: null,
			trustedAt: null,
			newTools: [],
			flaggedTools: [],
			declared: false,
			unpinned: false,
		}

		it('shows the state as a badge on a tool server and on nothing else', () => {
			render(
				<MandatPage
					data={server({ ...base, state: 'unknown', label: 'Not trusted yet' })}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
				/>,
			)
			fireEvent.click(screen.getByRole('tab', { name: 'Tools' }))
			const items = screen.getAllByRole('listitem')
			expect(items[0]?.textContent).toContain('Books server')
			expect(items[0]?.textContent).toContain('Not trusted yet')
			expect(items[1]?.textContent).not.toMatch(/trusted|changed|flagged/i)
		})

		it('never says Verified or Safe, and says who trusted it and when', () => {
			render(
				<MandatPage
					data={server({
						...base,
						state: 'trusted',
						label: 'Trusted',
						trustedBy: 'Sam',
						trustedAt: '2027-01-01T08:00:00.000Z',
					})}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
					initialTab="tools"
					initialTool="t-s"
				/>,
			)
			expect(screen.getByText(/Trusted by Sam on/)).toBeTruthy()
			expect(document.body.textContent).not.toMatch(/verified|\bsafe\b/i)
		})

		it('offers Trust on a server nobody trusted, and asks the host once', async () => {
			const onTrust = vi.fn().mockResolvedValue({ ok: true })
			render(
				<MandatPage
					data={server({ ...base, state: 'unknown', label: 'Not trusted yet' })}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
					onTrustToolServer={onTrust}
					initialTab="tools"
					initialTool="t-s"
				/>,
			)
			fireEvent.click(screen.getByRole('button', { name: 'Trust this tool server' }))
			await waitFor(() => expect(onTrust).toHaveBeenCalledWith('t-s'))
		})

		it('offers no Trust on a command with no exact version, and says why', () => {
			render(
				<MandatPage
					data={server({
						...base,
						state: 'unknown',
						label: 'Not trusted yet',
						declared: true,
						unpinned: true,
					})}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
					onTrustToolServer={vi.fn()}
					initialTab="tools"
					initialTool="t-s"
				/>,
			)
			expect(screen.queryByRole('button', { name: 'Trust this tool server' })).toBeNull()
			expect(screen.getByText(/no exact version/)).toBeTruthy()
			expect(screen.getByText(/Maskin declares that/)).toBeTruthy()
		})

		it('lifts a flag only after a confirm that names the risk', async () => {
			const onLift = vi.fn().mockResolvedValue({ ok: true })
			const confirm = vi.spyOn(window, 'confirm')
			render(
				<MandatPage
					data={server({
						...base,
						state: 'flagged',
						label: 'Flagged',
						flaggedTools: ['delete_report'],
					})}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
					onLiftToolFlag={onLift}
					initialTab="tools"
					initialTool="t-s"
				/>,
			)
			expect(screen.getByText(/Flagged: Delete report/)).toBeTruthy()
			confirm.mockReturnValueOnce(false)
			fireEvent.click(screen.getByRole('button', { name: 'Lift the flag' }))
			expect(onLift).not.toHaveBeenCalled()
			confirm.mockReturnValueOnce(true)
			fireEvent.click(screen.getByRole('button', { name: 'Lift the flag' }))
			await waitFor(() => expect(onLift).toHaveBeenCalledWith('t-s'))
			expect(confirm.mock.calls[0]?.[0]).toContain('Lift it only if you checked')
			confirm.mockRestore()
		})

		it('lists a new tool on a trusted server with the changed ones, paused', () => {
			render(
				<MandatPage
					data={server({
						...base,
						state: 'changed',
						label: 'Changed',
						trustedBy: 'Sam',
						newTools: ['create_doc'],
					})}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
					onApproveToolChange={vi.fn()}
					onFlagToolServer={vi.fn()}
					initialTab="tools"
					initialTool="t-s"
				/>,
			)
			expect(screen.getByText(/Create doc/)).toBeTruthy()
			expect(screen.getByText(/paused for every agent/)).toBeTruthy()
			expect(screen.getByRole('button', { name: 'Flag it' })).toBeTruthy()
		})
	})

	describe('protection switches', () => {
		const protections: MandatProtection[] = [
			{
				id: 'outside_content',
				mode: 'shadow',
				wouldHaveStopped: 7,
				decideByLabel: '23 Jan',
				locked: false,
			},
			{ id: 'handoff_cap', mode: 'on', wouldHaveStopped: 0, decideByLabel: null, locked: false },
			{
				id: 'person_only_changes',
				mode: 'on',
				wouldHaveStopped: 0,
				decideByLabel: null,
				locked: true,
			},
		]
		const draw = (overrides: Partial<{ canEdit: boolean }> = {}) => {
			const onProtectionChange = vi.fn().mockResolvedValue({ ok: true })
			const onTurnAllOn = vi.fn().mockResolvedValue({ ok: true })
			render(
				<MandatPage
					data={{ ...data, ...overrides }}
					strings={ACCESS_STRINGS}
					onRungChange={vi.fn()}
					protections={protections}
					onProtectionChange={onProtectionChange}
					onTurnAllOn={onTurnAllOn}
				/>,
			)
			return { onProtectionChange, onTurnAllOn }
		}

		it('shows the last-30-day count and the decide-by date beside a switch that only counts', () => {
			draw()
			expect(screen.getByText(/7 calls in the last 30 days would have been stopped/)).toBeTruthy()
			expect(screen.getByText('Decide by 23 Jan.')).toBeTruthy()
		})

		it('sends one flip for the switch that was tapped', async () => {
			const { onProtectionChange } = draw()
			fireEvent.click(screen.getByRole('switch', { name: 'Switch Outside content ceiling' }))
			await waitFor(() =>
				expect(onProtectionChange).toHaveBeenCalledWith({
					protection: 'outside_content',
					to: 'on',
				}),
			)
		})

		it('lets a person put an earlier switch back to counting only', async () => {
			const { onProtectionChange } = draw()
			fireEvent.click(screen.getByRole('switch', { name: 'Switch Handoff cap' }))
			await waitFor(() =>
				expect(onProtectionChange).toHaveBeenCalledWith({
					protection: 'handoff_cap',
					to: 'shadow',
				}),
			)
		})

		it('has no switch back for a protection that is on from day one', () => {
			draw()
			const locked = screen.getByRole('switch', { name: 'Switch Person-only access changes' })
			expect((locked as HTMLButtonElement).disabled).toBe(true)
		})

		it('turns everything on with one button', async () => {
			const { onTurnAllOn } = draw()
			fireEvent.click(screen.getByRole('button', { name: 'Turn all on' }))
			await waitFor(() => expect(onTurnAllOn).toHaveBeenCalledTimes(1))
		})

		it('disables every switch for a caller who cannot edit', () => {
			draw({ canEdit: false })
			for (const sw of screen.getAllByRole('switch')) {
				expect((sw as HTMLButtonElement).disabled).toBe(true)
			}
		})
	})
})
