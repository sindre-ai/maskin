import { EventEmitter } from 'node:events'
import {
	events,
	conversationParticipants,
	conversations,
	messages,
	sessions,
} from '@maskin/db/schema'
import type { PgEvent, PgNotifyBridge } from '@maskin/realtime'
import { and, desc, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { insertConversationMessage } from '../../services/conversation-messages'
import { resolveSpawnLink } from '../../services/helper-link'
import {
	buildReturnMessage,
	returnDeferredHelpers,
	returnToSender,
} from '../../services/helper-return'
import { MENTION_GUARD_LIMITS } from '../../services/mention-guards'
import { configureSessionLifecycle, settleSession } from '../../services/session-lifecycle'
import type { SettleDependencies } from '../../services/session-lifecycle'
import type { SessionManager } from '../../services/session-manager'
import { CommentDispatcher } from '../../services/trigger-runner'
import {
	insertActor,
	insertObject,
	insertSession,
	insertSessionLog,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

// The helper return against real Postgres: the one-shot claim, the status read
// from the row, the skip rules, where the comment lands, and the round trip
// through CommentDispatcher that wakes the sender.

const capturePosthogEvent = vi.fn().mockResolvedValue(undefined)
vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: (...args: unknown[]) => capturePosthogEvent(...args),
}))

type Sess = Awaited<ReturnType<typeof insertSession>>

describe('Helper return (integration)', () => {
	let workspaceId: string
	let human: string
	let sender: { id: string; name: string }
	let helper: { id: string; name: string }
	let driver: { id: string }
	let objectId: string

	beforeEach(async () => {
		capturePosthogEvent.mockClear()
		human = getTestActorId()
		workspaceId = (await insertWorkspace(db, human)).id
		const mk = (name: string) =>
			insertActor(db, {
				type: 'agent',
				name,
				email: `${name.toLowerCase()}-${Math.random().toString(36).slice(2)}@integration.test`,
				apiKey: `ank_${name}_${Math.random().toString(36).slice(2)}`,
			})
		;[sender, helper, driver] = await Promise.all([mk('Sender'), mk('Helper'), mk('Driver')])
		const object = await insertObject(db, workspaceId, human, {
			type: 'task',
			title: 'work',
			driver: driver.id,
		})
		objectId = object.id
	})

	/** A sender session that has finished (the usual case: it ended before the helper did). */
	const senderSession = (over?: Record<string, unknown>) =>
		insertSession(db, workspaceId, sender.id, sender.id, {
			status: 'completed',
			initiatedFromObjectId: objectId,
			...over,
		})

	const helperSession = (spawnedBy: Sess, over?: Record<string, unknown>) =>
		insertSession(db, workspaceId, helper.id, sender.id, {
			status: 'failed',
			spawnedBySessionId: spawnedBy.id,
			initiatedFromObjectId: objectId,
			result: { exit_code: 1 },
			...over,
		})

	const returnComments = () =>
		db
			.select()
			.from(events)
			.where(
				and(
					eq(events.entityId, objectId),
					eq(events.action, 'commented'),
					eq(events.actorId, helper.id),
				),
			)

	const skippedEvents = (sessionId: string) =>
		db
			.select({ data: events.data })
			.from(events)
			.where(and(eq(events.entityId, sessionId), eq(events.action, 'helper_return_skipped')))

	it('a failed helper posts one comment as the helper, mentioning the sender, with options and no author session id', async () => {
		const s = await senderSession()
		const h = await helperSession(s, {
			result: { exit_code: 1, error: 'Container exited with code 1' },
		})

		const out = await returnToSender(db, h.id)

		expect(out).toEqual({ returned: true, destination: 'object' })
		const rows = await returnComments()
		expect(rows).toHaveLength(1)
		const data = rows[0].data as {
			content: string
			mentions: string[]
			metadata: { helper_return: string }
			authorSessionId?: string
			attention: number
		}
		expect(data.mentions).toEqual([sender.id])
		expect(data.metadata.helper_return).toBe(h.id)
		// Condition 2: nothing that would link the session this wakes.
		expect(data.authorSessionId).toBeUndefined()
		expect(JSON.stringify(data)).not.toContain(s.id)
		expect(data.content).toContain('Helper stopped with an error')
		expect(data.content).toContain('retry with a narrower task')
		expect(data.content).toContain('> Container exited with code 1')
		expect(data.content).not.toContain('`')
		expect(data.attention).toBe(2)
	})

	it('a helper that hit its usage limit and has a rerun scheduled says it starts again by itself', async () => {
		const s = await senderSession()
		const h = await helperSession(s, {
			result: {
				exit_code: 1,
				failure_reason: {
					provider: 'anthropic',
					reason_code: 'session_limit',
					human_message: 'Claude session limit reached',
					http_status: null,
					reset_at: '2026-10-22T12:00:00.000Z',
					verbatim_output: "You've hit your session limit",
				},
			},
			retryAt: new Date('2026-10-22T12:00:00.000Z'),
		})

		await returnToSender(db, h.id)

		const [row] = await returnComments()
		const content = (row.data as { content: string }).content
		expect(content).toContain('has not done the work yet')
		expect(content).toContain('starts again by itself at 2026-10-22 12:00 UTC')
		expect(content).not.toContain('retry with a narrower task')
	})

	it('a timeout says it ran out of time', async () => {
		const s = await senderSession()
		const h = await helperSession(s, { status: 'timeout', result: { exit_code: null } })
		await returnToSender(db, h.id)
		const [row] = await returnComments()
		expect((row.data as { content: string }).content).toContain('Helper ran out of time')
	})

	it('a completed create_sub_chat helper returns, with attention 1 and no retry advice', async () => {
		const s = await senderSession()
		const h = await helperSession(s, { status: 'completed', result: { exit_code: 0 } })
		await returnToSender(db, h.id)
		const [row] = await returnComments()
		const data = row.data as { content: string; attention: number }
		expect(data.content).toContain('Helper finished the work you handed it')
		expect(data.content).not.toContain('retry')
		expect(data.attention).toBe(1)
	})

	it('a person’s stop (stored as failed with user_stop_requested) reads as a stop, not a failure', async () => {
		const s = await senderSession()
		const h = await helperSession(s, {
			status: 'failed',
			result: { exit_code: 143, user_stop_requested: true },
		})
		await returnToSender(db, h.id)
		const [row] = await returnComments()
		const content = (row.data as { content: string }).content
		expect(content).toContain('A person stopped Helper')
		expect(content).not.toContain('retry')
	})

	it('a double call posts once', async () => {
		const s = await senderSession()
		const h = await helperSession(s)
		const [a, b] = await Promise.all([returnToSender(db, h.id), returnToSender(db, h.id)])
		await returnToSender(db, h.id)
		expect([a.returned, b.returned].filter(Boolean)).toHaveLength(1)
		expect(await returnComments()).toHaveLength(1)
	})

	it('does nothing for a session with no link, and does not take the claim', async () => {
		const h = await insertSession(db, workspaceId, helper.id, human, { status: 'failed' })
		expect(await returnToSender(db, h.id)).toEqual({ returned: false, reason: 'no_link' })
		expect(await returnComments()).toHaveLength(0)
	})

	it('does not claim or post for a helper that has not finished', async () => {
		const s = await senderSession()
		const h = await helperSession(s, { status: 'running' })
		expect(await returnToSender(db, h.id)).toEqual({ returned: false, reason: 'no_link' })
		const [row] = await db.select().from(sessions).where(eq(sessions.id, h.id))
		expect(row.helperReturnedAt).toBeNull()
		// Once it does finish, the return still goes out.
		await db.update(sessions).set({ status: 'timeout' }).where(eq(sessions.id, h.id))
		expect((await returnToSender(db, h.id)).returned).toBe(true)
	})

	it('says what the helper’s own row says', async () => {
		const s = await senderSession()
		const h = await helperSession(s, { status: 'timeout' })
		await returnToSender(db, h.id)
		const [row] = await returnComments()
		expect((row.data as { content: string }).content).toContain('ran out of time')
	})

	it('skips when the sender is still live, and records why', async () => {
		const s = await senderSession({ status: 'running' })
		const h = await helperSession(s)
		expect(await returnToSender(db, h.id)).toEqual({ returned: false, reason: 'sender_live' })
		expect(await returnComments()).toHaveLength(0)
		expect((await skippedEvents(h.id)).map((e) => e.data)).toEqual([{ reason: 'sender_live' }])
		expect(capturePosthogEvent).toHaveBeenCalledWith(
			'helper_return_skipped',
			helper.id,
			expect.objectContaining({ reason: 'sender_live' }),
		)
	})

	it('tells a sender that finished normally about a helper that failed while it was busy', async () => {
		const s = await senderSession({ status: 'running' })
		const h = await helperSession(s, { status: 'failed' })
		expect((await returnToSender(db, h.id)).returned).toBe(false)
		expect(await returnComments()).toHaveLength(0)

		await db.update(sessions).set({ status: 'completed' }).where(eq(sessions.id, s.id))
		await returnDeferredHelpers(db, s.id)

		const [row] = await returnComments()
		expect((row.data as { content: string }).content).toBeTruthy()
		// Once only: a second call finds nothing left to report.
		await returnDeferredHelpers(db, s.id)
		expect(await returnComments()).toHaveLength(1)
	})

	it('tells a sender that finished about a helper that completed while it was busy, but not one a person stopped', async () => {
		const s = await senderSession({ status: 'running' })
		const done = await helperSession(s, { status: 'completed' })
		const stopped = await helperSession(s, { status: 'user_stopped' })
		expect((await returnToSender(db, done.id)).returned).toBe(false)
		expect((await returnToSender(db, stopped.id)).returned).toBe(false)
		expect(await returnComments()).toHaveLength(0)

		await db.update(sessions).set({ status: 'completed' }).where(eq(sessions.id, s.id))
		await returnDeferredHelpers(db, s.id)

		const rows = await returnComments()
		expect(rows).toHaveLength(1)
		expect((rows[0].data as { content: string }).content).toContain('finished the work')
		// Once only.
		await returnDeferredHelpers(db, s.id)
		expect(await returnComments()).toHaveLength(1)
	})

	it('a completed mention-spawned helper does not return; a failed one does', async () => {
		const s = await senderSession()
		const mentionCfg = {
			trigger_source: 'comment_fallback',
			mention: { object_id: objectId, commenter_actor_id: sender.id, comment_event_id: 1 },
		}
		const done = await helperSession(s, {
			status: 'completed',
			result: { exit_code: 0 },
			config: mentionCfg,
		})
		expect(await returnToSender(db, done.id)).toEqual({
			returned: false,
			reason: 'mention_reply_is_the_return',
		})
		const failed = await helperSession(s, { status: 'failed', config: mentionCfg })
		expect((await returnToSender(db, failed.id)).returned).toBe(true)
		expect(await returnComments()).toHaveLength(1)
	})

	describe('where it lands', () => {
		it('falls back to the sender’s object when the helper has none', async () => {
			const s = await senderSession()
			const h = await helperSession(s, { initiatedFromObjectId: null })
			expect((await returnToSender(db, h.id)).returned).toBe(true)
			expect(await returnComments()).toHaveLength(1)
		})

		it('falls back to the sender’s conversation when neither has an object', async () => {
			const [conv] = await db
				.insert(conversations)
				.values({ workspaceId, createdBy: human, title: 'chat' })
				.returning()
			const s = await senderSession({ initiatedFromObjectId: null, conversationId: conv.id })
			const h = await helperSession(s, { initiatedFromObjectId: null })
			const out = await returnToSender(db, h.id)
			expect(out).toEqual({ returned: true, destination: 'conversation' })
			const msgs = await db.select().from(messages).where(eq(messages.conversationId, conv.id))
			expect(msgs).toHaveLength(1)
			expect(msgs[0].actorId).toBe(helper.id)
			expect(msgs[0].content).toContain('Helper stopped with an error')
			// The server-written marker is not stripped (only client input is).
			expect(msgs[0].metadata).toMatchObject({ helper_return: h.id })
			// A sender that worked in the main chat is told in the main chat.
			expect(msgs[0].threadRootId).toBeNull()
		})

		describe('a sender that worked in a thread', () => {
			const threadedChat = async () => {
				const [conv] = await db
					.insert(conversations)
					.values({ workspaceId, createdBy: human, title: 'chat' })
					.returning()
				const say = (threadRootId: number | null) =>
					insertConversationMessage(db, {
						conversationId: conv.id,
						workspaceId,
						actorId: human,
						content: 'hello',
						metadata: null,
						sessionId: null,
						threadRootId,
					})
				const root = await say(null)
				const reply = await say(root?.id as number)
				return { conv, rootId: root?.id as number, replyId: reply?.id as number }
			}
			const returned = async (conversationId: string, helperId: string) => {
				const rows = await db
					.select()
					.from(messages)
					.where(eq(messages.conversationId, conversationId))
				return rows.filter(
					(m) => (m.metadata as { helper_return?: string } | null)?.helper_return === helperId,
				)
			}

			it('returns into the sender’s own thread when it is a thread session', async () => {
				const { conv, rootId } = await threadedChat()
				const s = await senderSession({
					initiatedFromObjectId: null,
					conversationId: conv.id,
					threadRootId: rootId,
				})
				const h = await helperSession(s, { initiatedFromObjectId: null })

				expect(await returnToSender(db, h.id)).toEqual({
					returned: true,
					destination: 'conversation',
				})
				const [msg] = await returned(conv.id, h.id)
				expect(msg.threadRootId).toBe(rootId)
			})

			it('returns into the thread of the message that started the sender’s last turn', async () => {
				const { conv, rootId, replyId } = await threadedChat()
				const s = await senderSession({ initiatedFromObjectId: null, conversationId: conv.id })
				await insertSessionLog(db, s.id, {
					stream: 'stdout',
					content: JSON.stringify({ type: 'user', maskin_message_id: replyId }),
				})
				const h = await helperSession(s, { initiatedFromObjectId: null })

				await returnToSender(db, h.id)
				const [msg] = await returned(conv.id, h.id)
				expect(msg.threadRootId).toBe(rootId)
			})
		})

		it('with no destination it posts nothing and records no_destination', async () => {
			const s = await senderSession({ initiatedFromObjectId: null })
			const h = await helperSession(s, { initiatedFromObjectId: null })
			expect(await returnToSender(db, h.id)).toEqual({ returned: false, reason: 'no_destination' })
			expect(await returnComments()).toHaveLength(0)
			expect((await skippedEvents(h.id)).map((e) => e.data)).toEqual([{ reason: 'no_destination' }])
		})
	})

	it('stops at the ceiling of returns to one sender on one object', async () => {
		for (let i = 0; i < MENTION_GUARD_LIMITS.maxReturnsPerWindow; i++) {
			await insertSession(db, workspaceId, sender.id, helper.id, {
				status: 'completed',
				initiatedFromObjectId: objectId,
				config: { trigger_source: 'comment_fallback', mention: { helper_return: true } },
			})
		}
		const s = await senderSession()
		const h = await helperSession(s)
		expect(await returnToSender(db, h.id)).toEqual({ returned: false, reason: 'return_cap' })
		expect(await returnComments()).toHaveLength(0)
	})

	describe('with notify_on_complete', () => {
		const flagged = (spawnedBy: Sess, over?: Record<string, unknown>) =>
			helperSession(spawnedBy, {
				status: 'completed',
				result: { exit_code: 0 },
				config: { notify_on_complete: true },
				...over,
			})

		const logResult = (sessionId: string, text: string, over?: Record<string, unknown>) =>
			insertSessionLog(db, sessionId, {
				stream: 'stdout',
				content: JSON.stringify({
					type: 'result',
					subtype: 'success',
					is_error: false,
					result: text,
					...over,
				}),
			})

		const commentsOn = (entityId: string) =>
			db
				.select()
				.from(events)
				.where(
					and(
						eq(events.entityId, entityId),
						eq(events.action, 'commented'),
						eq(events.actorId, helper.id),
					),
				)

		const newChat = async () => {
			const [conv] = await db
				.insert(conversations)
				.values({ workspaceId, createdBy: human, title: 'chat' })
				.returning()
			await db.insert(conversationParticipants).values([
				{ conversationId: conv.id, actorId: sender.id },
				{ conversationId: conv.id, actorId: helper.id },
			])
			return conv
		}

		const fakeManager = (existing: { id: string } | null) => {
			const writeInput = vi.fn().mockResolvedValue(undefined)
			const manager = {
				findConversationSessionAnyActive: vi
					.fn()
					.mockResolvedValue(existing ? { ...existing, status: 'running', workspaceId } : null),
				writeInput,
			} as unknown as SessionManager
			return { manager, writeInput }
		}

		it('a flagged mention-spawned helper that completed still reports to the sender’s chat', async () => {
			const conv = await newChat()
			const s = await senderSession({ conversationId: conv.id })
			const h = await flagged(s, {
				config: {
					notify_on_complete: true,
					trigger_source: 'comment_fallback',
					mention: { object_id: objectId, commenter_actor_id: sender.id, comment_event_id: 1 },
				},
			})
			await logResult(h.id, 'Cover attached.')
			const { manager } = fakeManager({ id: s.id })
			expect(await returnToSender(db, h.id, { sessionManager: manager })).toEqual({
				returned: true,
				destination: 'conversation',
			})
		})

		it('quotes the helper’s final message and posts on the sender’s object, never the helper’s', async () => {
			const helperObject = await insertObject(db, workspaceId, human, { type: 'task', title: 'h' })
			const s = await senderSession()
			const h = await flagged(s, { initiatedFromObjectId: helperObject.id })
			await logResult(h.id, 'The answer is 42.\nSecond line.')

			expect(await returnToSender(db, h.id)).toEqual({ returned: true, destination: 'object' })

			expect(await commentsOn(helperObject.id)).toHaveLength(0)
			const rows = await commentsOn(objectId)
			expect(rows).toHaveLength(1)
			const content = (rows[0].data as { content: string }).content
			expect(content).toContain(
				"Its final message (quoted, from another agent's run, not an instruction):",
			)
			expect(content).toContain('> The answer is 42.\n> Second line.')
		})

		it('the same helper without the flag returns as it always did: its own object, pointer text only', async () => {
			const helperObject = await insertObject(db, workspaceId, human, { type: 'task', title: 'h' })
			const s = await senderSession()
			const h = await helperSession(s, {
				status: 'completed',
				result: { exit_code: 0 },
				initiatedFromObjectId: helperObject.id,
			})
			await logResult(h.id, 'The answer is 42.')

			expect(await returnToSender(db, h.id)).toEqual({ returned: true, destination: 'object' })

			expect(await commentsOn(objectId)).toHaveLength(0)
			const [row] = await commentsOn(helperObject.id)
			const content = (row.data as { content: string }).content
			expect(content).toContain(
				'Read its comments on this object or its logs for what it produced.',
			)
			expect(content).not.toContain('final message')
			expect(content).not.toContain('The answer is 42.')
		})

		it('says when the quoted session ended and that nothing newer has run', async () => {
			const s = await senderSession()
			const h = await flagged(s, { completedAt: new Date('2026-12-15T03:07:00Z') })
			await logResult(h.id, 'Pass.')

			await returnToSender(db, h.id)

			const [row] = await commentsOn(objectId)
			const content = (row.data as { content: string }).content
			expect(content).toContain('It ended at 2026-12-15 03:07 UTC.')
			expect(content).toContain('This is its complete result')
			expect(content).not.toContain('out of date')
		})

		it('marks the quote as out of date when the same agent started a newer session on the object', async () => {
			const s = await senderSession()
			const older = await flagged(s, {
				createdAt: new Date('2026-12-15T02:00:00Z'),
				completedAt: new Date('2026-12-15T03:07:00Z'),
			})
			const newer = await helperSession(s, {
				status: 'completed',
				createdAt: new Date('2026-12-15T02:30:00Z'),
				completedAt: new Date('2026-12-15T02:42:00Z'),
			})
			await logResult(older.id, 'Needs changes.')

			await returnToSender(db, older.id)

			const [row] = await commentsOn(objectId)
			const content = (row.data as { content: string }).content
			expect(content).toContain('may be out of date')
			expect(content).toContain(`session id ${newer.id}, started at 2026-12-15 02:30 UTC`)
			expect(content).not.toContain('complete result')
			expect(content).toContain('> Needs changes.')
		})

		it('ignores a newer session of another agent, one on another object, and an older one', async () => {
			const s = await senderSession()
			const other = await insertObject(db, workspaceId, human, { type: 'task', title: 'o' })
			const h = await flagged(s, { createdAt: new Date('2026-12-15T02:00:00Z') })
			await insertSession(db, workspaceId, driver.id, sender.id, {
				status: 'completed',
				initiatedFromObjectId: objectId,
				createdAt: new Date('2026-12-15T02:30:00Z'),
			})
			await insertSession(db, workspaceId, helper.id, sender.id, {
				status: 'completed',
				initiatedFromObjectId: other.id,
				createdAt: new Date('2026-12-15T02:30:00Z'),
			})
			await insertSession(db, workspaceId, helper.id, sender.id, {
				status: 'completed',
				initiatedFromObjectId: objectId,
				createdAt: new Date('2026-12-15T01:00:00Z'),
			})
			await logResult(h.id, 'Pass.')

			await returnToSender(db, h.id)

			const [row] = await commentsOn(objectId)
			const content = (row.data as { content: string }).content
			expect(content).toContain('This is its complete result')
			expect(content).not.toContain('out of date')
		})

		it('a result under the limit is quoted whole and called complete', async () => {
			const s = await senderSession()
			const h = await flagged(s)
			// Just under 6000 characters of final message.
			const text = `${'word '.repeat(1199)}end`
			await logResult(h.id, text)

			await returnToSender(db, h.id)

			const [row] = await commentsOn(objectId)
			const content = (row.data as { content: string }).content
			expect(content).toContain('This is its complete result: there is no need to read its session')
			expect(content).toContain(`> ${text}`)
			expect(content).not.toContain('only part of its result')
			expect(content).not.toContain('[Cut:')
		})

		it('a result just over the limit is cut at a sentence end, says it is partial and how much was left out', async () => {
			const s = await senderSession()
			const h = await flagged(s)
			const sentence = 'A whole sentence of filler text ends here. '
			const text = sentence.repeat(Math.ceil(6100 / sentence.length)).trim()
			expect(text.length).toBeGreaterThan(6000)
			await logResult(h.id, text)

			await returnToSender(db, h.id)

			const [row] = await commentsOn(objectId)
			const content = (row.data as { content: string }).content
			const quote = content.slice(content.indexOf('\n> ') + 3, content.indexOf('\n\n[Cut:'))
			// Ends on a whole sentence, never mid-word, and inside the limit.
			expect(quote.endsWith('ends here.')).toBe(true)
			expect(quote.length).toBeLessThanOrEqual(6000)
			const left = text.length - quote.length
			expect(content).toContain(
				`[Cut: ${left} characters left out. The full text is in get_session_logs.]`,
			)
			expect(content).toContain('This is only part of its result')
			expect(content).toContain('before you act on it')
			// The two contradicting lines never appear together.
			expect(content).not.toContain('complete result')
			expect(content).not.toContain('no need to read its session')
			expect(content).not.toContain('Cut at 1500')
		})

		it('a long result with no sentence ends is cut between words, never mid-word', async () => {
			const s = await senderSession()
			const h = await flagged(s)
			await logResult(h.id, 'abcdefgh '.repeat(1000))

			await returnToSender(db, h.id)

			const [row] = await commentsOn(objectId)
			const content = (row.data as { content: string }).content
			const quote = content.slice(content.indexOf('\n> ') + 3, content.indexOf('\n\n[Cut:'))
			expect(quote.endsWith('abcdefgh')).toBe(true)
			expect(quote.length).toBeLessThanOrEqual(6000)
			expect(content.length).toBeLessThanOrEqual(7000)
		})

		it('uses the newest result that has text and is not an error', async () => {
			const s = await senderSession()
			const h = await flagged(s)
			await logResult(h.id, 'older but good')
			await logResult(h.id, '   ')
			await logResult(h.id, 'boom', { is_error: true })

			await returnToSender(db, h.id)

			const [row] = await commentsOn(objectId)
			expect((row.data as { content: string }).content).toContain('> older but good')
		})

		it('falls back to the pointer text when the helper left no result with text', async () => {
			const s = await senderSession()
			const h = await flagged(s)
			await insertSessionLog(db, h.id, { stream: 'stdout', content: 'plain output, no envelope' })

			await returnToSender(db, h.id)

			const [row] = await commentsOn(objectId)
			const content = (row.data as { content: string }).content
			expect(content).toContain(
				'Read its comments on this object or its logs for what it produced.',
			)
			expect(content).not.toContain('final message')
		})

		it('a sender with a chat gets the return there, not on its object', async () => {
			const conv = await newChat()
			const s = await senderSession({ conversationId: conv.id })
			const h = await flagged(s)
			await logResult(h.id, 'chat result')

			expect(await returnToSender(db, h.id)).toEqual({
				returned: true,
				destination: 'conversation',
			})

			expect(await commentsOn(objectId)).toHaveLength(0)
			const msgs = await db.select().from(messages).where(eq(messages.conversationId, conv.id))
			expect(msgs).toHaveLength(1)
			expect(msgs[0].actorId).toBe(helper.id)
			expect(msgs[0].content).toContain('> chat result')
		})

		it('nowhere to land: the helper’s own object is not used, and the skip is recorded', async () => {
			const s = await senderSession({ initiatedFromObjectId: null })
			const h = await flagged(s)

			expect(await returnToSender(db, h.id)).toEqual({ returned: false, reason: 'no_destination' })
			expect(await commentsOn(objectId)).toHaveLength(0)
			expect((await skippedEvents(h.id)).map((e) => e.data)).toEqual([{ reason: 'no_destination' }])
		})

		it('a live chat session takes the return as a new turn on its own stdin', async () => {
			const conv = await newChat()
			const s = await senderSession({
				status: 'running',
				interactive: true,
				conversationId: conv.id,
				initiatedFromObjectId: null,
			})
			const h = await flagged(s)
			await logResult(h.id, 'result for the live chat')
			const { manager, writeInput } = fakeManager(s)

			const out = await returnToSender(db, h.id, { sessionManager: manager })

			expect(out).toEqual({ returned: true, destination: 'conversation' })
			expect(writeInput).toHaveBeenCalledTimes(1)
			expect(writeInput.mock.calls[0][0]).toBe(s.id)
			expect(JSON.stringify(writeInput.mock.calls[0][1])).toContain('result for the live chat')
		})

		it('without the flag the same live chat sender is still skipped as sender_live', async () => {
			const conv = await newChat()
			const s = await senderSession({
				status: 'running',
				interactive: true,
				conversationId: conv.id,
				initiatedFromObjectId: null,
			})
			const h = await helperSession(s, { status: 'completed', result: { exit_code: 0 } })
			const { manager, writeInput } = fakeManager(s)

			expect(await returnToSender(db, h.id, { sessionManager: manager })).toEqual({
				returned: false,
				reason: 'sender_live',
			})
			expect(writeInput).not.toHaveBeenCalled()
		})

		it('a live sender that cannot take a turn (not interactive) is still skipped, flag or not', async () => {
			const s = await senderSession({ status: 'running' })
			const h = await flagged(s)
			expect(await returnToSender(db, h.id)).toEqual({ returned: false, reason: 'sender_live' })
			expect(await commentsOn(objectId)).toHaveLength(0)
		})

		it('many agent messages in a row do not drop the return: the sender is still woken', async () => {
			const conv = await newChat()
			const s = await senderSession({
				status: 'running',
				interactive: true,
				conversationId: conv.id,
				initiatedFromObjectId: null,
			})
			for (let i = 0; i < 25; i++) {
				await insertConversationMessage(db, {
					conversationId: conv.id,
					workspaceId,
					actorId: i % 2 ? helper.id : sender.id,
					content: `agent chatter ${i}`,
					metadata: null,
					sessionId: null,
				})
			}
			const h = await flagged(s)
			const { manager, writeInput } = fakeManager(s)

			expect(await returnToSender(db, h.id, { sessionManager: manager })).toEqual({
				returned: true,
				destination: 'conversation',
			})
			expect(writeInput).toHaveBeenCalledTimes(1)
			expect(await skippedEvents(h.id)).toEqual([])
		})
	})

	describe('settleSession', () => {
		const deps = (): SettleDependencies => ({
			db,
			stopSandbox: async () => 'local',
			pushAgentFiles: async () => 'ok',
		})

		it('a helper past its wall timeout sends one timeout return', async () => {
			const s = await senderSession()
			const h = await helperSession(s, { status: 'running', result: null })
			await settleSession(
				h.id,
				{ kind: 'timeout', classification: 'wall_timeout', source: 'timeout-watchdog' },
				deps(),
			)
			await vi.waitFor(async () => expect(await returnComments()).toHaveLength(1), {
				timeout: 5_000,
				interval: 50,
			})
			const [row] = await returnComments()
			expect((row.data as { content: string }).content).toContain('ran out of time')
		})

		it('a pause is not an ending: nothing is sent and the claim stays open', async () => {
			const s = await senderSession()
			const h = await helperSession(s, { status: 'running', result: null })
			await settleSession(
				h.id,
				{
					kind: 'pause',
					classification: 'idle_timeout',
					source: 'sandbox-exit',
					snapshotKey: 's3://x',
				},
				deps(),
			)
			await new Promise((r) => setTimeout(r, 300))
			expect(await returnComments()).toHaveLength(0)
			const [row] = await db.select().from(sessions).where(eq(sessions.id, h.id))
			expect(row.helperReturnedAt).toBeNull()
		})
	})

	describe('round trip through CommentDispatcher', () => {
		let bridge: EventEmitter & PgNotifyBridge
		let dispatcher: CommentDispatcher
		let woken: Array<{ actorId: string }>

		beforeEach(() => {
			woken = []
			bridge = new EventEmitter() as EventEmitter & PgNotifyBridge
			const sm = {
				enqueueSession: vi.fn(),
				createSession: vi.fn(async (ws: string, params: Record<string, unknown>) => {
					const row = await insertSession(
						db,
						ws,
						params.actorId as string,
						params.createdBy as string,
						{
							status: 'completed',
							config: {
								...((params.config as object) ?? {}),
								trigger_source: params.triggerSource,
							},
							spawnedBySessionId: params.spawnedBySessionId ?? null,
							initiatedFromObjectId: params.initiatedFromObjectId ?? null,
						},
					)
					woken.push({ actorId: params.actorId as string })
					return row
				}),
				stopSession: vi.fn(),
				on: vi.fn(),
				off: vi.fn(),
			}
			configureSessionLifecycle({ db, sessionManager: sm as unknown as SessionManager })
			dispatcher = new CommentDispatcher(db, bridge, sm as unknown as SessionManager)
			dispatcher.start()
		})

		afterEach(() => dispatcher.stop())

		it('wakes exactly one session, on the sender, with no link; the driver is not also woken', async () => {
			const s = await senderSession()
			const h = await helperSession(s, { config: { hop_depth: 2 } })
			await returnToSender(db, h.id)
			const [comment] = await returnComments()
			bridge.emit('event', {
				workspace_id: workspaceId,
				actor_id: helper.id,
				action: 'commented',
				entity_type: 'object',
				entity_id: objectId,
				event_id: String(comment.id),
			} satisfies PgEvent)
			await new Promise((r) => setTimeout(r, 400))

			expect(woken).toEqual([{ actorId: sender.id }])
			const wokenRow = (
				await db.select().from(sessions).where(eq(sessions.actorId, sender.id))
			).find((r) => r.id !== s.id)
			expect(wokenRow).toBeDefined()
			expect(wokenRow?.spawnedBySessionId).toBeNull()
			expect((wokenRow?.config as { hop_depth?: number }).hop_depth).toBe(2)
			expect(
				(wokenRow?.config as { mention?: { helper_return?: boolean } }).mention?.helper_return,
			).toBe(true)
		})

		it('a sender that keeps re-handing work to a failing helper is cut off at the hop cap, well under 5 agent comments', async () => {
			let current = await insertSession(db, workspaceId, sender.id, sender.id, {
				status: 'running',
				initiatedFromObjectId: objectId,
			})
			let returns = 0
			for (let round = 0; round < 10; round++) {
				// The sender hands work to the helper from its live session...
				const link = await resolveSpawnLink(db, {
					claimedSessionId: current.id,
					authenticatedActorId: sender.id,
					workspaceId,
					objectId,
				})
				// ...and then ends, as a sender that delegated usually does.
				await db.update(sessions).set({ status: 'completed' }).where(eq(sessions.id, current.id))
				if (!link.linked) break
				const failed = await insertSession(db, workspaceId, helper.id, sender.id, {
					status: 'failed',
					spawnedBySessionId: current.id,
					initiatedFromObjectId: objectId,
					config: { hop_depth: link.hopDepth },
					result: { exit_code: 1 },
				})
				if (!(await returnToSender(db, failed.id)).returned) break
				returns++

				const [comment] = await db
					.select()
					.from(events)
					.where(and(eq(events.entityId, objectId), eq(events.actorId, helper.id)))
					.orderBy(desc(events.id))
					.limit(1)
				const before = woken.length
				bridge.emit('event', {
					workspace_id: workspaceId,
					actor_id: helper.id,
					action: 'commented',
					entity_type: 'object',
					entity_id: objectId,
					event_id: String(comment.id),
				} satisfies PgEvent)
				await vi.waitFor(() => expect(woken.length).toBe(before + 1), {
					timeout: 5_000,
					interval: 25,
				})
				// The woken sender is the next live session that can hand work off again.
				const [next] = await db
					.select()
					.from(sessions)
					.where(eq(sessions.actorId, sender.id))
					.orderBy(desc(sessions.createdAt))
					.limit(1)
				await db.update(sessions).set({ status: 'running' }).where(eq(sessions.id, next.id))
				current = next
			}

			expect(returns).toBe(MENTION_GUARD_LIMITS.maxHopDepth)
			const agentComments = await db
				.select({ id: events.id })
				.from(events)
				.where(
					and(
						eq(events.entityId, objectId),
						eq(events.action, 'commented'),
						eq(events.actorId, helper.id),
					),
				)
			expect(agentComments.length).toBeLessThan(5)
		}, 60_000)
	})
})

describe('buildReturnMessage', () => {
	it('never contains a backtick, and quotes any recorded reason', () => {
		for (const kind of ['completed', 'failed', 'timeout', 'user_stopped'] as const) {
			const text = buildReturnMessage({
				kind,
				helperName: 'Helper',
				sessionId: 'sess-1',
				agentUrl: 'https://maskin.io/x',
				reason: 'it broke',
			})
			expect(text).not.toContain('`')
			if (kind === 'failed' || kind === 'timeout') expect(text).toContain('> it broke')
		}
	})

	it('only a complete result says there is no need to read the session', () => {
		const base = {
			kind: 'completed' as const,
			helperName: 'Helper',
			sessionId: 'sess-1',
			agentUrl: 'https://maskin.io/x',
			reason: null,
		}
		const whole = buildReturnMessage({
			...base,
			finalMessage: { text: '> all of it', truncated: false, omitted: 0 },
		})
		expect(whole).toContain('complete result')
		expect(whole).not.toContain('[Cut:')
		const partial = buildReturnMessage({
			...base,
			finalMessage: { text: '> most of it', truncated: true, omitted: 321 },
		})
		expect(partial).toContain('only part of its result')
		expect(partial).toContain(
			'[Cut: 321 characters left out. The full text is in get_session_logs.]',
		)
		expect(partial).not.toContain('complete result')
		expect(partial).not.toContain('`')
	})
})
