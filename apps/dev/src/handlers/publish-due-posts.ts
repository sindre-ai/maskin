import { randomUUID } from 'node:crypto'
import type { Database } from '@maskin/db'
import { events, heldSends, integrations, objects, relationships } from '@maskin/db/schema'
import { type LinkedInMcpInstanceConfig, listLinkedInMcpInstances } from '@maskin/mcp/linkedin'
import { type PublishSettings, publishSettingsSchema } from '@maskin/shared'
import { and, asc, desc, eq, gte, sql } from 'drizzle-orm'
import { postComment } from '../lib/comments'
import {
	FacebookPublishError,
	publishFacebookPagePost,
	resolveFacebookPageId,
} from '../lib/facebook-page-publish'
import { holdAllowedSend } from '../lib/held-sends/window'
import { ScopeDeniedError } from '../lib/integrations/errors'
import { getCredential } from '../lib/integrations/lookup'
import {
	LinkedInActionRefusal,
	withActionLog,
} from '../lib/integrations/providers/linkedin-unipile/action-log'
import { publishLinkedInPost } from '../lib/integrations/providers/linkedin-unipile/operations'
import { logger } from '../lib/logger'
import { type SendRuleResult, decideSendByRules } from '../lib/mandates/send-rules'
import { buildObjectPreview } from '../lib/object-preview'
import { applyObjectUpdate } from '../lib/object-update'
import { type SendDecision, decideSend } from '../lib/send-gate'
import { PILOT_FLOW_STATUSES } from '../lib/session-flow'
import type { HandlerResult } from './types'

/**
 * Publish posts due today, in code. Replaces the model session of the same name for the part that
 * always goes the same way: find the approved posts that are due, check nobody put them on hold,
 * post to LinkedIn or a Facebook Page, record the link. A model is started only for what needs a
 * person or a login: Instagram (posted through a saved login on a computer), YouTube (a person taps
 * to approve the change), a post with media, a post whose text cannot be read, and any post that
 * could not go out (the hand-over to the account owner). Single-photo publishing is not built:
 * an image post goes to its account owner with a Post by hand task, never to a browser.
 *
 * Facebook goes through Meta's Graph API with a Page access token kept in the Keychain, so it needs
 * no browser and no sign-in. An account that names no Facebook page in the settings is never posted
 * by code, and a Page key the agent may not use is refused, not worked around.
 *
 * A post goes out only if all of these hold, the same as the session's rules:
 *  - it is a content object with metadata.flow social_post, status approved, scheduled_date today
 *    or earlier, and nothing in needs_owner_yes;
 *  - the account owner wrote no hold, stop, wait or not yet in a comment since it was approved;
 *  - for LinkedIn the agent's level for LinkedIn posts is Full (and not held by a pilot flow); for
 *    Facebook the flow is not in pilot and the agent has been granted the Page key;
 *  - on LinkedIn the mandate rows allow it: a Do and tell row, or a Check then do row whose check
 *    passed, holds it for the undo window instead of posting (lib/held-sends), and the sweep
 *    releases it through the registered LinkedIn sender. With no row the level alone decides, as
 *    before. Facebook posts are not read against the rows: the Page key grant is the permission;
 *  - post_time, when set and later today, has been reached;
 *  - no attempt was started in the last 60 minutes. The attempt is stamped before anything is sent,
 *    so a second run cannot post the same thing twice.
 * The text posted is the text under the --- POST --- marker, exactly as it stands. It is never
 * edited. The LinkedIn call is the same operation the LinkedIn tool runs and is logged in the same
 * action log; the Facebook call is a plain Graph API request.
 *
 * It fails closed. If the hold check, the level check or the mandate rules cannot run (an error, or
 * no owner set for the account), the post is skipped, the reason is logged, and the post goes on
 * the model list. Code never sends on a guess.
 */

const ATTEMPT_GUARD_MS = 60 * 60 * 1000
const HOLD_RE = /\b(hold|stop|wait|not yet)\b/i

export { publishSettingsSchema, type PublishSettings }

export interface DuePost {
	id: string
	title: string | null
	content: string
	metadata: Record<string, unknown>
	/** Who created the post: the draft's author for a check result, never the agent asking. */
	createdBy: string | null
}

/** What the mandate rows say about one due post, and what the publisher does next. */
export type PostRuleAnswer =
	/** A window is open for this exact text, or it was cancelled, released or asked already. */
	| { outcome: 'already_handled' }
	/** A row allowed it: it waits in the undo window and the sweep releases it. */
	| { outcome: 'window' }
	/** A person must see it: the row or the level said so, or the rules could not be read. */
	| { outcome: 'ask'; message: string }
	/** No row applies: the level alone decides, so it goes out now as before. */
	| { outcome: 'send' }

export interface PostComment {
	actorId: string
	content: string
	at: Date
}

export type PublishOutcome =
	| { ok: true; postUrl: string | null; postId: string | null }
	| { ok: false; reason: 'not_allowed' | 'not_connected' | 'failed'; message: string }

export interface PublishStore {
	listDue(args: { today: string; limit: number }): Promise<DuePost[]>
	/** When the post was last set to approved. */
	approvedAt(postId: string): Promise<Date | null>
	commentsSince(postId: string, since: Date | null): Promise<PostComment[]>
	/** Stamps ship_attempt_at when no attempt is younger than the guard. False when another run holds it. */
	claimAttempt(postId: string, now: Date, guardMs: number): Promise<boolean>
	/**
	 * Stamps ship_posted_at the moment LinkedIn took the post, before anything else is saved. A post
	 * with this stamp is never sent again, however long ago the attempt was, so a failed save of the
	 * status cannot turn into a second post once the 60 minute attempt guard has run out.
	 */
	markPosted(postId: string, args: { postUrl: string | null; now: Date }): Promise<void>
	markPublished(
		postId: string,
		args: { postUrl: string | null; platform: 'linkedin' | 'facebook'; now: Date },
	): Promise<void>
	/** Counts a failed attempt and returns how many there have been. */
	recordFailure(postId: string, message: string): Promise<number>
	/** Remembers which hold comment was already answered, so it is answered once. */
	markHoldNoted(postId: string, holdAt: Date): Promise<void>
	note(postId: string, content: string, mentions?: string[]): Promise<void>
	ensureInLoop(postId: string): Promise<void>
}

export interface PublishDeps {
	store: PublishStore
	/** Whether this agent may send on this platform right now. */
	mayPostNow: (platform: 'linkedin' | 'facebook') => Promise<boolean>
	/**
	 * The mandate rows for a LinkedIn post the level would send, asked only once the text is known,
	 * since a Check then do row is satisfied by a checker's result for exactly this text. It holds
	 * the post itself when a row allows it, so a retry cannot start a second window.
	 */
	decidePost: (post: DuePost, text: string, contentHash: string) => Promise<PostRuleAnswer>
	linkedin: (post: { id: string; account: string; text: string }) => Promise<PublishOutcome>
	/** Posts to a Facebook Page through the Graph API. Absent when no publisher is wired. */
	facebook?: (post: { id: string; account: string; text: string }) => Promise<PublishOutcome>
	now: () => Date
}

/** The post text under --- POST ---, or null when there is no marker or nothing under it. */
export function extractPostText(content: string): string | null {
	const lines = content.split('\n')
	const start = lines.findIndex((l) => l.trim() === '--- POST ---')
	if (start === -1) return null
	const rest: string[] = []
	for (const line of lines.slice(start + 1)) {
		if (/^--- [A-Z][A-Z ()a-z]* ---\s*$/.test(line.trim())) break
		rest.push(line)
	}
	const text = rest.join('\n').trim()
	return text.length > 0 ? text : null
}

/** True when the post says it has no media. A post with media goes to the model. */
export function hasNoMedia(content: string): boolean {
	const lines = content.split('\n')
	const at = lines.findIndex((l) => l.trim() === '--- MEDIA ---')
	if (at === -1) return true
	const first = lines.slice(at + 1).find((l) => l.trim().length > 0)
	return !first || /^none\b/i.test(first.trim())
}

function localParts(now: Date, timeZone: string): { date: string; minutes: number } {
	const parts = new Intl.DateTimeFormat('en-CA', {
		timeZone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
	}).formatToParts(now)
	const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00'
	return {
		date: `${get('year')}-${get('month')}-${get('day')}`,
		minutes: Number(get('hour')) * 60 + Number(get('minute')),
	}
}

/** The first hold comment from the account owner since approval, or null. */
export function findHold(comments: PostComment[], ownerId: string | undefined): PostComment | null {
	if (!ownerId) return null
	return comments.find((c) => c.actorId === ownerId && HOLD_RE.test(c.content)) ?? null
}

interface ModelItem {
	reason: string
	post: DuePost
}

export async function runPublishDuePosts(
	deps: PublishDeps,
	settings: PublishSettings,
): Promise<HandlerResult> {
	const { store } = deps
	const now = deps.now()
	const local = localParts(now, settings.timeZone)
	const due = await store.listDue({ today: local.date, limit: settings.limit })
	const counts = {
		due: due.length,
		published: 0,
		held: 0,
		in_window: 0,
		already_handled: 0,
		not_yet: 0,
		guarded: 0,
		save_failed: 0,
		to_model: 0,
	}
	if (due.length === 0) {
		return { status: 'done', summary: 'Nothing was due.', counts, session: null }
	}

	const toModel: ModelItem[] = []
	// Fail closed: if the send setting cannot be read, nothing is posted by code on that platform
	// and the model list carries the posts, so a person's approval still decides.
	type Gate = { mayPost: boolean; error: string | null }
	const gates = new Map<string, Gate>()
	const gateFor = async (platform: 'linkedin' | 'facebook'): Promise<Gate> => {
		const known = gates.get(platform)
		if (known) return known
		const gate: Gate = { mayPost: false, error: null }
		try {
			gate.mayPost = await deps.mayPostNow(platform)
		} catch (err) {
			gate.error = err instanceof Error ? err.message : String(err)
			logger.warn('Publish due posts: level check failed, nothing posted by code', {
				platform,
				error: gate.error,
			})
		}
		gates.set(platform, gate)
		return gate
	}
	for (const post of due) {
		const meta = post.metadata
		const platform = typeof meta.platform === 'string' ? meta.platform : ''
		const account = typeof meta.account === 'string' ? meta.account : ''
		await store.ensureInLoop(post.id)

		if (platform !== 'linkedin' && platform !== 'facebook') {
			toModel.push({
				reason: `${platform || 'unknown platform'}: posted through a login or approval a person gives`,
				post,
			})
			continue
		}
		const platformName = platform === 'linkedin' ? 'LinkedIn' : 'Facebook'
		if (typeof meta.ship_posted_at === 'string') {
			// The platform already took this post. Only saving its status went wrong. Never send it again.
			toModel.push({
				reason: `already posted to ${platformName} at ${meta.ship_posted_at}${
					typeof meta.post_url === 'string' ? ` (${meta.post_url})` : ''
				}, only saving the status failed: set it to published, then live with the link, and never post it again`,
				post,
			})
			continue
		}
		if (platform === 'facebook') {
			if (!settings.facebookPages[account]) {
				toModel.push({
					reason: `account ${account || '(none)'} has no Facebook page in the handler settings`,
					post,
				})
				continue
			}
			if (!deps.facebook) {
				toModel.push({ reason: 'the Facebook publisher is not configured', post })
				continue
			}
		}
		if (meta.needs_owner_yes) {
			toModel.push({ reason: `needs_owner_yes is set: ${String(meta.needs_owner_yes)}`, post })
			continue
		}
		if (typeof meta.post_time === 'string' && /^\d{1,2}:\d{2}$/.test(meta.post_time)) {
			const [h, m] = meta.post_time.split(':').map(Number)
			if (meta.scheduled_date === local.date && (h ?? 0) * 60 + (m ?? 0) > local.minutes) {
				counts.not_yet++
				continue
			}
		}

		// Hold check before anything else is written to the post. Fail closed: with no owner to
		// check, or a check that cannot run, the post is not sent by code.
		const owner = settings.accountOwners[account]
		if (!owner) {
			toModel.push({
				reason: `account ${account || '(none)'} has no owner in the handler settings, so the hold check cannot run`,
				post,
			})
			continue
		}
		let hold: PostComment | null
		try {
			const approved = await store.approvedAt(post.id)
			const comments = await store.commentsSince(post.id, approved)
			hold = findHold(comments, owner)
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err)
			logger.warn('Publish due posts: hold check failed, post skipped', {
				postId: post.id,
				error: message,
			})
			toModel.push({
				reason: `the hold check could not run (${message.slice(0, 120)}), so it was not posted`,
				post,
			})
			continue
		}
		if (hold) {
			counts.held++
			if (meta.hold_noted_for !== hold.at.toISOString()) {
				await store.note(
					post.id,
					`Not posted: the owner wrote "${hold.content.slice(0, 80)}" after approval. It stays approved and waits.`,
				)
				await store.markHoldNoted(post.id, hold.at)
			}
			continue
		}

		const text = extractPostText(post.content)
		const connected = platform === 'linkedin' ? Boolean(settings.linkedinIdentities[account]) : true
		if (!text || !hasNoMedia(post.content) || !connected) {
			toModel.push({
				reason: !text
					? 'no readable text under the POST marker'
					: !hasNoMedia(post.content)
						? 'has media'
						: `account ${account || '(none)'} has no LinkedIn identity in the handler settings`,
				post,
			})
			continue
		}
		const gate = await gateFor(platform)
		if (!gate.mayPost) {
			toModel.push({
				reason: gate.error
					? `the send setting or the flow status could not be read (${gate.error.slice(0, 120)}), so it was not posted`
					: platform === 'linkedin'
						? 'the agent send setting for a LinkedIn post is not Always allow or the flow is in pilot, so a person approves it'
						: 'the flow is in pilot, so a person approves it, or the Page key could not be read',
				post,
			})
			continue
		}

		if (platform === 'linkedin') {
			// The mandate rows decide what happens to a LinkedIn post the level would send: a Do and
			// tell row, or a Check then do row whose check passed, holds it for the undo window
			// instead. The hash is the preview's, over the text under the POST marker, so a checker's
			// result for another text can never release this one. A post with no readable preview
			// cannot be checked, so it asks.
			const preview = buildObjectPreview(post)
			if (!preview) {
				toModel.push({
					reason:
						'the post has no readable preview (it needs metadata.content_type linkedin_post or metadata.kind linkedin_post), so the rules cannot be read',
					post,
				})
				continue
			}
			let ruled: PostRuleAnswer
			try {
				ruled = await deps.decidePost(post, text, preview.content_hash)
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err)
				logger.warn('Publish due posts: the mandate rules failed, post held for a person', {
					postId: post.id,
					error: message,
				})
				ruled = { outcome: 'ask', message: `Not sent. ${message.slice(0, 160)}` }
			}
			if (ruled.outcome === 'ask') {
				toModel.push({ reason: ruled.message, post })
				continue
			}
			if (ruled.outcome === 'already_handled') {
				counts.already_handled++
				continue
			}
			if (ruled.outcome === 'window') {
				counts.in_window++
				continue
			}
		}

		const publish = platform === 'linkedin' ? deps.linkedin : deps.facebook
		if (!publish) {
			toModel.push({ reason: `the ${platformName} publisher is not configured`, post })
			continue
		}
		if (!(await store.claimAttempt(post.id, now, ATTEMPT_GUARD_MS))) {
			counts.guarded++
			continue
		}
		const outcome = await publish({ id: post.id, account, text })
		if (outcome.ok) {
			// It is on the platform now. Stamp that first, then save the status. A save that fails must
			// not stop the other posts or leave the post free to go out again on the next run.
			try {
				await store.markPosted(post.id, { postUrl: outcome.postUrl, now })
				await store.markPublished(post.id, {
					postUrl: outcome.postUrl,
					platform,
					now,
				})
				counts.published++
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err)
				logger.error('Publish due posts: posted, but saving the result failed', {
					postId: post.id,
					error: message,
				})
				counts.save_failed++
				toModel.push({
					reason: `posted to ${platformName}${outcome.postUrl ? ` (${outcome.postUrl})` : ''} but saving the result failed (${message.slice(0, 120)}): set it to published, then live with the link, and never post it again`,
					post,
				})
			}
			continue
		}
		const failures = await store.recordFailure(post.id, outcome.message)
		if (outcome.reason === 'failed' && failures >= 2 && settings.contentLeadActorId) {
			await store.note(
				post.id,
				`Failed twice, last error: ${outcome.message.slice(0, 200)}. It stays approved.`,
				[settings.contentLeadActorId],
			)
		}
		toModel.push({
			reason: `could not post (${outcome.reason}): ${outcome.message.slice(0, 200)}`,
			post,
		})
	}

	counts.to_model = toModel.length
	const session = toModel.length
		? {
				prompt: `Code already posted the LinkedIn and Facebook posts that were due and cleared. These ${toModel.length} approved post(s) are left for you. Do the rest of the Publish posts due today process for them only: Instagram through the saved login, YouTube through its approval, and for anything that could not go out, one task at todo for the account owner titled Post by hand with the final text, the files and the time (create it at backlog, then move it to todo). In the same turn, post one decision card on that Post by hand task: the task itself is the draft, the options are Send (the only destructive one), Edit and Skip, and it mentions the account owner and the Chief of Staff. A task with no card reaches nobody and the post silently misses its slot. Before you end the session, read the comments on the task and confirm the card is there; if not, post it. Facebook is never posted through a browser: if the reason says the Page key or the publisher is missing, hand the post over instead of opening Facebook. Never edit the text, never post twice, never post what is not approved.\n\n${toModel
					.map(
						(m, i) =>
							`${i + 1}. ${m.post.title ?? m.post.id} (${m.post.id}), account ${String(m.post.metadata.account ?? '')}, scheduled ${String(m.post.metadata.scheduled_date ?? '')}. Why: ${m.reason}.`,
					)
					.join('\n')}`,
			}
		: null
	return {
		status: 'done',
		summary: `${counts.due} due, ${counts.published} posted, ${counts.in_window} in the undo window, ${counts.already_handled} already handled, ${counts.held} on hold, ${counts.not_yet} not yet time, ${counts.to_model} left for a model.`,
		counts,
		session,
	}
}

/** The database side, as the actor the settings name. */
export function createPublishStore(db: Database, settings: PublishSettings): PublishStore {
	const { workspaceId, actorId } = settings
	const update = (id: string, body: Record<string, unknown>) =>
		db.transaction((tx) => applyObjectUpdate(tx, { id, actorId, body }))
	return {
		async listDue({ today, limit }) {
			const rows = await db
				.select({
					id: objects.id,
					title: objects.title,
					content: objects.content,
					metadata: objects.metadata,
					createdBy: objects.createdBy,
				})
				.from(objects)
				.where(
					and(
						eq(objects.workspaceId, workspaceId),
						eq(objects.type, 'content'),
						eq(objects.status, 'approved'),
						sql`${objects.metadata}->>'flow' = 'social_post'`,
						sql`${objects.metadata}->>'scheduled_date' <= ${today}`,
					),
				)
				.orderBy(asc(sql`${objects.metadata}->>'scheduled_date'`), asc(objects.createdAt))
				.limit(limit)
			return rows.map((r) => ({
				id: r.id,
				title: r.title,
				content: r.content ?? '',
				metadata: (r.metadata ?? {}) as Record<string, unknown>,
				createdBy: r.createdBy,
			}))
		},
		async approvedAt(postId) {
			const [row] = await db
				.select({ at: events.createdAt })
				.from(events)
				.where(
					and(
						eq(events.workspaceId, workspaceId),
						eq(events.entityId, postId),
						eq(events.action, 'status_changed'),
						sql`${events.data}->'changes' @> '[{"field":"status","new":"approved"}]'::jsonb`,
					),
				)
				.orderBy(desc(events.id))
				.limit(1)
			return row?.at ?? null
		},
		async commentsSince(postId, since) {
			const rows = await db
				.select({ actorId: events.actorId, data: events.data, at: events.createdAt })
				.from(events)
				.where(
					and(
						eq(events.workspaceId, workspaceId),
						eq(events.entityId, postId),
						eq(events.action, 'commented'),
						...(since ? [gte(events.createdAt, since)] : []),
					),
				)
				.orderBy(asc(events.id))
			return rows.map((r) => ({
				actorId: r.actorId,
				content: String((r.data as { content?: unknown } | null)?.content ?? ''),
				at: r.at ?? new Date(0),
			}))
		},
		async claimAttempt(postId, now, guardMs) {
			const cutoff = new Date(now.getTime() - guardMs).toISOString()
			const rows = await db
				.update(objects)
				.set({
					updatedAt: new Date(),
					metadata: sql`coalesce(${objects.metadata}, '{}'::jsonb) || ${JSON.stringify({ ship_attempt_at: now.toISOString() })}::jsonb`,
				})
				.where(
					and(
						eq(objects.id, postId),
						eq(objects.workspaceId, workspaceId),
						eq(objects.status, 'approved'),
						sql`(${objects.metadata}->>'ship_attempt_at' IS NULL OR ${objects.metadata}->>'ship_attempt_at' < ${cutoff})`,
					),
				)
				.returning({ id: objects.id })
			return rows.length === 1
		},
		async markPosted(postId, { postUrl, now }) {
			const stamp = {
				ship_posted_at: now.toISOString(),
				...(postUrl ? { post_url: postUrl } : {}),
			}
			const rows = await db
				.update(objects)
				.set({
					updatedAt: new Date(),
					metadata: sql`coalesce(${objects.metadata}, '{}'::jsonb) || ${JSON.stringify(stamp)}::jsonb`,
				})
				.where(and(eq(objects.id, postId), eq(objects.workspaceId, workspaceId)))
				.returning({ id: objects.id })
			if (rows.length !== 1) throw new Error('the post to stamp as posted was not found')
		},
		async markPublished(postId, { postUrl, platform, now }) {
			// published, then live once the platform handed back the link: the post is out.
			const name = platform === 'linkedin' ? 'LinkedIn' : 'Facebook'
			await update(postId, {
				status: 'published',
				metadata: { ...(postUrl ? { post_url: postUrl } : {}), live_at: now.toISOString() },
			})
			if (postUrl) await update(postId, { status: 'live' })
			await postComment(db, {
				workspaceId,
				actorId,
				entityId: postId,
				content: postUrl
					? `Posted to ${name}: ${postUrl}`
					: `Posted to ${name}. No link came back.`,
				attention: 1,
			})
		},
		async recordFailure(postId, message) {
			const [row] = await db
				.select({ metadata: objects.metadata })
				.from(objects)
				.where(and(eq(objects.id, postId), eq(objects.workspaceId, workspaceId)))
				.limit(1)
			const meta = (row?.metadata ?? {}) as Record<string, unknown>
			const failures = (Number(meta.ship_failures) || 0) + 1
			await update(postId, {
				metadata: { ship_failures: failures, ship_last_error: message.slice(0, 300) },
			})
			return failures
		},
		async markHoldNoted(postId, holdAt) {
			await update(postId, { metadata: { hold_noted_for: holdAt.toISOString() } })
		},
		async note(postId, content, mentions) {
			await postComment(db, {
				workspaceId,
				actorId,
				entityId: postId,
				content,
				attention: mentions?.length ? 3 : 1,
				...(mentions?.length ? { mentions } : {}),
			})
		},
		async ensureInLoop(postId) {
			await db
				.insert(relationships)
				.values({
					sourceType: 'object',
					sourceId: settings.loopId,
					targetType: 'object',
					targetId: postId,
					type: 'in_loop',
					createdBy: actorId,
				})
				.onConflictDoNothing({
					target: [relationships.sourceId, relationships.targetId, relationships.type],
				})
		},
	}
}

/**
 * The connected LinkedIn identity a setting names. The setting is the full instance name
 * (linkedin-{account}-{identity}), which is unique. A bare identity slug is accepted only when
 * exactly one identity in the workspace has it: every personal profile is called "personal", so
 * a bare "personal" with two profiles connected is refused and never guessed, or a post could go
 * out as the wrong person.
 */
export function findLinkedInIdentity(
	workspaceId: string,
	slug: string | undefined,
): { ok: true; config: LinkedInMcpInstanceConfig } | { ok: false; message: string } {
	if (!slug) return { ok: false, message: 'No LinkedIn identity is set for this account.' }
	const inWorkspace = [...listLinkedInMcpInstances().entries()].filter(
		([, c]) => c.workspaceId === workspaceId,
	)
	const exact = inWorkspace.find(([name]) => name === slug)
	if (exact) return { ok: true, config: exact[1] }
	const bare = inWorkspace.filter(([, c]) => c.identitySlug === slug)
	if (bare.length === 1 && bare[0]) return { ok: true, config: bare[0][1] }
	if (bare.length > 1) {
		return {
			ok: false,
			message: `${bare.length} connected LinkedIn identities are called ${slug}. Use the full name, one of: ${bare.map(([name]) => name).join(', ')}.`,
		}
	}
	return {
		ok: false,
		message: `No connected LinkedIn identity ${slug} is registered for this workspace.`,
	}
}

/** Posts through the same LinkedIn operation and action log the LinkedIn tool uses. */
export function createLinkedInPublisher(
	db: Database,
	settings: PublishSettings,
): PublishDeps['linkedin'] {
	return async ({ id, account, text }) => {
		const slug = settings.linkedinIdentities[account]
		const cfg = findLinkedInIdentity(settings.workspaceId, slug)
		if (!cfg.ok) return { ok: false, reason: 'not_connected', message: cfg.message }
		const opCtx = {
			db,
			actorId: settings.actorId,
			workspaceId: settings.workspaceId,
			identity: cfg.config,
		}
		try {
			const published = await withActionLog(
				{
					db,
					workspaceId: settings.workspaceId,
					actorId: settings.actorId,
					integrationId: cfg.config.integrationId,
					identityType: cfg.config.identityType,
				},
				{ tool: 'publish_post', kind: 'write' },
				async (rec) => {
					const result = await publishLinkedInPost(opCtx, { text })
					rec.set({ refId: result.post_id, objectId: id })
					return result
				},
			)
			return { ok: true, postUrl: published.post_url ?? null, postId: published.post_id ?? null }
		} catch (err) {
			if (err instanceof LinkedInActionRefusal) {
				return { ok: false, reason: 'not_allowed', message: err.message }
			}
			return {
				ok: false,
				reason: 'failed',
				message: err instanceof Error ? err.message : String(err),
			}
		}
	}
}

/**
 * The agent's level for LinkedIn posts, on every connected identity the posts go out through: code
 * posts only when each of them is Full (send_now). An identity that is not connected is left out
 * here, since its post fails as not connected anyway; with no identity at all nothing is posted.
 */
export async function linkedInPostDecision(
	db: Database,
	settings: PublishSettings,
): Promise<SendDecision> {
	const integrationIds = new Set<string>()
	for (const slug of Object.values(settings.linkedinIdentities)) {
		const cfg = findLinkedInIdentity(settings.workspaceId, slug)
		if (cfg.ok) integrationIds.add(cfg.config.integrationId)
	}
	if (integrationIds.size === 0) return 'denied'
	for (const integrationId of integrationIds) {
		const decision = await decideSend(db, {
			workspaceId: settings.workspaceId,
			agentId: settings.actorId,
			integrationId,
			tool: 'publish_post',
		})
		if (decision !== 'send_now') return decision
	}
	return 'send_now'
}

/**
 * The Page access token a setting names, read through the Keychain's choke point as the actor the
 * settings name, so the credential's own access list decides and the read is audited. The value
 * is never logged and never returned to a caller that writes it anywhere but the Graph request.
 */
async function readFacebookPageToken(
	db: Database,
	settings: PublishSettings,
	keyName: string,
): Promise<string> {
	const [row] = await db
		.select({ id: integrations.id })
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, settings.workspaceId),
				eq(integrations.providerMode, 'byo_apikey'),
				eq(integrations.displayName, keyName),
				eq(integrations.status, 'active'),
			),
		)
		.limit(1)
	if (!row) {
		throw new Error(`there is no active saved key named ${keyName}`)
	}
	const credential = await getCredential(db, settings.workspaceId, row.id, {
		requestingActorId: settings.actorId,
		outboundTarget: 'graph.facebook.com',
		requestId: `facebook-page-publish:${randomUUID()}`,
	})
	return credential.value
}

/**
 * Posts to a Facebook Page through the Graph API with the Page access token in the Keychain. A key
 * the agent has not been granted, or a key that is missing, hands the post back as not allowed or
 * not connected; it is never worked around through a browser. The Page id from the settings is
 * passed through so a Business Manager system user token posts as the Page and not as itself.
 */
export function createFacebookPublisher(
	db: Database,
	settings: PublishSettings,
): NonNullable<PublishDeps['facebook']> {
	return async ({ account, text }) => {
		const page = settings.facebookPages[account]
		if (!page) {
			return {
				ok: false,
				reason: 'not_connected',
				message: `account ${account || '(none)'} has no Facebook page in the handler settings`,
			}
		}
		let token: string
		try {
			token = await readFacebookPageToken(db, settings, page.keyName)
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err)
			return {
				ok: false,
				reason: err instanceof ScopeDeniedError ? 'not_allowed' : 'not_connected',
				message: `the saved key ${page.keyName} could not be used: ${message}`,
			}
		}
		try {
			// A Page token posts to `me`. A system user token needs the Page's id, from the
			// setting when set, otherwise from the token's accounts edge.
			const pageId = page.pageId ?? (await resolveFacebookPageId({ accessToken: token }))
			const published = await publishFacebookPagePost({
				accessToken: token,
				text,
				pageId: pageId ?? undefined,
			})
			return { ok: true, postUrl: published.postUrl, postId: published.postId }
		} catch (err) {
			if (err instanceof FacebookPublishError) {
				return {
					ok: false,
					reason: err.status === 401 || err.status === 403 ? 'not_allowed' : 'failed',
					message: err.message,
				}
			}
			return {
				ok: false,
				reason: 'failed',
				message: err instanceof Error ? err.message : String(err),
			}
		}
	}
}

/**
 * The flow the posts sit in must not be in pilot: a pilot flow holds every send for a person, and
 * the send gate only checks pilot for a call that has a session, which this handler has none of.
 * Fails closed: a flow that cannot be found or read throws.
 */
export async function notInPilot(flowStatus: () => Promise<string | null>): Promise<boolean> {
	const status = await flowStatus()
	if (status === null)
		throw new Error('the flow of the posts was not found, so pilot cannot be ruled out')
	return !PILOT_FLOW_STATUSES.includes(status)
}

/**
 * Whether code may post now. For LinkedIn the agent's level for LinkedIn posts must be Full, and
 * the flow must not be in pilot. For Facebook the Page key grant is the send permission (checked
 * when the token is read), and the flow must not be in pilot. Fails closed: a flow that cannot be
 * found or read throws, which the caller turns into "nothing posted by code, posts handed to the
 * model".
 */
export async function mayPostWithoutAsking(checks: {
	sendDecision: () => Promise<string>
	flowStatus: () => Promise<string | null>
}): Promise<boolean> {
	if ((await checks.sendDecision()) !== 'send_now') return false
	return notInPilot(checks.flowStatus)
}

/**
 * The mandate rows for a due post, wired to the database. Holding is keyed on the exact draft text,
 * so a second run finds the open window instead of starting another. A text that already has a row
 * in any state is never sent or held again by code: held and claimed are the open window, released
 * means it went out, and cancelled, asked and failed are a person's answer or an unknown outcome
 * that a person must look at.
 */
export function createPostRuleCheck(
	db: Database,
	settings: PublishSettings,
): PublishDeps['decidePost'] {
	return async (post, text, contentHash) => {
		const [existing] = await db
			.select({ id: heldSends.id })
			.from(heldSends)
			.where(
				and(
					eq(heldSends.workspaceId, settings.workspaceId),
					eq(heldSends.objectId, post.id),
					eq(heldSends.kind, 'linkedin_post'),
					eq(heldSends.contentHash, contentHash),
				),
			)
			.limit(1)
		if (existing) return { outcome: 'already_handled' }

		const account = typeof post.metadata.account === 'string' ? post.metadata.account : ''
		const identity = findLinkedInIdentity(
			settings.workspaceId,
			settings.linkedinIdentities[account],
		)
		if (!identity.ok) return { outcome: 'ask', message: `Not sent. ${identity.message}` }

		const ruled: SendRuleResult = await decideSendByRules(db, {
			workspaceId: settings.workspaceId,
			agentId: settings.actorId,
			kind: 'linkedin_post',
			// Reached only once the level is Full and the flow is not in pilot (mayPostWithoutAsking),
			// so the rows can only tighten: a Do and tell row holds, a Check then do row holds once its
			// result for this exact text passed, and an Ask row goes to a person.
			mode: 'always_allow',
			facts: { public: true },
			text,
			viaDraft: true,
			objectId: post.id,
			check: { objectId: post.id, contentHash, authorActorId: post.createdBy },
		})
		if (ruled.decision !== 'send_now') {
			return { outcome: 'ask', message: `Not sent. ${ruled.message}` }
		}
		if (!ruled.hold) return { outcome: 'send' }
		await holdAllowedSend(db, {
			workspaceId: settings.workspaceId,
			agentId: settings.actorId,
			kind: 'linkedin_post',
			hold: ruled.hold,
			objectType: 'content',
			integrationId: identity.config.integrationId,
			identitySlug: identity.config.identitySlug,
		})
		return { outcome: 'window' }
	}
}

/** Entry point for the runner: settings come from the trigger. */
export async function runPublishDuePostsHandler(
	db: Database,
	rawSettings: unknown,
): Promise<HandlerResult> {
	const settings = publishSettingsSchema.parse(rawSettings)
	const flowStatus = async (): Promise<string | null> => {
		const [flow] = await db
			.select({ status: objects.status })
			.from(objects)
			.where(
				and(
					eq(objects.id, settings.loopId),
					eq(objects.workspaceId, settings.workspaceId),
					eq(objects.type, 'loop'),
				),
			)
			.limit(1)
		return flow?.status ?? null
	}
	const result = await runPublishDuePosts(
		{
			store: createPublishStore(db, settings),
			mayPostNow: (platform) =>
				platform === 'linkedin'
					? mayPostWithoutAsking({
							sendDecision: () => linkedInPostDecision(db, settings),
							flowStatus,
						})
					: notInPilot(flowStatus),
			decidePost: createPostRuleCheck(db, settings),
			linkedin: createLinkedInPublisher(db, settings),
			facebook: createFacebookPublisher(db, settings),
			now: () => new Date(),
		},
		settings,
	)
	logger.info('Publish due posts', { ...result.counts })
	return result
}
