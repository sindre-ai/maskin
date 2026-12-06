import { randomUUID } from 'node:crypto'
import type { Database } from '@maskin/db'
import { integrations, objects, relationships, workspaceMembers } from '@maskin/db/schema'
import type { SafeMetadata } from '@maskin/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { postComment } from '../lib/comments'
import { getCredential } from '../lib/integrations/lookup'
import { logger } from '../lib/logger'
import { applyObjectUpdate } from '../lib/object-update'
import type { HandlerResult } from './types'

/**
 * Sync sign-ups to contacts, in code. Replaces the model session of the same name: PostHog says
 * who signed up and what they did, the contact in the CRM is updated to match, and a model is only
 * started for what needs judgment (a sign-up with no contact yet, and the nudge note for a stalled
 * trial).
 *
 * What the code does, as the session did:
 *  - reads signup_completed and trial_started from the last 36 hours, and the last 7 days of
 *    activity for those people and for every contact already at trial_active or signed_up;
 *  - finds the contact by email (the one in the sales flow when there are several);
 *  - merges product_stage, signed_up_at, trial_started_at, last_active_at and usage_note into the
 *    contact's metadata, never replacing what is there and never moving a stage backward;
 *  - applies the loop's "Sign-up status:" line: moves a contact forward in the pipeline to that
 *    status, never backward, never touching converted, rejected or not_interested;
 *  - links the contact into the activation flow and posts the same comments;
 *  - leaves alone contacts with held_reason, dnc or needs_review.
 *
 * Nothing is sent to anyone from here. A failed PostHog read throws, so the run shows as failed
 * and writes nothing from that run.
 */

const DEFAULT_WINDOW_HOURS = 36
const ACTIVITY_DAYS = 7
const STALLED_WORKING_DAYS = 3
const EMAIL_CHUNK = 200
const EMAIL_RE = /^[^\s@'"\\]+@[^\s@'"\\]+\.[^\s@'"\\]+$/

/** Pipeline order, earliest first. A status that is not here is never moved. */
export const PIPELINE_STATUSES = [
	'new_lead',
	'qualified',
	'initial_contact',
	'in_conversation',
	'meeting_booked',
] as const

const LEFT_ALONE_FIELDS = ['held_reason', 'dnc', 'needs_review'] as const

export const signupSyncSettingsSchema = z.object({
	workspaceId: z.string().uuid(),
	/** The agent that holds the Keychain grant for the PostHog key and that the writes are made as. */
	actorId: z.string().uuid(),
	/** Display name of the PostHog read key in the Keychain (a bring-your-own API key). */
	keyName: z.string().min(1).default('PostHog'),
	projectId: z.string().regex(/^\d+$/),
	host: z.string().url().default('https://eu.i.posthog.com'),
	/** Every contact the handler touches is linked into this flow. */
	activationLoopId: z.string().uuid(),
	/** When several contacts share an email, the one in this flow wins. */
	salesLoopId: z.string().uuid(),
	/** Contact owner names (metadata.owner is sebk, magnus, ...) to the actor to mention. */
	ownerActors: z.record(z.string().uuid()).default({}),
	/** Emails at these domains are ours and are ignored. */
	internalEmailDomains: z.array(z.string().min(1)).default([]),
	windowHours: z.number().int().min(1).max(168).default(DEFAULT_WINDOW_HOURS),
})
export type SignupSyncSettings = z.infer<typeof signupSyncSettingsSchema>

export interface SignupEvent {
	email: string
	event: 'signup_completed' | 'trial_started'
	/** First time the event was seen in the window. */
	at: Date
}

export interface ActivitySummary {
	email: string
	lastAt: Date
	count: number
	/** Most frequent events first. */
	top: Array<{ event: string; count: number }>
}

export interface PosthogReader {
	signups(windowHours: number): Promise<SignupEvent[]>
	activity(emails: string[]): Promise<ActivitySummary[]>
}

export interface ContactRow {
	id: string
	title: string | null
	status: string
	metadata: Record<string, unknown>
	inSalesLoop: boolean
}

export interface SignupSyncStore {
	loopDescription(loopId: string): Promise<string | null>
	findContactsByEmail(emails: string[]): Promise<ContactRow[]>
	listProductContacts(): Promise<ContactRow[]>
	updateContact(args: {
		contactId: string
		metadata: Record<string, unknown>
		status?: string
	}): Promise<void>
	ensureInLoop(loopId: string, objectId: string): Promise<void>
	comment(args: {
		entityId: string
		content: string
		attention: number
		mentions?: string[]
	}): Promise<void>
	isMember(actorId: string): Promise<boolean>
}

export interface SignupSyncDeps {
	store: SignupSyncStore
	reader: PosthogReader
	now: () => Date
}

const emailOf = (metadata: Record<string, unknown>): string | null => {
	const raw = metadata.email
	return typeof raw === 'string' && raw.includes('@') ? raw.trim().toLowerCase() : null
}

const TEST_ACCOUNT_RE = /(^|[+._-])test([+._-]|@)|@(example\.(com|org|net)|test\.)/i

export function isIgnoredEmail(email: string, internalDomains: string[]): boolean {
	const domain = email.split('@')[1] ?? ''
	if (
		internalDomains.some(
			(d) => domain === d.toLowerCase() || domain.endsWith(`.${d.toLowerCase()}`),
		)
	) {
		return true
	}
	return TEST_ACCOUNT_RE.test(email)
}

/** The status named by the loop's "Sign-up status:" line, or null when there is none. */
export function parseSignupStatus(loopContent: string | null): string | null {
	if (!loopContent) return null
	const match = /^\s*Sign-up status:\s*`?([a-z_]+)`?/im.exec(loopContent)
	return match?.[1]?.toLowerCase() ?? null
}

/** The new status for a contact, or null when it stays where it is. Never backward. */
export function statusAfterSignup(current: string, rule: string | null): string | null {
	if (!rule) return null
	const target = (PIPELINE_STATUSES as readonly string[]).indexOf(rule)
	const at = (PIPELINE_STATUSES as readonly string[]).indexOf(current)
	if (target === -1 || at === -1) return null
	return at < target ? rule : null
}

/** Whole weekdays from `from` up to `to`, counting the days that have fully passed. */
export function workingDaysBetween(from: Date, to: Date): number {
	let days = 0
	const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()))
	const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate())
	cursor.setUTCDate(cursor.getUTCDate() + 1)
	while (cursor.getTime() <= end) {
		const dow = cursor.getUTCDay()
		if (dow !== 0 && dow !== 6) days++
		cursor.setUTCDate(cursor.getUTCDate() + 1)
	}
	return days
}

const dateOnly = (d: Date) => d.toISOString().slice(0, 10)

function usageNote(activity: ActivitySummary | undefined, today: Date): string {
	if (!activity || activity.count === 0) {
		return `No events in the last ${ACTIVITY_DAYS} days. Source PostHog, ${dateOnly(today)}.`
	}
	const top = activity.top
		.slice(0, 3)
		.map((t) => `${t.event} x${t.count}`)
		.join(', ')
	return `${activity.count} events in ${ACTIVITY_DAYS} days (${top}). Source PostHog, ${dateOnly(today)}.`
}

function hasHold(metadata: Record<string, unknown>): boolean {
	return LEFT_ALONE_FIELDS.some((f) => {
		const v = metadata[f]
		return v !== undefined && v !== null && v !== false && v !== ''
	})
}

interface Plan {
	contact: ContactRow
	patch: Record<string, unknown>
	newStatus: string | null
	stageFrom: string | null
	stageTo: string | null
	signedUpAt: string | null
	trialStartedAt: string | null
}

/** What changes on one contact. Pure: reads the contact, the events and the rule, writes nothing. */
export function planContact(input: {
	contact: ContactRow
	signup?: Date
	trial?: Date
	activity?: ActivitySummary
	statusRule: string | null
	now: Date
}): Plan {
	const { contact, activity, now } = input
	const meta = contact.metadata
	const patch: Record<string, unknown> = {}
	const stageFrom = typeof meta.product_stage === 'string' ? meta.product_stage : null

	let signedUpAt = typeof meta.signed_up_at === 'string' ? meta.signed_up_at : null
	if (input.signup && !signedUpAt) {
		signedUpAt = input.signup.toISOString()
		patch.signed_up_at = signedUpAt
	}
	let trialStartedAt = typeof meta.trial_started_at === 'string' ? meta.trial_started_at : null
	if (input.trial && !trialStartedAt) {
		trialStartedAt = input.trial.toISOString()
		patch.trial_started_at = trialStartedAt
	}

	// trial_active once a trial start has been seen, signed_up for a sign-up alone. Never backward.
	let stageTo = stageFrom
	if (trialStartedAt) stageTo = 'trial_active'
	else if (signedUpAt && stageFrom !== 'trial_active') stageTo = 'signed_up'
	if (stageTo !== stageFrom && stageTo) patch.product_stage = stageTo

	if (activity && activity.count > 0) {
		const last = activity.lastAt.toISOString()
		const existing =
			typeof meta.last_active_at === 'string' ? Date.parse(meta.last_active_at) : Number.NaN
		if (Number.isNaN(existing) || activity.lastAt.getTime() > existing) patch.last_active_at = last
	}
	const note = usageNote(activity, now)
	if (meta.usage_note !== note) patch.usage_note = note

	const newStatus =
		input.signup || input.trial ? statusAfterSignup(contact.status, input.statusRule) : null

	return {
		contact,
		patch,
		newStatus,
		stageFrom,
		stageTo: stageTo ?? null,
		signedUpAt,
		trialStartedAt,
	}
}

function pickContact(rows: ContactRow[]): ContactRow | undefined {
	return rows.find((r) => r.inSalesLoop) ?? rows[0]
}

interface ModelItem {
	kind: 'no_contact' | 'stalled_trial' | 'owner_not_resolved'
	text: string
}

export async function runPosthogSignupSync(
	deps: SignupSyncDeps,
	settings: SignupSyncSettings,
): Promise<HandlerResult> {
	const { store, reader } = deps
	const now = deps.now()

	const signups = (await reader.signups(settings.windowHours)).filter(
		(s) => !isIgnoredEmail(s.email, settings.internalEmailDomains),
	)
	const productContacts = (await store.listProductContacts()).filter((c) => {
		const email = emailOf(c.metadata)
		return !email || !isIgnoredEmail(email, settings.internalEmailDomains)
	})

	const signupBy = new Map<string, { signup?: Date; trial?: Date }>()
	for (const s of signups) {
		const entry = signupBy.get(s.email) ?? {}
		if (s.event === 'signup_completed') entry.signup = s.at
		else entry.trial = s.at
		signupBy.set(s.email, entry)
	}

	const emails = new Set<string>(signupBy.keys())
	for (const c of productContacts) {
		const e = emailOf(c.metadata)
		if (e) emails.add(e)
	}
	const emailList = [...emails].filter((e) => EMAIL_RE.test(e))
	if (emailList.length === 0) {
		return {
			status: 'done',
			summary: 'No sign-ups and no trial contacts to read.',
			counts: {},
			session: null,
		}
	}

	const activityByEmail = new Map<string, ActivitySummary>()
	for (const a of await reader.activity(emailList)) activityByEmail.set(a.email, a)

	const matched = await store.findContactsByEmail([...signupBy.keys()])
	const byEmail = new Map<string, ContactRow[]>()
	for (const c of matched) {
		const e = emailOf(c.metadata)
		if (e) byEmail.set(e, [...(byEmail.get(e) ?? []), c])
	}

	const statusRule = parseSignupStatus(await store.loopDescription(settings.activationLoopId))

	// Contacts to work on: one per sign-up email, then the product contacts not already in there.
	const work = new Map<
		string,
		{ contact: ContactRow; signup?: Date; trial?: Date; email: string }
	>()
	const modelItems: ModelItem[] = []
	for (const [email, ev] of signupBy) {
		const contact = pickContact(byEmail.get(email) ?? [])
		if (!contact) {
			const act = activityByEmail.get(email)
			modelItems.push({
				kind: 'no_contact',
				text: `${email}: signed up ${ev.signup ? dateOnly(ev.signup) : 'earlier'}${
					ev.trial ? `, trial started ${dateOnly(ev.trial)}` : ''
				}. ${usageNote(act, now)} No contact has this email: look for one by company domain, otherwise create it as the sign-up rule says, tag it and link it into the sales and activation flows.`,
			})
			continue
		}
		work.set(contact.id, { contact, signup: ev.signup, trial: ev.trial, email })
	}
	for (const c of productContacts) {
		if (work.has(c.id)) continue
		const email = emailOf(c.metadata)
		if (email) work.set(c.id, { contact: c, email })
	}

	const counts = {
		signups: signupBy.size,
		updated: 0,
		moved: 0,
		commented: 0,
		skipped_held: 0,
		to_model: 0,
	}
	for (const { contact, signup, trial, email } of work.values()) {
		if (hasHold(contact.metadata)) {
			counts.skipped_held++
			continue
		}
		const plan = planContact({
			contact,
			signup,
			trial,
			activity: activityByEmail.get(email),
			statusRule,
			now,
		})

		// A person who is stalled: no activity for three working days while on a trial.
		const stage = plan.stageTo
		const lastActive =
			(typeof (plan.patch.last_active_at ?? contact.metadata.last_active_at) === 'string'
				? ((plan.patch.last_active_at ?? contact.metadata.last_active_at) as string)
				: null) ??
			plan.trialStartedAt ??
			plan.signedUpAt
		let stalledListed = false
		if (stage === 'trial_active' && lastActive) {
			const ref = new Date(lastActive)
			if (
				!Number.isNaN(ref.getTime()) &&
				workingDaysBetween(ref, now) >= STALLED_WORKING_DAYS &&
				contact.metadata.nudge_listed_for !== lastActive
			) {
				plan.patch.nudge_listed_for = lastActive
				stalledListed = true
			}
		}

		const stageChanged = plan.stageFrom !== plan.stageTo && plan.stageTo !== null
		if (Object.keys(plan.patch).length > 0 || plan.newStatus) {
			await store.updateContact({
				contactId: contact.id,
				metadata: plan.patch,
				...(plan.newStatus ? { status: plan.newStatus } : {}),
			})
			counts.updated++
			if (plan.newStatus) counts.moved++
		}
		await store.ensureInLoop(settings.activationLoopId, contact.id)

		if (stageChanged || plan.newStatus) {
			const parts: string[] = []
			if (plan.signedUpAt) parts.push(`Signed up on ${plan.signedUpAt.slice(0, 10)}`)
			if (plan.trialStartedAt) parts.push(`trial started ${plan.trialStartedAt.slice(0, 10)}`)
			if (plan.newStatus) parts.push(`status moved from ${contact.status} to ${plan.newStatus}`)
			else if (stageChanged) parts.push(`product stage ${plan.stageTo}`)
			await store.comment({ entityId: contact.id, content: `${parts.join(', ')}.`, attention: 2 })
			counts.commented++

			const owner = contact.metadata.owner
			const topLine = usageNote(activityByEmail.get(email), now)
			const ownerActor = typeof owner === 'string' ? (settings.ownerActors[owner] ?? null) : null
			if (ownerActor && (await store.isMember(ownerActor))) {
				await store.comment({
					entityId: contact.id,
					content: `Signed up${plan.trialStartedAt ? ' and started a trial' : ''}. ${topLine}`,
					attention: 3,
					mentions: [ownerActor],
				})
			} else if (typeof owner === 'string' && owner && owner !== 'unassigned') {
				modelItems.push({
					kind: 'owner_not_resolved',
					text: `${contact.title ?? contact.id} (${contact.id}) moved to ${plan.stageTo}; owner "${owner}" has no actor set in the handler settings. Post one short comment mentioning the owner (attention 3): who, when, what they did first.`,
				})
			}
		}

		if (stalledListed) {
			modelItems.push({
				kind: 'stalled_trial',
				text: `${contact.title ?? contact.id} (${contact.id}): trial with no PostHog activity since ${lastActive?.slice(0, 10)}. Post one comment on the contact (attention 3, mention the owner) with a suggested nudge. Nothing is sent.`,
			})
		}
	}

	counts.to_model = modelItems.length
	const session = modelItems.length
		? {
				prompt: `The sign-up sync found ${modelItems.length} thing(s) that need judgment. The data fields, status moves and comments were already done by code; do only these, then stop.\n\n${modelItems
					.map((m, i) => `${i + 1}. [${m.kind}] ${m.text}`)
					.join('\n')}`,
			}
		: null
	return {
		status: 'done',
		summary: `${counts.signups} sign-up(s) read, ${counts.updated} contact(s) updated, ${counts.moved} moved forward, ${modelItems.length} left for a model.`,
		counts,
		session,
	}
}

/** The PostHog read: HogQL over the query API with a read-scoped personal API key. */
export function createPosthogReader(args: {
	apiKey: string
	projectId: string
	host: string
	fetchImpl?: typeof fetch
}): PosthogReader {
	const doFetch = args.fetchImpl ?? fetch
	const url = `${args.host.replace(/\/$/, '')}/api/projects/${encodeURIComponent(args.projectId)}/query/`
	const run = async (query: string): Promise<unknown[][]> => {
		const res = await doFetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.apiKey}` },
			body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }),
			signal: AbortSignal.timeout(30_000),
		})
		if (!res.ok) throw new Error(`PostHog query failed with status ${res.status}`)
		const json = (await res.json()) as { results?: unknown[][]; error?: string }
		if (json.error || !Array.isArray(json.results)) {
			throw new Error(`PostHog query returned an error: ${json.error ?? 'no results'}`)
		}
		return json.results
	}
	return {
		async signups(windowHours) {
			const hours = Math.max(1, Math.floor(windowHours))
			const rows = await run(`
SELECT lower(toString(person.properties.email)) AS email, event, min(timestamp) AS first_at
FROM events
WHERE event IN ('signup_completed', 'trial_started')
  AND timestamp >= now() - INTERVAL ${hours} HOUR
  AND person.properties.email IS NOT NULL
GROUP BY email, event
LIMIT 1000`)
			const out: SignupEvent[] = []
			for (const [email, event, at] of rows) {
				if (typeof email !== 'string' || !EMAIL_RE.test(email)) continue
				if (event !== 'signup_completed' && event !== 'trial_started') continue
				const when = new Date(String(at))
				if (Number.isNaN(when.getTime())) continue
				out.push({ email, event, at: when })
			}
			return out
		},
		async activity(emails) {
			const safe = emails.filter((e) => EMAIL_RE.test(e))
			const byEmail = new Map<string, ActivitySummary>()
			for (let i = 0; i < safe.length; i += EMAIL_CHUNK) {
				const list = safe
					.slice(i, i + EMAIL_CHUNK)
					.map((e) => `'${e.replace(/'/g, "''")}'`)
					.join(', ')
				const rows = await run(`
SELECT lower(toString(person.properties.email)) AS email, event, count() AS n, max(timestamp) AS last_at
FROM events
WHERE timestamp >= now() - INTERVAL ${ACTIVITY_DAYS} DAY
  AND lower(toString(person.properties.email)) IN (${list})
GROUP BY email, event
LIMIT 5000`)
				for (const [email, event, n, lastAt] of rows) {
					if (typeof email !== 'string' || typeof event !== 'string') continue
					const when = new Date(String(lastAt))
					if (Number.isNaN(when.getTime())) continue
					const entry = byEmail.get(email) ?? { email, lastAt: when, count: 0, top: [] }
					const count = Number(n) || 0
					entry.count += count
					entry.top.push({ event, count })
					if (when.getTime() > entry.lastAt.getTime()) entry.lastAt = when
					byEmail.set(email, entry)
				}
			}
			for (const entry of byEmail.values()) entry.top.sort((a, b) => b.count - a.count)
			return [...byEmail.values()]
		},
	}
}

/** The database side, as the actor the settings name. */
export function createSignupSyncStore(db: Database, settings: SignupSyncSettings): SignupSyncStore {
	const { workspaceId, actorId } = settings
	const toRows = async (
		rows: Array<{ id: string; title: string | null; status: string; metadata: unknown }>,
	): Promise<ContactRow[]> => {
		if (rows.length === 0) return []
		const inSales = await db
			.select({ id: relationships.targetId })
			.from(relationships)
			.where(
				and(
					eq(relationships.sourceId, settings.salesLoopId),
					eq(relationships.type, 'in_loop'),
					inArray(
						relationships.targetId,
						rows.map((r) => r.id),
					),
				),
			)
		const salesIds = new Set(inSales.map((r) => r.id))
		return rows.map((r) => ({
			id: r.id,
			title: r.title,
			status: r.status,
			metadata: (r.metadata ?? {}) as Record<string, unknown>,
			inSalesLoop: salesIds.has(r.id),
		}))
	}
	const columns = {
		id: objects.id,
		title: objects.title,
		status: objects.status,
		metadata: objects.metadata,
	}
	return {
		async loopDescription(loopId) {
			const [row] = await db
				.select({ content: objects.content })
				.from(objects)
				.where(and(eq(objects.id, loopId), eq(objects.workspaceId, workspaceId)))
				.limit(1)
			return row?.content ?? null
		},
		async findContactsByEmail(emails) {
			if (emails.length === 0) return []
			const rows = await db
				.select(columns)
				.from(objects)
				.where(
					and(
						eq(objects.workspaceId, workspaceId),
						eq(objects.type, 'contact'),
						sql`lower(${objects.metadata}->>'email') IN (${sql.join(
							emails.map((e) => sql`${e}`),
							sql`, `,
						)})`,
					),
				)
			return toRows(rows)
		},
		async listProductContacts() {
			const rows = await db
				.select(columns)
				.from(objects)
				.where(
					and(
						eq(objects.workspaceId, workspaceId),
						eq(objects.type, 'contact'),
						sql`${objects.metadata}->>'product_stage' IN ('trial_active', 'signed_up')`,
					),
				)
			return toRows(rows)
		},
		async updateContact({ contactId, metadata, status }) {
			await db.transaction((tx) =>
				applyObjectUpdate(tx, {
					id: contactId,
					actorId,
					body: { metadata: metadata as SafeMetadata, ...(status ? { status } : {}) },
				}),
			)
		},
		async ensureInLoop(loopId, objectId) {
			await db
				.insert(relationships)
				.values({
					sourceType: 'object',
					sourceId: loopId,
					targetType: 'object',
					targetId: objectId,
					type: 'in_loop',
					createdBy: actorId,
				})
				.onConflictDoNothing({
					target: [relationships.sourceId, relationships.targetId, relationships.type],
				})
		},
		async comment({ entityId, content, attention, mentions }) {
			await postComment(db, {
				workspaceId,
				actorId,
				entityId,
				content,
				attention,
				...(mentions ? { mentions } : {}),
			})
		},
		async isMember(id) {
			const [row] = await db
				.select({ id: workspaceMembers.actorId })
				.from(workspaceMembers)
				.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.actorId, id)))
				.limit(1)
			return Boolean(row)
		},
	}
}

/** Reads the PostHog key through the Keychain's choke point, as the actor the settings name. */
async function readPosthogKey(db: Database, settings: SignupSyncSettings): Promise<string | null> {
	const [row] = await db
		.select({ id: integrations.id })
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, settings.workspaceId),
				eq(integrations.providerMode, 'byo_apikey'),
				eq(integrations.displayName, settings.keyName),
				eq(integrations.status, 'active'),
			),
		)
		.limit(1)
	if (!row) return null
	const credential = await getCredential(db, settings.workspaceId, row.id, {
		requestingActorId: settings.actorId,
		outboundTarget: new URL(settings.host).host,
		requestId: `posthog-signup-sync:${randomUUID()}`,
	})
	return credential.value
}

/** Entry point for the runner: settings come from the trigger. */
export async function runPosthogSignupSyncHandler(
	db: Database,
	rawSettings: unknown,
): Promise<HandlerResult> {
	const settings = signupSyncSettingsSchema.parse(rawSettings)
	const apiKey = await readPosthogKey(db, settings)
	if (!apiKey) {
		logger.warn(
			'PostHog sign-up sync: no usable PostHog key in the Keychain; nothing was changed',
			{
				keyName: settings.keyName,
			},
		)
		return {
			status: 'skipped',
			summary: `No active PostHog key named ${settings.keyName} in the Keychain. Nothing was changed.`,
			counts: {},
			session: null,
		}
	}
	return runPosthogSignupSync(
		{
			store: createSignupSyncStore(db, settings),
			reader: createPosthogReader({
				apiKey,
				projectId: settings.projectId,
				host: settings.host,
			}),
			now: () => new Date(),
		},
		settings,
	)
}
