// GET /api/search: seven sources, true counts and AND matching. The SQL here is
// new and uses correlated subqueries, so it is pinned against real Postgres
// (a mocked DB cannot catch unqualified-column bugs, see known-pitfalls.md).

import { authMiddleware } from '@maskin/auth'
import type { Database } from '@maskin/db'
import {
	conversationParticipants,
	conversations,
	files,
	messages,
	objects,
	triggers,
} from '@maskin/db/schema'
import type { SearchQuery, SearchResponse } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import {
	buildFile,
	buildObject,
	ensureWorkspaceMember,
	insertActor,
	insertConversation,
	insertTrigger,
	insertWorkspace,
} from '../factories'
import { jsonGet } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { default: searchRoutes } = await import('../../routes/search')
const { directPairKey } = await import('../../services/direct-chat')
const { SEARCH_SOURCES, runSearch } = await import('../../services/search')

// The actor seeded in global-setup's beforeAll.
const TEST_API_KEY = 'ank_testintegration'

/** Lets the clock move on so two writes never share a millisecond. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 15))

function query(overrides: Partial<SearchQuery> = {}): SearchQuery {
	return { sort: 'rel', limit: 150, ...overrides }
}

describe('GET /api/search against real Postgres', () => {
	let workspaceId: string
	let otherWorkspaceId: string
	let actorId: string
	let otherUserId: string

	beforeEach(async () => {
		actorId = getTestActorId()
		const other = await insertActor(db, { name: 'Other Person' })
		otherUserId = other.id
		workspaceId = (await insertWorkspace(db, actorId)).id
		otherWorkspaceId = (await insertWorkspace(db, actorId)).id
		await ensureWorkspaceMember(db, workspaceId, otherUserId)
	})

	const search = (overrides: Partial<SearchQuery> = {}, callerId = actorId) =>
		runSearch(db, { workspaceId, callerId }, query(overrides))

	async function seedObjects(
		type: string,
		status: string,
		count: number,
		title: (i: number) => string,
		workspace = workspaceId,
	) {
		const rows = Array.from({ length: count }, (_, i) =>
			buildObject({ workspaceId: workspace, createdBy: actorId, type, status, title: title(i) }),
		)
		for (let i = 0; i < rows.length; i += 100) {
			await db.insert(objects).values(rows.slice(i, i + 100))
		}
	}

	async function seedChat(
		title: string,
		participantIds: string[],
		overrides: Record<string, unknown> = {},
	) {
		const chat = await insertConversation(db, workspaceId, participantIds[0] as string, {
			title,
			...overrides,
		})
		await db.insert(conversationParticipants).values(
			participantIds.map((id) => ({
				conversationId: chat.id,
				actorId: id,
			})),
		)
		return chat
	}

	async function say(conversationId: string, from: string, content: string) {
		const [row] = await db
			.insert(messages)
			.values({ conversationId, actorId: from, content })
			.returning()
		await db
			.update(conversations)
			.set({ lastMessageAt: sql`now()` })
			.where(eq(conversations.id, conversationId))
		return row as { id: number }
	}

	it('counts every match above the cap and says the list was capped', async () => {
		await seedObjects('bet', 'active', 160, (i) => `widget bet ${i}`)

		const res = await search({ q: 'widget' })

		expect(res.total).toBe(160)
		expect(res.results).toHaveLength(150)
		expect(res.capped).toBe(true)
		expect(res.facets.types.bet).toBe(160)
	})

	it('counts past 20 objects and past 30 chats, the old browser limits', async () => {
		await seedObjects('task', 'todo', 45, (i) => `gadget task ${i}`)
		for (let i = 0; i < 35; i++) await seedChat(`gadget chat ${i}`, [actorId])

		const res = await search({ q: 'gadget', limit: 10 })

		expect(res.facets.types.task).toBe(45)
		expect(res.facets.types.chat).toBe(35)
		expect(res.total).toBe(80)
		expect(res.results).toHaveLength(10)
		expect(res.capped).toBe(true)
	})

	it('needs every typed word to match, not any of them', async () => {
		await seedObjects('company', 'customer', 1, () => 'Hans customer')
		await seedObjects('contact', 'qualified', 1, () => 'Hans only')
		await seedObjects('company', 'prospect', 1, () => 'Customer only')

		const both = await search({ q: 'hans customer' })
		expect(both.results.map((r) => r.title)).toEqual(['Hans customer'])
		expect(both.total).toBe(1)

		const one = await search({ q: 'hans' })
		expect(one.total).toBe(2)
	})

	it('matches short words and common words the objects search drops', async () => {
		await seedObjects('task', 'todo', 1, () => 'Fix the db')
		const res = await search({ q: 'db the' })
		expect(res.total).toBe(1)
	})

	it('reads LIKE wildcards in the query as plain characters', async () => {
		await seedObjects('task', 'todo', 1, () => '100% done')
		await seedObjects('task', 'todo', 1, () => 'Something else')
		expect((await search({ q: '%' })).total).toBe(1)
		expect((await search({ q: '_' })).total).toBe(0)
	})

	it('never returns another workspace or another users chat', async () => {
		await seedObjects('bet', 'active', 1, () => 'isolation bet')
		await seedObjects('bet', 'active', 3, () => 'isolation bet elsewhere', otherWorkspaceId)
		await seedChat('isolation mine', [actorId])
		await seedChat('isolation shared', [actorId, otherUserId])
		await seedChat('isolation private to other', [otherUserId])
		const left = await seedChat('isolation left', [actorId])
		await db
			.update(conversationParticipants)
			.set({ leftAt: new Date() })
			.where(eq(conversationParticipants.conversationId, left.id))

		const mine = await search({ q: 'isolation' })
		expect(mine.results.map((r) => r.title).sort()).toEqual([
			'isolation bet',
			'isolation mine',
			'isolation shared',
		])

		const theirs = await search({ q: 'isolation', types: ['chat'] }, otherUserId)
		expect(theirs.results.map((r) => r.title).sort()).toEqual([
			'isolation private to other',
			'isolation shared',
		])
	})

	it('finds a chat by participant name and by its latest message', async () => {
		const chat = await seedChat('Weekly sync', [actorId, otherUserId])
		await say(chat.id, otherUserId, 'the quarterly numbers look odd')
		await say(chat.id, otherUserId, 'please review the budget')

		// Chats only: the other user is also a member, so the people source finds them too.
		expect(
			(await search({ q: 'other person', types: ['chat'] })).results.map((r) => r.title),
		).toEqual(['Weekly sync'])
		expect((await search({ q: 'budget' })).total).toBe(1)
		const [row] = (await search({ q: 'budget' })).results
		expect(row?.snippet).toBe('please review the budget')
	})

	describe('participants filter', () => {
		let thirdId: string

		beforeEach(async () => {
			thirdId = (await insertActor(db, { name: 'Third Person' })).id
			await seedChat('pf with other', [actorId, otherUserId])
			await seedChat('pf with both', [actorId, otherUserId, thirdId])
			await seedChat('pf alone', [actorId])
			await seedChat('pf private', [otherUserId, thirdId])
			await seedObjects('bet', 'active', 1, () => 'pf bet')
		})

		it('keeps only chats the picked actor is in, and drops the other sources', async () => {
			const res = await search({ q: 'pf', participants: [otherUserId] })
			expect(res.results.map((r) => r.title).sort()).toEqual(['pf with both', 'pf with other'])
			expect(res.results.every((r) => r.group === 'chats')).toBe(true)
			expect(res.total).toBe(2)
			expect(res.facets.types.chat).toBe(2)
			expect(res.facets.types.bet ?? 0).toBe(0)
		})

		it('needs every picked actor to be in the chat', async () => {
			const res = await search({ q: 'pf', participants: [otherUserId, thirdId] })
			expect(res.results.map((r) => r.title)).toEqual(['pf with both'])
		})

		it('works with no words at all', async () => {
			const res = await search({ participants: [thirdId] })
			expect(res.results.map((r) => r.title)).toEqual(['pf with both'])
		})

		it('does not count an actor who left the chat', async () => {
			const chat = await seedChat('pf left', [actorId, otherUserId])
			await db
				.update(conversationParticipants)
				.set({ leftAt: new Date() })
				.where(
					and(
						eq(conversationParticipants.conversationId, chat.id),
						eq(conversationParticipants.actorId, otherUserId),
					),
				)
			const res = await search({ q: 'pf left', participants: [otherUserId] })
			expect(res.total).toBe(0)
		})

		it('never shows a chat the caller is not in, even with the actor picked', async () => {
			const res = await search({ q: 'pf private', participants: [thirdId] })
			expect(res.total).toBe(0)
		})

		it('applies to the second pass for typos too', async () => {
			await seedChat('Roadmapping sync', [actorId, otherUserId])
			await seedChat('Roadmapping solo', [actorId])
			await seedObjects('task', 'todo', 1, () => 'Roadmapping task')

			const res = await search({ q: 'roadmaping', participants: [otherUserId] })

			expect(res.results.map((r) => r.title)).toEqual(['Roadmapping sync'])
			expect(res.total).toBe(1)
			expect(res.facets.types.task ?? 0).toBe(0)
			// Without the participant, all three typo hits count.
			expect(res.relaxed?.withoutFilters).toBe(3)
		})

		it('leaves people out, since a person has no chat', async () => {
			const zelda = await insertActor(db, { name: 'Zelda Quill', email: 'zelda@omega.test' })
			await ensureWorkspaceMember(db, workspaceId, zelda.id)

			expect((await search({ q: 'zelda' })).results.map((r) => r.group)).toEqual(['people'])
			const res = await search({ q: 'zelda', participants: [otherUserId] })
			expect(res.total).toBe(0)
			expect(res.results).toEqual([])
		})

		it('lets the search-everything counts ignore the participant', async () => {
			const res = await search({ q: 'pf', participants: [thirdId] })
			expect(res.total).toBe(1)
			// 3 chats the caller is in, plus the bet. The status-only widening keeps the participant.
			expect(res.relaxed).toEqual({ withoutFilters: 4, withoutStatuses: 1 })
		})
	})

	describe('message text of a chat', () => {
		it('finds a chat by a word that is only in an older message, with that message as the snippet', async () => {
			const chat = await seedChat('Roadmap', [actorId])
			await say(chat.id, actorId, 'Stripe invoices fail on retry')
			await say(chat.id, actorId, 'anyway, lunch?')

			const res = await search({ q: 'stripe' })

			expect(res.total).toBe(1)
			expect(res.facets.types.chat).toBe(1)
			expect(res.partial).toEqual([])
			expect(res.results[0]?.snippet).toBe('Stripe invoices fail on retry')
		})

		it('needs every word somewhere in the chat, in any order, across title, people and messages', async () => {
			const chat = await seedChat('Pricing review', [actorId, otherUserId])
			await say(chat.id, actorId, 'Stripe invoices fail on retry')
			await say(chat.id, actorId, 'anyway, lunch?')
			await seedChat('Standup notes', [actorId])

			const ids = async (q: string) => (await search({ q })).results.map((r) => r.id)

			expect(await ids('invoices stripe')).toEqual([chat.id])
			// Two words that sit in two different messages.
			expect(await ids('stripe lunch')).toEqual([chat.id])
			// One in the title, one in a message, one in a person's name.
			expect(await ids('lunch pricing other')).toEqual([chat.id])
			// A word the chat never mentions rules it out.
			expect(await ids('stripe standup')).toEqual([])
			expect(await ids('zzzznothing')).toEqual([])
		})

		it('shows the newest message that holds a searched word, and the latest one for a title hit', async () => {
			const chat = await seedChat('Relaunch plan', [actorId])
			await say(chat.id, actorId, 'relaunch is slipping, first note')
			await say(chat.id, actorId, 'relaunch is slipping, second note')
			await say(chat.id, actorId, 'moving on')

			const [byMessage] = (await search({ q: 'slipping' })).results
			expect(byMessage?.snippet).toBe('relaunch is slipping, second note')

			// The title matches and no message holds the word: the latest message stays.
			const other = await seedChat('Offsite', [actorId])
			await say(other.id, actorId, 'booking the venue')
			const [byTitle] = (await search({ q: 'offsite' })).results
			expect(byTitle?.snippet).toBe('booking the venue')
		})

		it('ranks a title hit above a chat that only mentions the word', async () => {
			const mentioned = await seedChat('Standup', [actorId])
			await say(mentioned.id, actorId, 'relaunch is slipping')
			const titled = await seedChat('Relaunch plan', [actorId])
			await say(titled.id, actorId, 'nothing to see')
			await tick()
			// Make the message-only chat the newest one.
			await say(mentioned.id, actorId, 'relaunch again')

			const res = await search({ q: 'relaunch' })

			expect(res.results.map((r) => r.id)).toEqual([titled.id, mentioned.id])
		})

		it('ranks a chat found by a participant name above chats that only hold the letters', async () => {
			const cpo = await insertActor(db, { name: 'CPO', type: 'agent' })
			await ensureWorkspaceMember(db, workspaceId, cpo.id)
			const direct = await seedChat('', [actorId, cpo.id])
			await say(direct.id, actorId, 'morning')
			const inWord = await seedChat('Ascpo review', [actorId, otherUserId])
			await say(inWord.id, otherUserId, 'nothing here')
			await tick()
			// The word-only chat is the newest one.
			await say(inWord.id, otherUserId, 'still nothing')

			const res = await search({ q: 'cpo', types: ['chat'] })

			expect(res.results.map((r) => r.id)).toEqual([direct.id, inWord.id])
		})

		it('puts an unread chat before a read one of equal score', async () => {
			const cpo = await insertActor(db, { name: 'CPO', type: 'agent' })
			await ensureWorkspaceMember(db, workspaceId, cpo.id)
			const unread = await seedChat('', [actorId, cpo.id])
			await say(unread.id, cpo.id, 'a note for you')
			const read = await seedChat('', [actorId, cpo.id])
			await say(read.id, actorId, 'my own message')
			await tick()
			// The read chat is the newest one, so only the unread rule can put the other first.
			await say(read.id, actorId, 'one more of mine')

			const res = await search({ q: 'cpo', types: ['chat'] })

			expect(res.results.map((r) => r.id)).toEqual([unread.id, read.id])
		})

		it('puts the best match first whatever its kind, above chats that hold the letters inside a word', async () => {
			const cpo = await insertActor(db, { name: 'CPO', type: 'agent' })
			await ensureWorkspaceMember(db, workspaceId, cpo.id)
			const direct = await seedChat('', [actorId, cpo.id])
			await say(direct.id, actorId, 'morning')
			const inWord = await seedChat('Ascpo review', [actorId, otherUserId])
			await say(inWord.id, otherUserId, 'nothing here')
			await tick()
			// The in-word chat is the newest one, and the chats group comes before agents.
			await say(inWord.id, otherUserId, 'still nothing')

			const res = await search({ q: 'cpo' })

			expect(res.results.map((r) => r.id)).toEqual([cpo.id, direct.id, inWord.id])
		})

		it('ranks the start of a word above the same letters inside a word, across groups', async () => {
			const cco = await insertActor(db, { name: 'CCO', type: 'agent' })
			await ensureWorkspaceMember(db, workspaceId, cco.id)
			const accounting = await seedChat('Accounting', [actorId])
			await say(accounting.id, actorId, 'books')
			await seedObjects('task', 'todo', 1, () => 'Accounting cleanup')
			const ccoPlan = await seedChat('CCO plan', [actorId])
			await say(ccoPlan.id, actorId, 'plan')
			await tick()
			// The in-word chat is the newest one.
			await say(accounting.id, actorId, 'more books')

			const res = await search({ q: 'cco' })

			expect(res.results.map((r) => r.title)).toEqual([
				'CCO',
				'CCO plan',
				'Accounting',
				'Accounting cleanup',
			])
		})

		it('ranks a word start above letters inside a word within one group', async () => {
			await seedObjects('task', 'todo', 1, () => 'Reaccounting of fees and other long titles')
			await seedObjects('task', 'todo', 1, () => 'Account review of fees and other long titles')

			const res = await search({ q: 'acc' })

			expect(res.results.map((r) => r.title)).toEqual([
				'Account review of fees and other long titles',
				'Reaccounting of fees and other long titles',
			])
		})

		it('ranks open items above done ones and archived last when the match is the same', async () => {
			// The done and archived ones are the newest, so only the status rule can put the open ones first.
			const make = (status: string, minutesAgo: number) =>
				buildObject({
					workspaceId,
					createdBy: actorId,
					type: 'task',
					status,
					title: 'Quarterly report',
					updatedAt: new Date(Date.now() - minutesAgo * 60_000),
				})
			const needsYou = make('in_review', 4)
			const inProgress = make('in_progress', 3)
			const done = make('done', 2)
			const archived = make('discarded', 1)
			await db.insert(objects).values([archived, done, inProgress, needsYou])

			const res = await search({
				q: 'quarterly report',
				statuses: ['needs_you', 'in_progress', 'new', 'done', 'archived'],
			})

			expect(res.results.map((r) => r.id)).toEqual([
				needsYou.id,
				inProgress.id,
				done.id,
				archived.id,
			])
		})

		it('lets a better title match beat an open status', async () => {
			await seedObjects('task', 'in_progress', 1, () => 'Review of the quarterly numbers')
			await seedObjects('task', 'done', 1, () => 'Quarterly review')

			const res = await search({ q: 'quarterly' })

			// Both hit a whole word, but the shorter title scores higher; status only breaks ties.
			expect(res.results.map((r) => r.title)).toEqual([
				'Quarterly review',
				'Review of the quarterly numbers',
			])
		})

		it('shares the rows across groups with per_group, and fills the room when a group is short', async () => {
			const cpo = await insertActor(db, { name: 'CPO', type: 'agent' })
			await ensureWorkspaceMember(db, workspaceId, cpo.id)
			for (let i = 0; i < 4; i++) await seedChat(`Chat ${i}`, [actorId, cpo.id])

			const shared = await search({ q: 'cpo', limit: 4, per_group: 3 })
			// The agent named CPO is the best match, so it leads; the chats are capped at three.
			expect(shared.results.map((r) => r.group)).toEqual(['agents', 'chats', 'chats', 'chats'])

			const filled = await search({ q: 'cpo', types: ['chat'], limit: 4, per_group: 3 })
			expect(filled.results).toHaveLength(4)
		})

		it('reads LIKE wildcards in a word as plain characters inside messages', async () => {
			const chat = await seedChat('Numbers', [actorId])
			await say(chat.id, actorId, 'we are 100% sure')
			await say(chat.id, actorId, 'anyway')

			expect((await search({ q: '0% su' })).total).toBe(1)
			expect((await search({ q: 'sur_' })).total).toBe(0)
		})

		it('never reads messages of a chat the caller is not in, or of another workspace', async () => {
			const mine = await seedChat('Mine', [actorId])
			await say(mine.id, actorId, 'unique-zebra here')
			await say(mine.id, actorId, 'later')
			const theirs = await seedChat('Theirs', [otherUserId])
			await say(theirs.id, otherUserId, 'unique-zebra there')
			await say(theirs.id, otherUserId, 'later')

			expect((await search({ q: 'unique-zebra' })).results.map((r) => r.id)).toEqual([mine.id])
			expect(
				(
					await runSearch(
						db,
						{ workspaceId: otherWorkspaceId, callerId: actorId },
						query({ q: 'unique-zebra' }),
					)
				).total,
			).toBe(0)
		})

		it('checks messages only in the newest chats past the cap, and reports the source as partial', async () => {
			const old = await seedChat('Old chat', [actorId])
			await say(old.id, actorId, 'ancient-llama is here')
			await say(old.id, actorId, 'later')
			await tick()
			const fresh = await seedChat('Fresh chat', [actorId])
			await say(fresh.id, actorId, 'ancient-llama too')
			await say(fresh.id, actorId, 'later')
			// A scan cap of 1 chat: only the newest one has its messages read.
			const chats = SEARCH_SOURCES.find((s) => s.key === 'chats') as (typeof SEARCH_SOURCES)[number]
			const capped = SEARCH_SOURCES.map((source) =>
				source.key === 'chats'
					? {
							...chats,
							// The real count is against the real cap, so drop it: the partial flag then reads
							// these capped candidates.
							overScanCap: undefined,
							candidates: (ctx: Parameters<typeof chats.candidates>[0]) => sql`
								SELECT c2.id, c2.type, c2.title, c2.rank_title, c2.sub, c2.body, c2.status, c2.archived, c2.last_read, c2.updated_at,
									(row_number() OVER (ORDER BY c2.updated_at DESC NULLS LAST, c2.id) <= 1) AS deep
								FROM (${chats.candidates(ctx)}) c2`,
						}
					: source,
			)

			const res = await runSearch(
				db,
				{ workspaceId, callerId: actorId },
				query({ q: 'ancient-llama' }),
				capped,
			)

			expect(res.results.map((r) => r.id)).toEqual([fresh.id])
			expect(res.partial).toEqual(['chats'])
			// Title and people still reach the older chat.
			const byTitle = await runSearch(
				db,
				{ workspaceId, callerId: actorId },
				query({ q: 'old chat' }),
				capped,
			)
			expect(byTitle.results.map((r) => r.id)).toEqual([old.id])
		})

		it('reports the chats as partial once the caller has more than 2000 chats, with the real count', async () => {
			const seed = async (count: number) => {
				const rows = await db
					.insert(conversations)
					.values(
						Array.from({ length: count }, (_, i) => ({
							workspaceId,
							createdBy: actorId,
							title: `Capcount chat ${i}`,
						})),
					)
					.returning({ id: conversations.id })
				await db
					.insert(conversationParticipants)
					.values(rows.map((row) => ({ conversationId: row.id, actorId })))
			}

			await seed(2000)
			expect((await search({ q: 'capcount' })).partial).toEqual([])

			await seed(1)
			expect((await search({ q: 'capcount' })).partial).toEqual(['chats'])
		}, 60_000)

		it('does not report partial for a search with no words', async () => {
			await seedChat('Anything', [actorId])
			expect((await search({})).partial).toEqual([])
		})

		it('counts a chat found through an older message once when the typo pass runs too', async () => {
			const chat = await seedChat('Roadmapping sync', [actorId])
			await say(chat.id, actorId, 'the roadmaping doc is stale')
			await say(chat.id, actorId, 'anyway, lunch?')

			// "roadmaping" is exact in a message (strict hit) and a typo of the title (typo hit).
			const res = await search({ q: 'roadmaping' })

			expect(res.results.map((r) => r.id)).toEqual([chat.id])
			expect(res.total).toBe(1)
			expect(res.facets.types.chat).toBe(1)
		})

		it('keeps the participant filter working next to the message text', async () => {
			const chat = await seedChat('Planning', [actorId, otherUserId])
			await say(chat.id, actorId, 'the zebra budget is late')
			await say(chat.id, actorId, 'anyway')
			const solo = await seedChat('Solo planning', [actorId])
			await say(solo.id, actorId, 'the zebra budget too')
			await say(solo.id, actorId, 'anyway')

			const res = await search({ q: 'zebra', participants: [otherUserId] })

			expect(res.results.map((r) => r.id)).toEqual([chat.id])
			expect(res.total).toBe(1)
		})
	})

	it('cuts snippets to 160 characters', async () => {
		await seedObjects('knowledge', 'validated', 1, () => 'long body note')
		await db
			.update(objects)
			.set({ content: `long ${'x'.repeat(500)}` })
			.where(eq(objects.title, 'long body note'))
		const [row] = (await search({ q: 'long body' })).results
		expect(row?.snippet).toHaveLength(160)
	})

	describe('status groups and facets', () => {
		beforeEach(async () => {
			await seedObjects('bet', 'active', 3, (i) => `zeta bet ${i}`)
			await seedObjects('task', 'in_review', 2, (i) => `zeta review ${i}`)
			await seedObjects('task', 'done', 1, () => 'zeta done')
			await seedObjects('insight', 'new', 1, () => 'zeta insight')
		})

		it('counts types over the text only, so chips keep their numbers', async () => {
			const res = await search({ q: 'zeta', types: ['task'] })
			expect(res.total).toBe(3)
			expect(res.facets.types).toMatchObject({ bet: 3, task: 3, insight: 1, chat: 0, loop: 0 })
			expect(res.facets.types).toMatchObject({ agent: 0, automation: 0 })
		})

		it('counts statuses over the text plus the selected types', async () => {
			const res = await search({ q: 'zeta', types: ['task'] })
			expect(res.facets.statuses).toEqual({
				needs_you: 2,
				in_progress: 0,
				new: 0,
				done: 1,
				archived: 0,
			})
		})

		it('does not let the status filter change the status or type facets', async () => {
			const res = await search({ q: 'zeta', statuses: ['done'] })
			expect(res.total).toBe(1)
			expect(res.results[0]?.title).toBe('zeta done')
			expect(res.facets.statuses).toEqual({
				needs_you: 2,
				in_progress: 3,
				new: 1,
				done: 1,
				archived: 0,
			})
			expect(res.facets.types).toMatchObject({ bet: 3, task: 3, insight: 1 })
		})

		it('reports what dropping the filters would give', async () => {
			const res = await search({ q: 'zeta', types: ['task'], statuses: ['new'] })
			expect(res.total).toBe(0)
			expect(res.relaxed).toEqual({ withoutFilters: 7, withoutStatuses: 3 })
		})

		it('stamps the raw status and its group on every row', async () => {
			const res = await search({ q: 'zeta review' })
			expect(res.results.map((r) => [r.status, r.statusGroup])).toEqual([
				['in_review', 'needs_you'],
				['in_review', 'needs_you'],
			])
		})
	})

	it('hides archived rows unless the archived group is selected, but counts them in the chip', async () => {
		await seedObjects('bet', 'archived', 2, (i) => `omega old ${i}`)
		await seedObjects('bet', 'active', 1, () => 'omega live')
		await seedObjects('bet', 'paused', 1, () => 'omega paused')
		const archivedChat = await seedChat('omega chat archived', [actorId])
		await db
			.update(conversationParticipants)
			.set({ archived: true })
			.where(eq(conversationParticipants.conversationId, archivedChat.id))

		const hidden = await search({ q: 'omega' })
		expect(hidden.results.map((r) => r.title).sort()).toEqual(['omega live', 'omega paused'])
		expect(hidden.total).toBe(2)
		// Paused is not the literal archived status, so it stays visible; the chip shows the true count.
		expect(hidden.facets.statuses.archived).toBe(4)
		expect(hidden.relaxed.withoutFilters).toBe(2)

		const shown = await search({ q: 'omega', statuses: ['archived'] })
		expect(shown.total).toBe(4)
		expect(shown.results.map((r) => r.title).sort()).toEqual([
			'omega chat archived',
			'omega old 0',
			'omega old 1',
			'omega paused',
		])
	})

	it('filters on updated_after for every source', async () => {
		const agent = await insertActor(db, { type: 'agent', name: 'sigma agent', agentState: 'idle' })
		await ensureWorkspaceMember(db, workspaceId, agent.id)
		await insertTrigger(db, workspaceId, actorId, agent.id, { name: 'sigma automation' })
		await seedObjects('task', 'todo', 1, () => 'sigma task')
		await seedChat('sigma chat', [actorId])

		const before = await search({ q: 'sigma' })
		expect(before.total).toBe(4)

		const cutoff = new Date(Date.now() + 60_000)
		const none = await search({ q: 'sigma', updated_after: cutoff.toISOString() })
		expect(none.total).toBe(0)
		expect(none.results).toEqual([])

		const old = new Date(Date.now() - 3 * 24 * 3_600_000)
		await db.update(objects).set({ updatedAt: old }).where(eq(objects.title, 'sigma task'))
		await db.update(triggers).set({ updatedAt: old }).where(eq(triggers.name, 'sigma automation'))
		const recent = await search({
			q: 'sigma',
			updated_after: new Date(Date.now() - 24 * 3_600_000).toISOString(),
		})
		expect(recent.results.map((r) => r.title).sort()).toEqual(['sigma agent', 'sigma chat'])
		expect(recent.total).toBe(2)
		// The facets ignore the Updated filter.
		expect(recent.facets.types.task).toBe(1)
	})

	it('puts the just-edited object, automation, agent and chat first under recent sort', async () => {
		const agent = await insertActor(db, { type: 'agent', name: 'tau agent', agentState: 'idle' })
		await ensureWorkspaceMember(db, workspaceId, agent.id)
		await insertTrigger(db, workspaceId, actorId, agent.id, { name: 'tau automation' })
		await seedObjects('task', 'todo', 1, () => 'tau task')
		const chat = await seedChat('tau chat', [actorId])

		const day = 24 * 3_600_000
		const stamp = (days: number) => new Date(Date.now() - days * day)
		await db
			.update(objects)
			.set({ updatedAt: stamp(5) })
			.where(eq(objects.title, 'tau task'))
		await db
			.update(triggers)
			.set({ updatedAt: stamp(4) })
			.where(eq(triggers.name, 'tau automation'))
		await db.execute(sql`UPDATE actors SET updated_at = ${stamp(3).toISOString()}::timestamptz,
			agent_state_updated_at = NULL WHERE id = ${agent.id}`)
		await db
			.update(conversations)
			.set({ lastMessageAt: stamp(2) })
			.where(eq(conversations.id, chat.id))

		const sorted = await search({ q: 'tau', sort: 'recent' })
		expect(sorted.results.map((r) => r.title)).toEqual([
			'tau chat',
			'tau agent',
			'tau automation',
			'tau task',
		])

		// A new chat message moves the chat to the front again, an agent state change the agent.
		await tick()
		await db.update(objects).set({ updatedAt: new Date() }).where(eq(objects.title, 'tau task'))
		const touched = await search({ q: 'tau', sort: 'recent' })
		expect(touched.results[0]?.title).toBe('tau task')
		await tick()
		await say(chat.id, actorId, 'ping')
		const pinged = await search({ q: 'tau', sort: 'recent' })
		expect(pinged.results[0]?.title).toBe('tau chat')
		expect(pinged.results.every((r) => r.updatedAt !== null)).toBe(true)
		await tick()
		await db.execute(sql`UPDATE actors SET agent_state_updated_at = now() WHERE id = ${agent.id}`)
		expect((await search({ q: 'tau', sort: 'recent' })).results[0]?.title).toBe('tau agent')
	})

	it('sorts A to Z by title', async () => {
		await seedObjects('task', 'todo', 1, () => 'beta item')
		await seedObjects('task', 'todo', 1, () => 'Alpha item')
		await seedChat('gamma item', [actorId])
		const res = await search({ q: 'item', sort: 'az' })
		expect(res.results.map((r) => r.title)).toEqual(['Alpha item', 'beta item', 'gamma item'])
	})

	it('ranks title hits above body hits, in a fixed group order, under relevance sort', async () => {
		await seedObjects('task', 'todo', 1, () => 'unrelated')
		await db
			.update(objects)
			.set({ content: 'mentions kappa once' })
			.where(eq(objects.title, 'unrelated'))
		// A read chat is in the done status group, so the task is done too: the group order is only
		// seen when the match and the status group are the same.
		await seedObjects('task', 'done', 1, () => 'kappa task')
		await seedChat('kappa chat', [actorId])
		const res = await search({ q: 'kappa' })
		expect(res.results.map((r) => r.group)).toEqual(['chats', 'objects', 'objects'])
		expect(res.results.map((r) => r.title)).toEqual(['kappa chat', 'kappa task', 'unrelated'])
	})

	it('derives chat status from the callers read position', async () => {
		const chat = await seedChat('status chat', [actorId, otherUserId])
		const message = await say(chat.id, otherUserId, 'hello')

		const unread = (await search({ q: 'status chat' })).results[0]
		expect([unread?.status, unread?.statusGroup]).toEqual(['unread', 'new'])

		await db
			.update(conversationParticipants)
			.set({ lastReadMessageId: message.id })
			.where(eq(conversationParticipants.conversationId, chat.id))
		const read = (await search({ q: 'status chat' })).results[0]
		expect([read?.status, read?.statusGroup]).toEqual(['read', 'done'])

		// The other users own message is never unread for them.
		const theirs = (await search({ q: 'status chat' }, otherUserId)).results[0]
		expect(theirs?.status).toBe('read')
	})

	it('maps agent state and automation enabled to status groups', async () => {
		const failed = await insertActor(db, {
			type: 'agent',
			name: 'psi failed',
			agentState: 'failed',
		})
		const running = await insertActor(db, {
			type: 'agent',
			name: 'psi running',
			agentState: 'running',
		})
		await ensureWorkspaceMember(db, workspaceId, failed.id)
		await ensureWorkspaceMember(db, workspaceId, running.id)
		await insertTrigger(db, workspaceId, actorId, running.id, { name: 'psi off', enabled: false })
		await insertTrigger(db, workspaceId, actorId, running.id, { name: 'psi on', enabled: true })
		// An agent in another workspace must not show.
		const stranger = await insertActor(db, { type: 'agent', name: 'psi stranger' })
		await ensureWorkspaceMember(db, otherWorkspaceId, stranger.id)

		const res = await search({ q: 'psi' })
		const byTitle = Object.fromEntries(res.results.map((r) => [r.title, r.statusGroup]))
		expect(byTitle).toEqual({
			'psi failed': 'needs_you',
			'psi running': 'in_progress',
			'psi on': 'in_progress',
			'psi off': 'archived',
		})
		expect(res.facets.statuses.archived).toBe(1)
	})

	describe('people', () => {
		let magnusId: string

		beforeEach(async () => {
			const magnus = await insertActor(db, { name: 'Magnus Nodegard', email: 'magnus@omega.test' })
			magnusId = magnus.id
			await ensureWorkspaceMember(db, workspaceId, magnusId)
		})

		it('finds a member by name in the people group, with the email as the sub line', async () => {
			const res = await search({ q: 'magnus' })
			expect(res.results).toHaveLength(1)
			expect(res.results[0]).toMatchObject({
				id: magnusId,
				group: 'people',
				type: 'person',
				title: 'Magnus Nodegard',
				sub: 'magnus@omega.test',
				status: 'member',
			})
			expect(res.facets.types.person).toBe(1)
		})

		it('matches the name in any word order and part of the email', async () => {
			const reversed = await search({ q: 'nodegard magnus' })
			expect(reversed.results.map((r) => r.id)).toEqual([magnusId])

			const byEmail = await search({ q: 'omega.test' })
			expect(byEmail.results.map((r) => r.id)).toEqual([magnusId])

			const nameAndEmail = await search({ q: 'nodegard omega' })
			expect(nameAndEmail.results.map((r) => r.id)).toEqual([magnusId])
		})

		it('never returns agents, people from other workspaces or people who are not members', async () => {
			const agent = await insertActor(db, { type: 'agent', name: 'Magnus Bot' })
			await ensureWorkspaceMember(db, workspaceId, agent.id)
			const elsewhere = await insertActor(db, { name: 'Magnus Elsewhere' })
			await ensureWorkspaceMember(db, otherWorkspaceId, elsewhere.id)
			await insertActor(db, { name: 'Magnus Outsider' })

			const res = await search({ q: 'magnus', types: ['person'] })
			expect(res.results.map((r) => r.id)).toEqual([magnusId])

			const all = await search({ q: 'magnus' })
			expect(all.results.map((r) => [r.group, r.title])).toEqual([
				['agents', 'Magnus Bot'],
				['people', 'Magnus Nodegard'],
			])
		})

		it('is hidden by any status filter and stays out of the status counts', async () => {
			const filtered = await search({ q: 'magnus', statuses: ['in_progress'] })
			expect(filtered.results).toEqual([])
			expect(filtered.total).toBe(0)

			const open = await search({ q: 'magnus' })
			expect(open.total).toBe(1)
			expect(open.facets.statuses).toEqual({
				needs_you: 0,
				in_progress: 0,
				new: 0,
				done: 0,
				archived: 0,
			})
			// Dropping the status filter would bring the person back.
			expect(filtered.relaxed).toEqual({ withoutFilters: 1, withoutStatuses: 1 })
		})

		it('counts under the person type chip and filters with it', async () => {
			await seedObjects('task', 'todo', 2, (i) => `magnus task ${i}`)

			const res = await search({ q: 'magnus' })
			expect(res.facets.types).toMatchObject({ person: 1, task: 2 })

			const onlyPeople = await search({ q: 'magnus', types: ['person'] })
			expect(onlyPeople.results.map((r) => r.group)).toEqual(['people'])
			expect(onlyPeople.total).toBe(1)
		})

		it('lists a person before an object that only has the name inside a longer title', async () => {
			await seedObjects('task', 'todo', 1, () => 'Magnus Nodegard follow-up task')
			const res = await search({ q: 'magnus' })
			expect(res.results.map((r) => r.group)).toEqual(['people', 'objects'])
		})
	})

	describe('launcher: a teammate first', () => {
		let magnusId: string

		beforeEach(async () => {
			const magnus = await insertActor(db, { name: 'Magnus Nodegard', email: 'magnus@omega.test' })
			magnusId = magnus.id
			await ensureWorkspaceMember(db, workspaceId, magnusId)
		})

		const launcher = (q = 'magnus') => search({ q, limit: 6, per_group: 3 })

		it('puts the direct message first, above chats titled with the name and past the per-group cap', async () => {
			for (let i = 0; i < 4; i++) await seedChat(`Magnus sync ${i}`, [actorId, otherUserId])
			const dm = await seedChat('Magnus', [actorId, magnusId], {
				directPairKey: directPairKey(actorId, magnusId),
			})
			await say(dm.id, magnusId, 'See you at ten')
			await say(dm.id, actorId, 'Booked the room')

			const res = await launcher()
			expect(res.results[0]).toMatchObject({
				id: dm.id,
				group: 'chats',
				type: 'direct_message',
				title: 'Magnus Nodegard',
				snippet: 'You: Booked the room',
			})
			expect(res.results[0]?.updatedAt).not.toBeNull()
			// The direct message takes no chat's place: all four titled chats still follow it (the room
			// the cap leaves is filled), and nobody shows twice.
			expect(res.results.map((r) => r.type)).toEqual([
				'direct_message',
				'chat',
				'chat',
				'chat',
				'chat',
			])
			expect(res.results.filter((r) => r.id === dm.id)).toHaveLength(1)
			expect(res.results.some((r) => r.id === magnusId)).toBe(false)
		})

		it("shows the teammate's own last message without the You prefix", async () => {
			const dm = await seedChat('Magnus', [actorId, magnusId], {
				directPairKey: directPairKey(actorId, magnusId),
			})
			await say(dm.id, magnusId, 'See you at ten')

			const res = await launcher()
			expect(res.results[0]).toMatchObject({ type: 'direct_message', snippet: 'See you at ten' })
		})

		it('offers Start a chat when there is no direct message, as one person row', async () => {
			const res = await launcher()
			expect(res.results).toHaveLength(1)
			expect(res.results[0]).toMatchObject({
				id: magnusId,
				group: 'people',
				type: 'start_chat',
				title: 'Magnus Nodegard',
			})
		})

		it('does not take a topical chat with the same two people for the direct message', async () => {
			await seedChat('Magnus and me', [actorId, magnusId])
			const res = await launcher()
			expect(res.results[0]).toMatchObject({ id: magnusId, type: 'start_chat' })
			expect(res.results[1]).toMatchObject({ group: 'chats', type: 'chat' })
		})

		it('does not take a direct message that a third person has joined', async () => {
			const dm = await seedChat('Magnus', [actorId, magnusId, otherUserId], {
				directPairKey: directPairKey(actorId, magnusId),
			})
			const res = await launcher()
			expect(res.results[0]).toMatchObject({ id: magnusId, type: 'start_chat' })
			expect(res.results.find((r) => r.id === dm.id)?.type).toBe('chat')
		})

		it('needs the name to match at the start of a word', async () => {
			const res = await launcher('agnus')
			expect(res.results.every((r) => r.type !== 'start_chat' && r.type !== 'direct_message')).toBe(
				true,
			)
		})

		it('leaves the caller out of their own results', async () => {
			const res = await search({ q: 'magnus', limit: 6, per_group: 3 }, magnusId)
			expect(res.results.some((r) => r.type === 'start_chat')).toBe(false)
		})

		it('lists CRM contacts last', async () => {
			await seedObjects('contact', 'active', 1, () => 'Magnus Hansen')
			await seedObjects('bet', 'active', 1, () => 'Magnus rollout')
			await seedChat('Magnus sync', [actorId, otherUserId])

			const res = await launcher()
			const types = res.results.map((r) => r.type)
			expect(types[types.length - 1]).toBe('contact')
			expect(types.indexOf('bet')).toBeLessThan(types.indexOf('contact'))
		})

		it('only applies to the launcher, not to the search page or a filtered search', async () => {
			const page = await search({ q: 'magnus' })
			expect(page.results.map((r) => r.type)).toEqual(['person'])
			const filtered = await search({ q: 'magnus', limit: 6, per_group: 3, types: ['person'] })
			expect(filtered.results.map((r) => r.type)).toEqual(['person'])
		})
	})

	it('lists loops under their own group and type', async () => {
		await seedObjects('loop', 'live', 1, () => 'rho loop')
		await seedObjects('task', 'todo', 1, () => 'rho task')
		const res = await search({ q: 'rho', types: ['loop'] })
		expect(res.results.map((r) => [r.group, r.type])).toEqual([['loops', 'loop']])
		expect(res.facets.types).toMatchObject({ loop: 1, task: 1 })
	})

	it('answers 200 with the failed source in partial when one source breaks', async () => {
		await seedObjects('task', 'todo', 2, (i) => `lambda task ${i}`)
		await seedChat('lambda chat', [actorId])
		const sources = SEARCH_SOURCES.map((source) =>
			source.key === 'automations'
				? { ...source, candidates: () => sql`SELECT * FROM table_that_does_not_exist` }
				: source,
		)

		const res = await runSearch(
			db,
			{ workspaceId, callerId: actorId },
			query({ q: 'lambda' }),
			sources,
		)

		expect(res.partial).toEqual(['automations'])
		expect(res.total).toBe(3)
		expect(res.facets.types.automation).toBeUndefined()
		expect(res.facets.types.task).toBe(2)
	})

	describe('second pass for typos', () => {
		it('finds an object, an agent and a chat by a one-letter typo of the title', async () => {
			await seedObjects('task', 'todo', 1, () => 'Quarterly roadmap')
			const agent = await insertActor(db, { type: 'agent', name: 'Magnus helper' })
			await ensureWorkspaceMember(db, workspaceId, agent.id)
			await seedChat('Budget review', [actorId])

			expect((await search({ q: 'qaurterly' })).results.map((r) => r.title)).toEqual([
				'Quarterly roadmap',
			])
			const byAgent = await search({ q: 'mgnus' })
			expect(byAgent.results.map((r) => [r.group, r.title])).toEqual([['agents', 'Magnus helper']])
			expect((await search({ q: 'budgat' })).results.map((r) => r.title)).toEqual(['Budget review'])
		})

		it('counts the hits in total and facets, and puts them below exact hits', async () => {
			await seedObjects('task', 'todo', 1, () => 'Magnus plan')
			await tick()
			// Newer than the exact hit, so recency alone would put it first.
			await seedObjects('task', 'todo', 1, () => 'Mgnus note')

			const res = await search({ q: 'magnus' })

			expect(res.results.map((r) => r.title)).toEqual(['Magnus plan', 'Mgnus note'])
			expect(res.total).toBe(2)
			expect(res.facets.types.task).toBe(2)
			expect(res.facets.statuses.new).toBe(2)
			expect(res.capped).toBe(false)
			expect(res.partial).toEqual([])
		})

		it('lists the closest spelling first among typo hits', async () => {
			await seedObjects('task', 'todo', 1, () => 'Quarterlyy plan')
			await seedObjects('task', 'todo', 1, () => 'Qarterly plan')
			await seedObjects('task', 'todo', 1, () => 'Quarterly plan')

			const res = await search({ q: 'quartrly' })

			expect(res.results).toHaveLength(3)
			expect(res.results[0]?.title).toBe('Quarterly plan')
		})

		it('does not run when the strict search found enough rows', async () => {
			await seedObjects('task', 'todo', 5, (i) => `widget task ${i}`)
			await seedObjects('task', 'todo', 1, () => 'widgte typo')

			const res = await search({ q: 'widget' })

			expect(res.total).toBe(5)
			expect(res.results.map((r) => r.title)).not.toContain('widgte typo')
		})

		it('does not forgive typos in words of three letters or fewer', async () => {
			await seedObjects('task', 'todo', 1, () => 'cut the cord')
			expect((await search({ q: 'cat' })).total).toBe(0)
		})

		it('counts a row once when it also matches the strict way through its text', async () => {
			// Title misspelled, but the body holds the word, so the strict pass counted it.
			await seedObjects('task', 'todo', 1, () => 'Mgnus')
			await db
				.update(objects)
				.set({ content: 'notes about magnus' })
				.where(eq(objects.title, 'Mgnus'))

			const res = await search({ q: 'magnus' })

			expect(res.results.map((r) => r.title)).toEqual(['Mgnus'])
			expect(res.total).toBe(1)
			expect(res.facets.types.task).toBe(1)
		})

		it('keeps hits out of the list when a filter hides them but still counts them', async () => {
			await seedObjects('task', 'todo', 1, () => 'Quarterly roadmap')
			await seedObjects('bet', 'active', 1, () => 'Quarterly goals')

			const res = await search({ q: 'qaurterly', types: ['bet'] })

			expect(res.results.map((r) => r.title)).toEqual(['Quarterly goals'])
			expect(res.total).toBe(1)
			expect(res.facets.types).toMatchObject({ task: 1, bet: 1 })
		})

		it('hides archived hits unless the archived group is selected', async () => {
			await seedObjects('task', 'archived', 1, () => 'Quarterly roadmap')

			expect((await search({ q: 'qaurterly' })).total).toBe(0)
			expect((await search({ q: 'qaurterly', statuses: ['archived'] })).total).toBe(1)
		})

		it('reads only titles and names, not text in the body', async () => {
			await seedObjects('task', 'todo', 1, () => 'Unrelated')
			await db
				.update(objects)
				.set({ content: 'notes about quarterly planning' })
				.where(eq(objects.title, 'Unrelated'))

			expect((await search({ q: 'qaurterly' })).total).toBe(0)
		})

		it('keeps the strict answer and lists the source as partial when it holds more than the cap', async () => {
			await seedObjects('task', 'todo', 5001, (i) => `filler ${i}`)
			await seedObjects('task', 'todo', 1, () => 'Quarterly roadmap')

			const res = await search({ q: 'qaurterly' })

			expect(res.partial).toEqual(['objects'])
		}, 60_000)

		it('still finds typos in the other sources when one source breaks', async () => {
			await seedObjects('task', 'todo', 1, () => 'Quarterly roadmap')
			await seedChat('Quarterly sync', [actorId])
			const sources = SEARCH_SOURCES.map((source) => ({
				...source,
				candidates: (ctx: Parameters<typeof source.candidates>[0]) =>
					source.key === 'automations'
						? sql`SELECT * FROM table_that_does_not_exist`
						: source.candidates(ctx),
			}))

			const res = await runSearch(
				db,
				{ workspaceId, callerId: actorId },
				query({ q: 'qaurterly' }),
				sources,
			)

			expect(res.partial).toEqual(['automations'])
			expect(res.results.map((r) => r.title).sort()).toEqual([
				'Quarterly roadmap',
				'Quarterly sync',
			])
		})
	})

	describe('work done per row', () => {
		// A deliberate division by zero stands in for the costly part. If the search reaches it for a row
		// it should have skipped, the source throws and is reported as partial.
		const boom = sql`(1 / (length(s.title) - length(s.title)))`

		it('works out a chat unread flag for the matched chats only', async () => {
			await seedChat('Poison chat', [actorId])
			const hit = await seedChat('Gizmo chat', [actorId])
			await say(hit.id, otherUserId, 'hello')
			const chats = SEARCH_SOURCES.find((s) => s.key === 'chats') as (typeof SEARCH_SOURCES)[number]
			const sources = SEARCH_SOURCES.map((source) =>
				source.key === 'chats'
					? {
							...chats,
							lateStatus: () =>
								sql`CASE WHEN s.title = 'Poison chat' THEN ${boom}::text ELSE 'read' END`,
						}
					: source,
			)

			const res = await runSearch(
				db,
				{ workspaceId, callerId: actorId },
				query({ q: 'gizmo' }),
				sources,
			)

			expect(res.partial).toEqual([])
			expect(res.results.map((r) => r.id)).toEqual([hit.id])
			// The chat is unread in the data, so 'read' can only come from the late status.
			expect(res.results[0]?.status).toBe('read')
		})

		it('stops at the first word a row misses, so later words are not looked up for it', async () => {
			await seedObjects('task', 'todo', 3, (i) => `plain task ${i}`)
			const objectsSource = SEARCH_SOURCES.find(
				(s) => s.key === 'objects',
			) as (typeof SEARCH_SOURCES)[number]
			// The second word reaches the stand-in through the deep text, which only chats have by default.
			const sources = [
				{
					...objectsSource,
					candidates: (ctx: Parameters<typeof objectsSource.candidates>[0]) => sql`
						SELECT o2.id, o2.type, o2.title, o2.sub, o2.body, o2.status, o2.updated_at, true AS deep
						FROM (${objectsSource.candidates(ctx)}) o2`,
					deepHit: (pattern: string) =>
						sql`(CASE WHEN ${pattern}::text = '%plain%' THEN ${boom} > 0 ELSE false END)`,
				},
			]

			// "nosuchword" misses every row, so "plain" is never looked up for them.
			const res = await runSearch(
				db,
				{ workspaceId, callerId: actorId },
				query({ q: 'nosuchword plain' }),
				sources,
			)

			expect(res.partial).toEqual([])
			expect(res.total).toBe(0)
		})
	})

	describe('over HTTP with the real auth middleware', () => {
		function createApp() {
			const app = new Hono<{ Variables: { db: Database; actorId: string; actorType: string } }>()
			app.use('*', async (c, next) => {
				c.set('db', db)
				await next()
			})
			app.use('*', authMiddleware(db))
			app.route('/api/search', searchRoutes)
			return app
		}

		const auth = (ws: string, key = TEST_API_KEY) => ({
			Authorization: `Bearer ${key}`,
			'X-Workspace-Id': ws,
		})

		it('returns the full response shape for a member', async () => {
			await seedObjects('bet', 'active', 1, () => 'upsilon bet')
			const res = await createApp().request(jsonGet('/api/search?q=upsilon', auth(workspaceId)))
			expect(res.status).toBe(200)
			const body = (await res.json()) as SearchResponse
			expect(body).toMatchObject({
				total: 1,
				capped: false,
				partial: [],
				relaxed: { withoutFilters: 1, withoutStatuses: 1 },
			})
			expect(body.results[0]).toMatchObject({
				group: 'objects',
				type: 'bet',
				title: 'upsilon bet',
				status: 'active',
				statusGroup: 'in_progress',
			})
			expect(body.results[0]?.updatedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
		})

		it('returns 404 for a workspace the caller is not in', async () => {
			const stranger = await insertActor(db, { name: 'Stranger' })
			const res = await createApp().request(
				jsonGet('/api/search?q=anything', auth(workspaceId, stranger.apiKey)),
			)
			expect(res.status).toBe(404)
		})

		it('returns 401 without a key', async () => {
			const res = await createApp().request(
				jsonGet('/api/search?q=anything', { 'X-Workspace-Id': workspaceId }),
			)
			expect(res.status).toBe(401)
		})

		it('takes participants as a comma list of actor ids', async () => {
			await seedChat('hotel chat', [actorId, otherUserId])
			const res = await createApp().request(
				jsonGet(`/api/search?q=hotel&participants=${otherUserId}`, auth(workspaceId)),
			)
			expect(res.status).toBe(200)
			expect(((await res.json()) as SearchResponse).total).toBe(1)
		})

		it('returns 400 for a participant that is not an actor id', async () => {
			const res = await createApp().request(
				jsonGet('/api/search?participants=not-an-id', auth(workspaceId)),
			)
			expect(res.status).toBe(400)
		})

		it('returns 400 for an invalid status group', async () => {
			const res = await createApp().request(
				jsonGet('/api/search?statuses=bogus', auth(workspaceId)),
			)
			expect(res.status).toBe(400)
		})
	})

	describe('files source', () => {
		async function seedFile(
			name: string,
			mimeType: string,
			overrides: Record<string, unknown> = {},
			workspace = workspaceId,
		) {
			const row = buildFile({
				workspaceId: workspace,
				createdBy: actorId,
				name,
				mimeType,
				sizeBytes: 49_152,
				description: null,
				tags: [],
				...overrides,
			})
			await db.insert(files).values(row as typeof files.$inferInsert)
			return row
		}

		it('finds a file by name and by tag, not by what is inside', async () => {
			const byName = await seedFile('quarterly-brief.html', 'text/html')
			const byTag = await seedFile('notes.md', 'text/markdown', { tags: ['quarterly'] })
			await seedFile('other.md', 'text/markdown', { description: 'a quarterly summary' })

			const res = await search({ q: 'quarterly' })

			expect(res.results.map((r) => r.id).sort()).toEqual([byName.id, byTag.id].sort())
			expect(res.results.every((r) => r.group === 'files')).toBe(true)
		})

		it('puts the kind and size on the sub line and sends no snippet', async () => {
			await seedFile('landing.html', 'text/html')
			await seedFile('logo.png', 'image/png', { sizeBytes: 312_000 })
			await seedFile('contract.pdf', 'application/pdf', { sizeBytes: 1_258_291 })

			const res = await search({ q: 'landing' })
			expect(res.results).toHaveLength(1)
			expect(res.results[0]).toMatchObject({
				group: 'files',
				type: 'file_html',
				sub: 'HTML page, 48 KB',
				snippet: null,
			})

			const image = await search({ q: 'logo' })
			expect(image.results[0]).toMatchObject({ type: 'file_image', sub: 'Image, 305 KB' })
			const pdf = await search({ q: 'contract' })
			expect(pdf.results[0]).toMatchObject({ type: 'file_document', sub: 'PDF, 1.2 MB' })
		})

		it('never reads the kind label as a word, so searching html does not list every page', async () => {
			await seedFile('landing.pdf', 'application/pdf')
			await seedFile('site.html', 'text/html')

			const res = await search({ q: 'page' })

			expect(res.total).toBe(0)
		})

		it('counts under the file key and under each kind, and the file type matches all kinds', async () => {
			await seedFile('alpha-one.html', 'text/html')
			await seedFile('alpha-two.png', 'image/png')
			await seedFile('alpha-three.pdf', 'application/pdf')

			const res = await search({ q: 'alpha' })
			expect(res.facets.types).toMatchObject({
				file: 3,
				file_html: 1,
				file_image: 1,
				file_document: 1,
				file_other: 0,
			})

			const all = await search({ q: 'alpha', types: ['file'] })
			expect(all.total).toBe(3)

			const images = await search({ q: 'alpha', types: ['file_image'] })
			expect(images.results.map((r) => r.title)).toEqual(['alpha-two.png'])
			expect(images.total).toBe(1)
			// Counts stay over the text only, so the Files chip keeps its number.
			expect(images.facets.types.file).toBe(3)
		})

		it('hides files behind any status filter and keeps them out of the status counts', async () => {
			await seedFile('beta-file.html', 'text/html')
			await seedObjects('task', 'todo', 1, () => 'beta task')

			const res = await search({ q: 'beta' })
			expect(res.total).toBe(2)
			expect(res.facets.statuses.new).toBe(1)

			const filtered = await search({ q: 'beta', statuses: ['new'] })
			expect(filtered.results.map((r) => r.group)).toEqual(['objects'])
		})

		it('never returns a file of another workspace', async () => {
			await seedFile('delta-secret.html', 'text/html', {}, otherWorkspaceId)
			const mine = await seedFile('delta-mine.html', 'text/html')

			const res = await search({ q: 'delta' })

			expect(res.results.map((r) => r.id)).toEqual([mine.id])
			expect(res.facets.types.file).toBe(1)
		})

		it('sends no files with participants picked, like every source but chats', async () => {
			await seedFile('epsilon.html', 'text/html')

			const res = await search({ q: 'epsilon', participants: [otherUserId] })

			expect(res.total).toBe(0)
		})
	})
})
