import type { ObjectResponse } from '@/lib/api'
import { type BetStatusResult, type BetStatusState, rowWorkState } from '@/lib/bet-status'

/** The five work states, in the order the chips read. The enum value stays "progressing" for working. */
export const WORK_STATE_ORDER: BetStatusState[] = [
	'progressing',
	'waiting_on_human',
	'stalled',
	'idle',
	'done',
]

/** The chip words (design spec, Copy: filter chips). */
export const WORK_STATE_CHIP_LABEL: Record<BetStatusState, string> = {
	progressing: 'Working',
	waiting_on_human: 'Waiting on a person',
	stalled: 'Stalled',
	idle: 'Idle',
	done: 'Done',
}

export type WorkStateCounts = Record<BetStatusState, number>

/**
 * The one state per row that the row word, the chip count and the filter all read.
 * Bets come from the bet roll-up map (rollUpBetWorkState); every other row from rowWorkState.
 * A row with no state is absent from the map, so it is never counted or matched by a chip.
 */
export function buildRowWorkStates(
	rows: ObjectResponse[],
	betStatuses: Map<string, BetStatusResult>,
	now: Date = new Date(),
): Map<string, BetStatusResult> {
	const states = new Map<string, BetStatusResult>()
	for (const row of rows) {
		if (row.type === 'bet') {
			const bet = betStatuses.get(row.id)
			if (bet) states.set(row.id, bet)
			continue
		}
		const state = rowWorkState(row, now)
		if (state) states.set(row.id, state)
	}
	return states
}

/** Rows per state, over exactly the rows given. Pressing a chip shows the rows this counts. */
export function countWorkStates(
	rows: ObjectResponse[],
	states: Map<string, BetStatusResult>,
): WorkStateCounts {
	const counts: WorkStateCounts = {
		progressing: 0,
		waiting_on_human: 0,
		stalled: 0,
		idle: 0,
		done: 0,
	}
	for (const row of rows) {
		const state = states.get(row.id)
		if (state) counts[state.state] += 1
	}
	return counts
}

/** The rows whose state is the chosen one. No chosen state keeps every row. */
export function filterByWorkState(
	rows: ObjectResponse[],
	states: Map<string, BetStatusResult>,
	chosen: BetStatusState | undefined,
): ObjectResponse[] {
	if (!chosen) return rows
	return rows.filter((row) => states.get(row.id)?.state === chosen)
}

/** What the list says when a pressed chip matches nothing once every row is loaded. */
export function workStateEmptyCopy(
	state: BetStatusState,
	onClear: () => void,
): { title: string; description?: string; onClear: () => void } {
	switch (state) {
		case 'stalled':
			return {
				title: 'No stalled work here',
				description:
					'Nothing has gone quiet. Every claimed task has an update in the last 24 hours.',
				onClear,
			}
		case 'progressing':
			return { title: 'Nothing is being worked on here', onClear }
		case 'waiting_on_human':
			return { title: 'Nothing is waiting on a person here', onClear }
		case 'idle':
			return { title: 'No idle work here', onClear }
		case 'done':
			return { title: 'Nothing is done here yet', onClear }
	}
}
