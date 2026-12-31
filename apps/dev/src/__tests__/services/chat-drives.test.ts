import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	CHAT_DRIVES_MAX,
	RUN_DRIVES_MAX,
	buildChatDrivesBlock,
	buildRunDrivesBlock,
} from '../../services/chat-drives'
import { createTestContext } from '../setup'

const WS = '11111111-1111-1111-1111-111111111111'
const ACTOR = '22222222-2222-2222-2222-222222222222'
const CONVERSATION = '33333333-3333-3333-3333-333333333333'
const FRONTEND = 'https://maskin.io/'
const session = { workspaceId: WS, actorId: ACTOR, conversationId: CONVERSATION }

const objectUrl = (id: string) => `https://maskin.io/${WS}/objects/${id}`

function loop(id: string, title: string, metadata: unknown, status = 'supervised') {
	return { id, type: 'loop', title, status, metadata }
}

function task(id: string, title: string, status = 'in_progress') {
	return { id, type: 'task', title, status, metadata: null }
}

describe('buildChatDrivesBlock', () => {
	it('gives an agent that drives nothing no block', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [[], []] // driven loops, driven open objects
		expect(await buildChatDrivesBlock(db, session, FRONTEND)).toBe('')
	})

	it('lists a driven loop with its targets and close condition, and says the agent owns the outcomes', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [
			[
				loop('a1', 'Events', {
					targets: [
						{ label: 'Registrations', source: 'manual', actual: 1, target: 100 },
						{ label: 'Webinars held', source: 'manual', actual: 0, target: 4 },
					],
					close_condition: 'The webinar has run.',
				}),
			],
			[task('b1', 'Draft the invite')],
			[{ subjectType: null, subjectId: null }], // the chat is about nothing in particular
		]
		const block = await buildChatDrivesBlock(db, session, FRONTEND)
		expect(block).toContain('## What you drive')
		expect(block).toContain('You own these outcomes. The person in this chat supports you.')
		expect(block).toContain(
			`- [Events](${objectUrl('a1')}) (supervised). Targets: Registrations: 1 of 100; Webinars held: 0 of 4. Closes when: The webinar has run.`,
		)
		expect(block).toContain(`- [Draft the invite](${objectUrl('b1')}) (task, in_progress)`)
		expect(block).not.toContain('This chat is about')
	})

	it('leads with the loop the chat is about, even when the agent does not drive it', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [
			[loop('a1', 'Events', null)],
			[],
			[{ subjectType: 'loop', subjectId: 'c1' }],
			[
				loop('c1', 'Webinar', {
					targets: [{ label: 'Seats', source: 'manual', actual: 3, target: 50 }],
				}),
			],
		]
		const block = await buildChatDrivesBlock(db, session, FRONTEND)
		expect(block).toContain(`This chat is about [Webinar](${objectUrl('c1')}) (loop, supervised).`)
		expect(block.indexOf('[Webinar]')).toBeLessThan(block.indexOf('[Events]'))
		expect(block).toContain('Seats: 3 of 50')
	})

	it('names the object the chat is about once, and not again in the open items', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [
			[],
			[task('b1', 'Draft the invite'), task('b2', 'Book the room')],
			[{ subjectType: 'object', subjectId: 'b2' }],
		]
		const block = await buildChatDrivesBlock(db, session, FRONTEND)
		expect(block).toContain(
			`This chat is about [Book the room](${objectUrl('b2')}) (task, in_progress).`,
		)
		expect(block.match(/Book the room/g)).toHaveLength(1)
		expect(block).toContain('Draft the invite')
	})

	describe('with MASKIN_READABLE_PROMPT on', () => {
		afterEach(() => vi.unstubAllEnvs())

		it('leaves the targets to the jobs block, so they are in the prompt once', async () => {
			vi.stubEnv('MASKIN_READABLE_PROMPT', 'on')
			const { db, mockResults } = createTestContext()
			mockResults.selectQueue = [
				[
					loop('a1', 'Events', {
						targets: [{ label: 'Registrations', source: 'manual', actual: 1, target: 100 }],
						close_condition: 'The webinar has run.',
					}),
				],
				[],
				[{ subjectType: null, subjectId: null }],
			]
			const block = await buildChatDrivesBlock(db, session, FRONTEND)
			expect(block).toContain(
				`- [Events](${objectUrl('a1')}) (supervised). Closes when: The webinar has run.`,
			)
			expect(block).toContain('Flows:')
			expect(block).not.toContain('Registrations')
			expect(block).not.toContain('Targets')
		})
	})

	it('skips target rows that are malformed', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [
			[
				loop('a1', 'Events', {
					targets: [
						{ label: 'Good', source: 'manual', actual: 1, target: 2 },
						{ label: 'No numbers', source: 'manual' },
						'nonsense',
					],
				}),
			],
			[],
			[{ subjectType: null, subjectId: null }],
		]
		const block = await buildChatDrivesBlock(db, session, FRONTEND)
		expect(block).toContain('Targets: Good: 1 of 2')
		expect(block).not.toContain('No numbers')
	})

	it('stays under the character cap by dropping whole lines from the end', async () => {
		const { db, mockResults } = createTestContext()
		const heavy = (n: number) =>
			loop(`a${n}`, `Loop ${n}`, {
				targets: Array.from({ length: 6 }, (_, i) => ({
					label: `${'x'.repeat(110)}${i}`,
					source: 'manual',
					actual: 1,
					target: 2,
				})),
				close_condition: 'y'.repeat(500),
			})
		mockResults.selectQueue = [
			[heavy(1), heavy(2), heavy(3)],
			Array.from({ length: 6 }, (_, i) => task(`b${i}`, `Task ${i}`)),
			[{ subjectType: null, subjectId: null }],
		]
		const block = await buildChatDrivesBlock(db, session, FRONTEND)
		expect(block.trim().length).toBeLessThanOrEqual(CHAT_DRIVES_MAX)
		expect(block).toContain('(more on the objects you drive)')
		expect(block).toContain('[Loop 1]')
	})
})

describe('buildRunDrivesBlock', () => {
	const run = { workspaceId: WS, actorId: ACTOR, initiatedFromObjectId: null }
	const bet = (id: string, title: string, content: string | null, metadata: unknown = null) => ({
		id,
		type: 'bet',
		title,
		status: 'active',
		metadata,
		content,
	})

	it('gives an agent that drives nothing no block', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [[], [], []] // driven loops, bets, other open objects
		expect(await buildRunDrivesBlock(db, run, FRONTEND)).toBe('')
	})

	it('shows a driven bet with its goal, targets and next step', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [
			[],
			[
				bet(
					'b1',
					'Sales restart',
					'Brief\n\n## Done when\n\nTen replies from named buyers.\n\n## Notes\n\nOther.',
					{ targets: [{ label: 'Replies', source: 'manual', actual: 2, target: 10 }] },
				),
			],
			[],
			[
				{
					status: 'open',
					action: 'Send the second round of emails',
					dueAt: new Date('2027-01-05T08:00:00Z'),
				},
			],
		]
		const block = await buildRunDrivesBlock(db, run, FRONTEND)
		expect(block).toContain('## What you drive')
		expect(block).toContain(`- [Sales restart](${objectUrl('b1')}) (active)`)
		expect(block).toContain('Goal: Ten replies from named buyers.')
		expect(block).not.toContain('Other.')
		expect(block).toContain('Targets: Replies: 2 of 10')
		expect(block).toContain(
			'Next step (open, due 2027-01-05 08:00 UTC): Send the second round of emails',
		)
	})

	it('says so when a bet has no goal written and no next step', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [[], [bet('b1', 'Sales restart', 'Just a brief.')], [], []]
		const block = await buildRunDrivesBlock(db, run, FRONTEND)
		expect(block).toContain('Goal: none written on it.')
		expect(block).toContain('Next step: none set. Set one before you end.')
	})

	it('lists the bet that woke the run first', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [
			[],
			[bet('b1', 'First bet', null), bet('b2', 'Woken bet', null)],
			[],
			[],
			[],
		]
		const block = await buildRunDrivesBlock(db, { ...run, initiatedFromObjectId: 'b2' }, FRONTEND)
		expect(block.indexOf('Woken bet')).toBeLessThan(block.indexOf('First bet'))
	})

	it('lists flows and open items next to the bets', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [
			[loop('a1', 'Events', { close_condition: 'The webinar has run.' })],
			[],
			[task('t1', 'Draft the invite')],
		]
		const block = await buildRunDrivesBlock(db, run, FRONTEND)
		expect(block).toContain(
			`- [Events](${objectUrl('a1')}) (supervised). Closes when: The webinar has run.`,
		)
		expect(block).toContain(`- [Draft the invite](${objectUrl('t1')}) (task, in_progress)`)
	})

	it('stays under the cap by dropping whole lines from the end, bets first', async () => {
		const { db, mockResults } = createTestContext()
		const heavyBet = (n: number) =>
			bet(`b${n}`, `Bet ${n}`, `## Done when\n\n${'x'.repeat(2000)}`, {
				targets: Array.from({ length: 4 }, (_, i) => ({
					label: `${'y'.repeat(100)}${i}`,
					source: 'manual',
					actual: 1,
					target: 2,
				})),
			})
		const heavyLoop = (n: number) =>
			loop(`a${n}`, `Loop ${n}`, {
				targets: Array.from({ length: 4 }, (_, i) => ({
					label: `${'z'.repeat(100)}${i}`,
					source: 'manual',
					actual: 1,
					target: 2,
				})),
				close_condition: 'w'.repeat(500),
			})
		mockResults.selectQueue = [
			[heavyLoop(1), heavyLoop(2), heavyLoop(3)],
			[heavyBet(1), heavyBet(2), heavyBet(3)],
			[],
			[],
			[],
			[],
		]
		const block = await buildRunDrivesBlock(db, run, FRONTEND)
		expect(block.trim().length).toBeLessThanOrEqual(RUN_DRIVES_MAX)
		expect(block).toContain('[Bet 1]')
		expect(block).toContain('(more on the objects you drive)')
	})
})
