// One-shot backfill: give old decision-card answers the same answer record new ones get.
//
// A tap on a card option posts a reply whose text is the option's label, so for an old card whose
// first person reply matches one of its option labels exactly, the option is proven and the record
// is written, marked backfilled. A typed reply says nothing about which option it meant, and a
// card nobody replied to has no answer, so those get nothing and are only counted. No guessing.
//
// Dry run unless --apply is given. Safe to run again: a reply that already has a record is skipped.
// History is append-only, so a record is written as a new row that points at the reply (insert only).
//
// Run:
//   DATABASE_URL=... pnpm --filter @maskin/dev exec tsx scripts/backfill-card-answers.ts [--apply] [--workspace <id>]

import { pathToFileURL } from 'node:url'
import { type Database, createDb } from '@maskin/db'
import { events, actors } from '@maskin/db/schema'
import { ANSWER_REASONS, type CardAnswer, parseCommentDecision } from '@maskin/shared'
import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { COMMENT_ANSWER_RECORDED_ACTION } from '../src/lib/comment-amendments'
import { recordEvent } from '../src/lib/events/record-event'

const BATCH = 500

export interface BackfillCardAnswersResult {
	cardsRead: number
	/** Replies given a record: the option is proven by the reply text. */
	backfilled: number
	/** Replies that already had a record. */
	alreadyRecorded: number
	/** First person reply matches no option label: typed, or a label that changed. Left alone. */
	unrecoverableTyped: number
	/** Cards with no person reply. Nothing to record. */
	noReply: number
}

export async function backfillCardAnswers(
	db: Database,
	opts: { apply: boolean; workspaceId?: string; log?: (line: string) => void },
): Promise<BackfillCardAnswersResult> {
	const result: BackfillCardAnswersResult = {
		cardsRead: 0,
		backfilled: 0,
		alreadyRecorded: 0,
		unrecoverableTyped: 0,
		noReply: 0,
	}
	let cursor = 0
	for (;;) {
		const cards = await db
			.select({
				id: events.id,
				workspaceId: events.workspaceId,
				entityId: events.entityId,
				data: events.data,
			})
			.from(events)
			.where(
				and(
					gt(events.id, cursor),
					eq(events.action, 'commented'),
					eq(events.entityType, 'object'),
					sql`${events.data}->'decision' IS NOT NULL`,
					...(opts.workspaceId ? [eq(events.workspaceId, opts.workspaceId)] : []),
				),
			)
			.orderBy(asc(events.id))
			.limit(BATCH)
		if (cards.length === 0) break
		for (const card of cards) {
			cursor = Number(card.id)
			result.cardsRead++
			const decision = parseCommentDecision((card.data as { decision?: unknown } | null)?.decision)
			if (!decision) continue
			const [reply] = await db
				.select({
					id: events.id,
					actorId: events.actorId,
					createdAt: events.createdAt,
					data: events.data,
				})
				.from(events)
				.innerJoin(actors, eq(actors.id, events.actorId))
				.where(
					and(
						eq(events.workspaceId, card.workspaceId),
						eq(events.entityId, card.entityId),
						eq(events.action, 'commented'),
						gt(events.id, card.id),
						eq(actors.type, 'human'),
						sql`${events.data}->>'parentEventId' = ${String(card.id)}`,
					),
				)
				.orderBy(asc(events.id))
				.limit(1)
			if (!reply) {
				result.noReply++
				continue
			}
			const data = (reply.data ?? {}) as Record<string, unknown>
			const [recorded] = data.answer
				? []
				: await db
						.select({ id: events.id })
						.from(events)
						.where(
							and(
								eq(events.workspaceId, card.workspaceId),
								eq(events.entityId, card.entityId),
								eq(events.action, COMMENT_ANSWER_RECORDED_ACTION),
								sql`${events.data}->>'commentEventId' = ${String(reply.id)}`,
							),
						)
						.limit(1)
			if (data.answer || recorded) {
				result.alreadyRecorded++
				continue
			}
			const text = typeof data.content === 'string' ? data.content.trim() : ''
			const index = decision.options.findIndex((option) => option.label.trim() === text)
			const chosen = decision.options[index]
			if (!chosen) {
				result.unrecoverableTyped++
				continue
			}
			const reason = (ANSWER_REASONS as readonly string[]).includes(String(data.answer_reason))
				? (data.answer_reason as CardAnswer['reason'])
				: undefined
			const answer: CardAnswer = {
				card_event_id: Number(card.id),
				via: 'tap',
				option_label: chosen.label,
				option_position: index + 1,
				answered_at: reply.createdAt.toISOString(),
				...(reason ? { reason } : {}),
				backfilled: true,
			}
			if (opts.apply) {
				// History is append-only: the record is a new row that points at the reply, folded into
				// its data.answer on read (lib/comment-amendments.ts).
				await recordEvent(db, {
					workspaceId: card.workspaceId,
					actorId: reply.actorId,
					action: COMMENT_ANSWER_RECORDED_ACTION,
					entityType: 'object',
					entityId: card.entityId,
					data: { commentEventId: Number(reply.id), answer },
				})
			}
			result.backfilled++
		}
		opts.log?.(`read up to event ${cursor}: ${JSON.stringify(result)}`)
	}
	return result
}

export async function main() {
	const databaseUrl = process.env.DATABASE_URL
	if (!databaseUrl) {
		console.error('DATABASE_URL is required.')
		process.exit(1)
	}
	const args = process.argv.slice(2)
	const apply = args.includes('--apply')
	const wsIndex = args.indexOf('--workspace')
	const workspaceId = wsIndex >= 0 ? args[wsIndex + 1] : undefined
	const db = createDb(databaseUrl)
	const result = await backfillCardAnswers(db, { apply, workspaceId, log: console.log })
	console.log(apply ? 'APPLIED' : 'DRY RUN (nothing written). Pass --apply to write.')
	console.log(JSON.stringify(result, null, 2))
	process.exit(0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((err) => {
		console.error(err)
		process.exit(1)
	})
}
