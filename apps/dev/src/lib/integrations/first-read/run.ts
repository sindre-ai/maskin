import type { Database } from '@maskin/db'
import { integrations } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { trackIntegrationFirstRead } from '../../analytics/integration-events'
import { logger } from '../../logger'
import { getProvider } from '../registry'
import { FIRST_READ_MESSAGES, errorOutcome, notChecked } from './messages'
import { type ReadContext, readDeepdots, readHostedServer, readPosthog } from './readers'
import { firstReadEntryFor } from './table'
import type { FirstReadOutcome, StoredFirstRead } from './types'

/** The whole first read gives up after this long. A slow tool is an error, never a hang. */
export const FIRST_READ_TIMEOUT_MS = 30_000

export interface FirstReadInput {
	integrationId: string
	workspaceId: string
	actorId: string
	provider: string
}

export type FirstReadDeps = Partial<Pick<ReadContext, 'getToken' | 'fetchImpl'>> & {
	track?: typeof trackIntegrationFirstRead
}

/** Runs the entry for this provider. Never throws. */
export async function readFirst(
	provider: string,
	ctx: Omit<ReadContext, 'provider'>,
): Promise<FirstReadOutcome> {
	const label = (() => {
		try {
			return getProvider(provider).config.displayName
		} catch {
			return provider
		}
	})()
	const entry = firstReadEntryFor(provider)
	const full: ReadContext = { ...ctx, provider }
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		if (entry.via === 'not_checked') return notChecked(entry.reason(label))
		const read =
			entry.via === 'posthog'
				? readPosthog(full)
				: entry.via === 'deepdots'
					? readDeepdots(full)
					: readHostedServer(full)
		const timeout = new Promise<FirstReadOutcome>((resolve) => {
			timer = setTimeout(
				() => resolve(errorOutcome(FIRST_READ_MESSAGES.unreadable(label))),
				FIRST_READ_TIMEOUT_MS,
			)
		})
		return await Promise.race([read, timeout])
	} catch {
		return errorOutcome(FIRST_READ_MESSAGES.unreadable(label))
	} finally {
		if (timer) clearTimeout(timer)
	}
}

/**
 * The first read after a tool connects (and again on reconnect): one small read, kept as
 * config.first_read on the connection and sent as one integration_first_read event. An empty or
 * failed read also puts its sentence in config.status_note, the line the tile already shows, so
 * the screens that read the PostHog note today show it with no change. Never blocks or fails the
 * connection, never throws, and stores no key, no row content and no raw error.
 */
export async function runFirstRead(
	db: Database,
	input: FirstReadInput,
	deps: FirstReadDeps = {},
): Promise<FirstReadOutcome> {
	let read: FirstReadOutcome | undefined
	try {
		const [row] = await db
			.select({ config: integrations.config })
			.from(integrations)
			.where(eq(integrations.id, input.integrationId))
			.limit(1)
		const config = (row?.config as Record<string, unknown> | null | undefined) ?? null
		read = await readFirst(input.provider, {
			db,
			integrationId: input.integrationId,
			config,
			getToken: deps.getToken,
			fetchImpl: deps.fetchImpl,
		})
		await saveFirstRead(db, input.integrationId, config, read)
	} catch (err) {
		logger.warn('First read could not be saved', {
			provider: input.provider,
			integrationId: input.integrationId,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
	const outcome = read ?? errorOutcome(FIRST_READ_MESSAGES.unreadable(input.provider))
	await (deps.track ?? trackIntegrationFirstRead)({
		provider: input.provider,
		workspaceId: input.workspaceId,
		actorId: input.actorId,
		integrationId: input.integrationId,
		result: outcome.result,
		rows: outcome.rows,
	}).catch(() => {})
	return outcome
}

/** Fire and forget, for the connect paths that must not wait on a vendor. */
export function scheduleFirstRead(db: Database, input: FirstReadInput, deps?: FirstReadDeps): void {
	void runFirstRead(db, input, deps).catch(() => {})
}

async function saveFirstRead(
	db: Database,
	integrationId: string,
	before: Record<string, unknown> | null,
	outcome: FirstReadOutcome,
): Promise<void> {
	const stored: StoredFirstRead = { ...outcome, checked_at: new Date().toISOString() }
	const previous = before?.first_read as { message?: unknown } | undefined
	const note = before?.status_note
	// A note is ours to clear only when an earlier first read wrote it. A provider's own note stays.
	const ownNote = typeof note === 'string' && previous?.message === note
	const mirror = outcome.result === 'empty' || outcome.result === 'error'
	const patch: Record<string, unknown> = {
		first_read: stored,
		...(mirror && outcome.message ? { status_note: outcome.message } : {}),
	}
	const drop = mirror && outcome.message ? '' : ownNote ? " - 'status_note'" : ''
	await db
		.update(integrations)
		.set({
			config: sql`(COALESCE(${integrations.config}, '{}'::jsonb) - 'first_read'${sql.raw(drop)}) || ${JSON.stringify(patch)}::jsonb`,
		})
		.where(eq(integrations.id, integrationId))
}
