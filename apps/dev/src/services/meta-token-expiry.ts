import type { Database } from '@maskin/db'
import { actors, integrations, workspaceMembers } from '@maskin/db/schema'
import { FOR_YOU_KIND } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import {
	DAY_MS,
	type MetaCredentials,
	type MetaTokenKind,
	decryptMetaCredentials,
	encryptMetaCredentials,
} from '../lib/integrations/providers/meta/credentials'
import {
	type ExpiringToken,
	tokensToWarnAbout,
	warningText,
} from '../lib/integrations/providers/meta/expiry'
import { inspectToken } from '../lib/integrations/providers/meta/graph'
import { logger } from '../lib/logger'
import { insertNotificationsWithEvents } from '../lib/notifications'
import { resolveSourceActor } from './push-schedule-shared'

/**
 * The daily check of Meta's tokens (tech spec, decision 3). Meta moves integrations to 60-day
 * tokens, so no design may rely on a token that never lapses. Once a day, for every active Meta
 * connection, it:
 *  1. asks Meta when each token lapses (debug_token) and stores the answer,
 *  2. when a token lapses within 14 days, puts one card in front of each workspace owner,
 *     once per expiry date. Renewing a token changes the date, so the next one warns again.
 *
 * A token Meta no longer calls valid is warned about as lapsed. Nothing here sends anything to
 * Meta except the read of the token's own details. Best effort: one connection failing never
 * stops the next.
 */

const TICK_MS = 60 * 60 * 1000
const REFRESH_AFTER_MS = 20 * 60 * 60 * 1000
export const META_EXPIRY_SOURCE = 'meta_token_expiry'
const CARD_RANK = 30

type Warned = Partial<Record<MetaTokenKind, number>>

export class MetaTokenExpiryCheck {
	private timer: NodeJS.Timeout | null = null
	private running = false

	constructor(private db: Database) {}

	start(): void {
		if (this.timer) return
		this.timer = setInterval(() => void this.tick(), TICK_MS)
		setTimeout(() => void this.tick(), 120_000).unref()
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer)
			this.timer = null
		}
	}

	/** Returns how many connections were looked at, or null when a tick was already running. */
	async tick(now: Date = new Date(), fetchImpl?: typeof fetch): Promise<number | null> {
		if (this.running) return null
		this.running = true
		try {
			const rows = await this.db
				.select()
				.from(integrations)
				.where(and(eq(integrations.provider, 'meta'), eq(integrations.status, 'active')))
			for (const row of rows) {
				try {
					await this.checkOne(row, now.getTime(), fetchImpl)
				} catch (err) {
					logger.warn('Meta token expiry check failed for one connection', {
						integrationId: row.id,
						error: err instanceof Error ? err.name : 'unknown',
					})
				}
			}
			return rows.length
		} finally {
			this.running = false
		}
	}

	private async checkOne(
		row: typeof integrations.$inferSelect,
		now: number,
		fetchImpl?: typeof fetch,
	): Promise<void> {
		let credentials = decryptMetaCredentials(row.credentials)
		if (!credentials) return

		const oldest = Math.min(credentials.system.checkedAt, credentials.admin.checkedAt)
		if (now - oldest > REFRESH_AFTER_MS) {
			credentials = await refreshExpiry(credentials, now, fetchImpl)
			await this.db
				.update(integrations)
				.set({ credentials: encryptMetaCredentials(credentials), updatedAt: new Date() })
				.where(eq(integrations.id, row.id))
		}

		const config = (row.config ?? {}) as { meta_warned?: Warned } & Record<string, unknown>
		const warned = config.meta_warned ?? {}
		const due = tokensToWarnAbout(credentials, warned, now)
		if (due.length === 0) return

		for (const token of due) await this.warnOwners(row.workspaceId, row.id, token)
		const next: Warned = { ...warned }
		for (const token of due) next[token.kind] = token.expiresAt
		await this.db
			.update(integrations)
			.set({ config: { ...config, meta_warned: next } })
			.where(eq(integrations.id, row.id))
	}

	private async warnOwners(workspaceId: string, integrationId: string, token: ExpiringToken) {
		const owners = await this.db
			.select({ id: actors.id })
			.from(workspaceMembers)
			.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
			.where(
				and(
					eq(workspaceMembers.workspaceId, workspaceId),
					eq(workspaceMembers.role, 'owner'),
					eq(actors.type, 'human'),
				),
			)
		const text = warningText(token)
		for (const owner of owners) {
			const sourceActorId = await resolveSourceActor(this.db, workspaceId, owner.id)
			if (!sourceActorId) continue
			await this.db.transaction((tx) =>
				insertNotificationsWithEvents(tx, {
					workspaceId,
					actorId: sourceActorId,
					rows: [
						{
							workspaceId,
							type: 'needs_input',
							title: text.headline,
							content: text.rationale,
							sourceActorId,
							targetActorId: owner.id,
							status: 'pending',
							metadata: {
								kind: FOR_YOU_KIND,
								rank: CARD_RANK,
								headline: text.headline,
								rationale: text.rationale,
								source: META_EXPIRY_SOURCE,
								integration_id: integrationId,
								token: token.kind,
								expires_at: new Date(token.expiresAt).toISOString(),
							},
						},
					],
				}),
			)
		}
	}
}

/**
 * Reads both tokens' expiry from Meta and returns the credentials with it. A token Meta calls
 * invalid counts as lapsed now, so the warning still goes out. When Meta cannot be reached the
 * stored expiry stays as it was and is read again on the next tick.
 */
export async function refreshExpiry(
	credentials: MetaCredentials,
	now: number,
	fetchImpl?: typeof fetch,
): Promise<MetaCredentials> {
	const next = { ...credentials }
	for (const kind of ['system', 'admin'] as const) {
		const info = await inspectToken({
			appId: credentials.appId,
			appSecret: credentials.appSecret,
			token: credentials[kind].token,
			fetchImpl,
		})
		if (!info.ok) continue
		next[kind] = {
			...credentials[kind],
			expiresAt: info.data.valid ? info.data.expiresAt : now - DAY_MS,
			checkedAt: now,
		}
	}
	return next
}
