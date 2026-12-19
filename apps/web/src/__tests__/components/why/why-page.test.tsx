import type { GateReplayResult, GateWhyChain, GateWhyDecision } from '@/lib/api'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({ data: [{ id: 'agent-1', name: 'Sales', type: 'agent' }] }),
}))

const mockWhy = vi.fn()
const mockList = vi.fn()
const mockReplay = vi.fn()

vi.mock('@/lib/api', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@/lib/api')>()
	return {
		...actual,
		api: {
			...actual.api,
			gateRecords: {
				why: (...a: unknown[]) => mockWhy(...a),
				list: (...a: unknown[]) => mockList(...a),
				replay: (...a: unknown[]) => mockReplay(...a),
			},
		},
	}
})

import { WhyChain } from '@/components/why/why-chain'
import { WhyList } from '@/components/why/why-list'

function decision(over: Partial<GateWhyDecision> = {}): GateWhyDecision {
	return {
		eventId: 7,
		at: '2026-12-06T21:00:00.000Z',
		outcome: 'ask',
		wording: {
			cause: 'Price is a fixed rule that always needs a person on the exact text.',
			changedBy: 'No setting changes it.',
			text: 'Held for a person.',
		},
		rehearsed: false,
		initiator: 'routine',
		nobodyWatching: true,
		agent: { recorded: true, value: { id: 'agent-1', name: 'Sales' } },
		startedBy: { recorded: false },
		session: { recorded: false },
		model: { recorded: false },
		rule: { recorded: true, value: { rule: 'floor', rowId: null, tier: null, floorId: 'price' } },
		check: { recorded: false },
		decidedBy: { recorded: false },
		shadow: { recorded: false },
		outcomes: [],
		result: { recorded: false },
		rowChanges: [],
		replayable: true,
		corrects: null,
		...over,
	}
}

const chain = (decisions: GateWhyDecision[]): GateWhyChain => ({ entityId: 'obj-1', decisions })

describe('Why page', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it('shows the cause wording the agent was given, and Not recorded for a missing link', async () => {
		mockWhy.mockResolvedValue(chain([decision()]))
		render(<WhyChain workspaceId="ws-1" entityId="obj-1" />, { wrapper: TestWrapper })
		expect(await screen.findByText('Asked a person')).toBeInTheDocument()
		expect(
			screen.getByText('Price is a fixed rule that always needs a person on the exact text.'),
		).toBeInTheDocument()
		expect(screen.getByText('A fixed rule: Price')).toBeInTheDocument()
		// Checks, who decided, session, model and result are not recorded: never an empty value.
		expect(screen.getAllByText('Not recorded').length).toBeGreaterThanOrEqual(5)
	})

	it('shows an item with no record as Not recorded, never an empty page', async () => {
		mockWhy.mockResolvedValue(chain([]))
		render(<WhyChain workspaceId="ws-1" entityId="obj-1" />, { wrapper: TestWrapper })
		expect(await screen.findByText('Not recorded')).toBeInTheDocument()
		expect(screen.getByText(/no record for this item/i)).toBeInTheDocument()
	})

	it('never shows an unknown initiator as a person', async () => {
		mockWhy.mockResolvedValue(chain([decision({ initiator: 'unknown' })]))
		render(<WhyChain workspaceId="ws-1" entityId="obj-1" />, { wrapper: TestWrapper })
		expect(await screen.findByText('Unknown (not a person)')).toBeInTheDocument()
		expect(screen.queryByText('A person')).not.toBeInTheDocument()
		expect(screen.getByText('Nobody watching')).toBeInTheDocument()
	})

	it('Replay shows then and now side by side, one row per control, and marks a difference', async () => {
		const replay: GateReplayResult = {
			status: 'ok',
			thenOutcome: 'allow',
			nowOutcome: 'ask',
			changed: true,
			summary: 'Then it went ahead. Today it asked a person.',
			thenWording: 'Allowed.',
			nowWording: 'Held for a person.',
			rows: [
				{ control: 'row', before: 'Do and tell', now: 'Ask', differs: true, note: null },
				{ control: 'initiator', before: 'routine', now: 'routine', differs: false, note: null },
			],
		}
		mockWhy.mockResolvedValue(chain([decision()]))
		mockReplay.mockResolvedValue(replay)
		render(<WhyChain workspaceId="ws-1" entityId="obj-1" />, { wrapper: TestWrapper })
		await userEvent.click(await screen.findByRole('button', { name: 'Replay' }))
		expect(await screen.findByText('Then it went ahead. Today it asked a person.')).toBeVisible()
		expect(screen.getByText('Do and tell')).toBeInTheDocument()
		expect(screen.getByText('Differs')).toBeInTheDocument()
		expect(screen.getAllByText('A routine').length).toBeGreaterThanOrEqual(2)
		expect(mockReplay).toHaveBeenCalledWith('ws-1', 7)
	})

	it('Replay says Inputs not recorded where it cannot replay', async () => {
		mockWhy.mockResolvedValue(chain([decision({ replayable: false })]))
		mockReplay.mockResolvedValue({
			status: 'inputs_not_recorded',
			message: 'Inputs not recorded: this decision was made before the inputs were stored.',
		})
		render(<WhyChain workspaceId="ws-1" entityId="obj-1" />, { wrapper: TestWrapper })
		await userEvent.click(await screen.findByRole('button', { name: 'Replay' }))
		expect(await screen.findByText(/^Inputs not recorded:/)).toBeInTheDocument()
	})
})

describe('Why list', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it('the Nobody watching filter asks the server for routine, agent and unknown runs', async () => {
		mockList.mockResolvedValue({ items: [], next_cursor: null })
		render(<WhyList workspaceId="ws-1" />, { wrapper: TestWrapper })
		await waitFor(() => expect(mockList).toHaveBeenCalled())
		expect(mockList.mock.calls[0]?.[1]).toMatchObject({ nobodyWatching: false })
		await userEvent.click(screen.getByRole('button', { name: 'Nobody watching' }))
		await waitFor(() =>
			expect(mockList.mock.calls.at(-1)?.[1]).toMatchObject({ nobodyWatching: true }),
		)
		expect(await screen.findByText('Nothing ran with nobody watching')).toBeInTheDocument()
	})
})
