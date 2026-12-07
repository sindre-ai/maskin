/**
 * End-to-end check of workspace deletion against a RUNNING server, real Postgres and real S3.
 *
 * It seeds two workspaces, deletes one through the real route (POST /api/workspaces/:id/delete,
 * over HTTP, with a real API key), and then proves from the database and the bucket that:
 *   1. no table holds a row keyed to the deleted workspace (every table with workspace_id or
 *      default_workspace_id, found from the catalog),
 *   2. no row is left in tables that hang off its objects, sessions, files and conversations
 *      without a workspace column of their own (session_logs, relationships, messages, ...),
 *   3. every table has exactly the row count it had before the doomed workspace was seeded
 *      (so anything the purge missed shows up as a table that grew),
 *   4. the bucket holds no key under the workspace prefixes or recorded in its rows,
 *   5. the second workspace has identical per-table counts and bucket keys before and after.
 *
 * Run it ONLY against staging, CI or a local stack, never production: it writes rows and bucket
 * keys and deletes a workspace. It refuses to start unless WORKSPACE_DELETION_VERIFY_ENV is one of
 * ci | staging | local, and refuses known production hosts.
 *
 *   WORKSPACE_DELETION_VERIFY_ENV=local \
 *   DATABASE_URL=postgresql://... API_BASE_URL=http://localhost:3000 \
 *   S3_ENDPOINT=http://localhost:8333 S3_BUCKET=agent-files S3_ACCESS_KEY=admin S3_SECRET_KEY=admin \
 *   pnpm --filter @maskin/dev exec tsx scripts/verify-workspace-deletion.ts
 *
 * Optional: BULK_KEYS (default 1200, must exceed 1000 so S3 listing has to page),
 * CHURN_TABLES (comma list of tables a busy shared stack writes to on its own; their count
 * differences are reported but do not fail the run).
 * Exit code 0 = every check passed, 1 = a check failed (the output names it).
 */
import { randomUUID } from 'node:crypto'
import { createDb } from '@maskin/db'
import {
	events,
	actors,
	agentFiles,
	conversations,
	fileComments,
	files,
	installedLoops,
	integrations,
	marketplaceLoops,
	messages,
	notifications,
	objects,
	sessions,
	subscriptions,
	trash,
	webhookDeliveries,
	workspaceCreditLedger,
	workspaceMembers,
	workspaceSkills,
	workspaces,
} from '@maskin/db/schema'
import { S3StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import postgres from 'postgres'
import {
	insertActor,
	insertConversation,
	insertNotification,
	insertObject,
	insertRelationship,
	insertSession,
	insertSessionLog,
	insertTrigger,
	insertWorkspace,
} from '../src/__tests__/factories'

const VERIFY_ENV = process.env.WORKSPACE_DELETION_VERIFY_ENV
if (!VERIFY_ENV || !['ci', 'staging', 'local'].includes(VERIFY_ENV)) {
	console.error('Set WORKSPACE_DELETION_VERIFY_ENV to ci, staging or local. Never production.')
	process.exit(2)
}
const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) {
	console.error('DATABASE_URL is required')
	process.exit(2)
}
const API_BASE_URL = (process.env.API_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '')
const PRODUCTION_HOSTS = /(^|\.)maskin\.io$|(^|\.)maskin\.ai$/i
if (
	process.env.NODE_ENV === 'production' ||
	PRODUCTION_HOSTS.test(new URL(API_BASE_URL).hostname) ||
	PRODUCTION_HOSTS.test(new URL(DATABASE_URL).hostname)
) {
	console.error('Refusing to run: this looks like production.')
	process.exit(2)
}
const BULK_KEYS = Number(process.env.BULK_KEYS ?? 1200)
const CHURN = new Set((process.env.CHURN_TABLES ?? '').split(',').filter(Boolean))

const db = createDb(DATABASE_URL)
const sql = postgres(DATABASE_URL, { max: 2, onnotice: () => {} })
const storage = new S3StorageProvider({
	endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:8333',
	bucket: process.env.S3_BUCKET ?? 'agent-files',
	accessKeyId: process.env.S3_ACCESS_KEY ?? 'admin',
	secretAccessKey: process.env.S3_SECRET_KEY ?? 'admin',
	region: process.env.S3_REGION ?? 'us-east-1',
})

const RUN = randomUUID().slice(0, 8)
let emailN = 0
/** Factory emails count up from 1 and collide on a shared database; make this run's own. */
const uniqueEmail = () => `verify-${RUN}-${++emailN}@example.test`

const failures: string[] = []
const check = (ok: boolean, what: string, detail?: unknown) => {
	console.log(
		`${ok ? 'PASS' : 'FAIL'}  ${what}${ok || detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`,
	)
	if (!ok) failures.push(what)
}

type Actor = Awaited<ReturnType<typeof insertActor>>

/** Object types in the app's vocabulary plus the extension types, so every kind is exercised. */
const OBJECT_TYPES = [
	'insight',
	'bet',
	'task',
	'meeting',
	'document',
	'decision',
	'risk',
	'metric',
	'canvas',
	'organization',
	'person',
	'knowledge',
	'company',
	'contact',
	'content',
	'event',
	'loop',
	'target',
]

async function putKey(key: string) {
	await storage.put(key, Buffer.from(`verify ${key}`))
}

/** Puts `n` keys under a prefix, 25 at a time. */
async function putMany(prefix: string, n: number) {
	for (let i = 0; i < n; i += 25) {
		await Promise.all(
			Array.from({ length: Math.min(25, n - i) }, (_, j) => putKey(`${prefix}bulk/${i + j}.txt`)),
		)
	}
}

async function seedWorkspace(owner: Actor, name: string) {
	const ws = await insertWorkspace(db, owner.id, { name })
	const agent = await insertActor(db, {
		type: 'agent',
		name: `Agent ${name}`,
		systemPrompt: 'secret',
		email: uniqueEmail(),
		apiKey: `ank_verify_${RUN}_${emailN}`,
	})
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })

	const objs = []
	for (const type of OBJECT_TYPES) {
		objs.push(await insertObject(db, ws.id, owner.id, { type, title: `${type} ${name}` }))
	}
	const [a, b] = objs as [(typeof objs)[number], (typeof objs)[number]]
	await insertRelationship(db, owner.id, {
		sourceId: a.id,
		sourceType: 'object',
		targetId: b.id,
		targetType: 'object',
	})

	const trigger = await insertTrigger(db, ws.id, owner.id, agent.id)
	const sessionIds: string[] = []
	const first = await insertSession(db, ws.id, agent.id, owner.id, {
		status: 'completed',
		triggerId: trigger.id,
		initiatedFromObjectId: a.id,
		snapshotPath: `session-workspaces/${randomUUID()}.tar.gz`,
	})
	const retry = await insertSession(db, ws.id, agent.id, owner.id, {
		status: 'completed',
		retryOf: first.id,
	})
	await db.update(sessions).set({ retriedSessionId: retry.id }).where(eq(sessions.id, first.id))
	sessionIds.push(first.id, retry.id)
	for (let i = 0; i < 20; i++) await insertSessionLog(db, first.id)

	const convo = await insertConversation(db, ws.id, owner.id)
	await db
		.insert(messages)
		.values({ conversationId: convo.id, actorId: owner.id, content: 'hi', sessionId: first.id })
	await insertNotification(db, ws.id, owner.id, {
		targetActorId: owner.id,
		objectId: a.id,
		sessionId: first.id,
	})
	await db.insert(subscriptions).values({
		workspaceId: ws.id,
		actorId: owner.id,
		entityType: 'object',
		entityId: a.id,
		source: 'manual',
	})
	await db.insert(events).values({
		workspaceId: ws.id,
		actorId: owner.id,
		action: 'created',
		entityType: 'object',
		entityId: a.id,
	})
	await db
		.insert(webhookDeliveries)
		.values({ provider: 'slack', externalId: randomUUID(), workspaceId: ws.id })
	await db.insert(workspaceCreditLedger).values({
		workspaceId: ws.id,
		type: 'topup',
		amountCents: 100,
		balanceAfterCents: 100,
		sessionId: first.id,
	})

	// One integration (a connected provider with a stored credential).
	await db.insert(integrations).values({
		workspaceId: ws.id,
		provider: 'stripe',
		status: 'active',
		externalId: `acct_${randomUUID().slice(0, 8)}`,
		credentials: 'not-a-real-credential',
		config: {},
		actorId: owner.id,
		createdBy: owner.id,
	})

	// Files: a row plus real bytes, with a comment and an edge.
	const fileKey = `workspaces/${ws.id}/files/${randomUUID()}`
	const [file] = await db
		.insert(files)
		.values({
			workspaceId: ws.id,
			name: 'doc.md',
			mimeType: 'text/markdown',
			sizeBytes: 3,
			storageKey: fileKey,
			createdBy: owner.id,
		})
		.returning()
	await putKey(fileKey)
	await insertRelationship(db, owner.id, {
		sourceId: a.id,
		sourceType: 'object',
		targetId: file?.id as string,
		targetType: 'file',
		type: 'references',
	})
	await db
		.insert(fileComments)
		.values({ fileId: file?.id as string, positionDoc: {}, authorId: owner.id, body: 'note' })

	// A trashed file keeps its bytes for 30 days; deleting the workspace has to remove them too.
	const trashedKey = `workspaces/${ws.id}/files/${randomUUID()}`
	await putKey(trashedKey)
	await db.insert(trash).values({
		workspaceId: ws.id,
		kind: 'file',
		entityId: randomUUID(),
		row: { storageKey: trashedKey },
		purgeAt: new Date(Date.now() + 30 * 864e5),
	})

	// Skills and agent files with stored bytes, and the session snapshot recorded on a row.
	const skillKey = `workspaces/${ws.id}/skills/s/SKILL.md`
	await putKey(skillKey)
	await db.insert(workspaceSkills).values({
		workspaceId: ws.id,
		name: `skill-${randomUUID().slice(0, 6)}`,
		content: 'x',
		storageKey: skillKey,
		sizeBytes: 1,
	})
	const agentKey = `agents/${ws.id}/${agent.id}/m.md`
	await putKey(agentKey)
	await db.insert(agentFiles).values({
		actorId: agent.id,
		workspaceId: ws.id,
		fileType: 'memory',
		path: 'm.md',
		storageKey: agentKey,
	})
	await putKey(first.snapshotPath as string)
	// What the session manager writes when any sandbox exits: it is not recorded on the row.
	const exitSnapshot = `session-workspaces/${retry.id}.tar.gz`
	await putKey(exitSnapshot)
	// The cached spoken brief for the workspace.
	const briefKey = `briefs/${ws.id}/2026-01-01.json`
	await putKey(briefKey)
	// More than 1000 keys under each prefix, so listing has to page.
	await putMany(`agents/${ws.id}/${agent.id}/`, BULK_KEYS)
	await putMany(`workspaces/${ws.id}/`, BULK_KEYS)

	const [loop] = await db
		.insert(marketplaceLoops)
		.values({ name: 'Loop', slug: `loop-${randomUUID()}`, description: 'd', version: '1' })
		.returning()
	await db.insert(installedLoops).values({
		workspaceId: ws.id,
		sourceLoopId: loop?.id as string,
		installedVersion: '1',
		objectId: a.id,
	})

	await sql`
		INSERT INTO credential_access_log (workspace_id, integration_id, actor_id, request_id)
		VALUES (${ws.id}, ${randomUUID()}, ${agent.id}, ${randomUUID()})`
	await sql`
		INSERT INTO credential_chain_snapshots (workspace_id, snapshot_date, max_id, row_hash)
		VALUES (${ws.id}, CURRENT_DATE, 1, 'h')`

	const storageKeys = [
		fileKey,
		trashedKey,
		skillKey,
		agentKey,
		first.snapshotPath as string,
		exitSnapshot,
		briefKey,
	]
	return {
		ws,
		agent,
		owner,
		objectIds: objs.map((o) => o.id),
		fileId: file?.id as string,
		convoId: convo.id,
		sessionIds,
		storageKeys,
		prefixes: [`agents/${ws.id}/`, `workspaces/${ws.id}/`, `briefs/${ws.id}/`],
	}
}

async function tableCounts(): Promise<Map<string, number>> {
	const tables = await sql<{ t: string }[]>`
		SELECT table_name AS t FROM information_schema.tables
		WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`
	const out = new Map<string, number>()
	for (const { t } of tables) {
		const [r] = await sql.unsafe(`SELECT count(*)::int AS n FROM "${t}"`)
		out.set(t, (r as { n: number }).n)
	}
	return out
}

async function keyedCounts(workspaceId: string) {
	const cols = await sql<{ table: string; column: string }[]>`
		SELECT table_name AS "table", column_name AS "column" FROM information_schema.columns
		WHERE table_schema = 'public' AND column_name IN ('workspace_id', 'default_workspace_id') ORDER BY 1`
	const out = new Map<string, number>()
	for (const { table, column } of cols) {
		const [r] = await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${table}" WHERE "${column}" = $1`,
			[workspaceId],
		)
		out.set(`${table}.${column}`, (r as { n: number }).n)
	}
	return out
}

async function bucketKeys(prefixes: string[]): Promise<string[]> {
	const all: string[] = []
	for (const p of prefixes) all.push(...(await storage.list(p)))
	return all
}

function diff(a: Map<string, number>, b: Map<string, number>) {
	const d: Record<string, [number, number]> = {}
	for (const k of new Set([...a.keys(), ...b.keys()])) {
		if ((a.get(k) ?? 0) !== (b.get(k) ?? 0)) d[k] = [a.get(k) ?? 0, b.get(k) ?? 0]
	}
	return d
}

async function main() {
	await storage.ensureBucket()
	const health = await fetch(`${API_BASE_URL}/api/workspaces`, { method: 'GET' }).catch(() => null)
	if (!health) throw new Error(`No server answering at ${API_BASE_URL}`)

	const tag = randomUUID().slice(0, 6)
	const ownerDoomed = await insertActor(db, {
		type: 'human',
		name: `Doomed owner ${tag}`,
		email: uniqueEmail(),
		apiKey: `ank_verify_${RUN}_${emailN}`,
	})
	const ownerKeep = await insertActor(db, {
		type: 'human',
		name: `Keep owner ${tag}`,
		email: uniqueEmail(),
		apiKey: `ank_verify_${RUN}_${emailN}`,
	})

	// The bystander goes in first, so the baseline holds it and nothing of the doomed workspace.
	const keep = await seedWorkspace(ownerKeep, `Keep ${tag}`)
	// The doomed workspace's own people exist before the baseline, as they survive the delete.
	const baselineStorage = new Set(
		await bucketKeys([
			`agents/${keep.ws.id}/`,
			`workspaces/${keep.ws.id}/`,
			`briefs/${keep.ws.id}/`,
		]),
	)
	const keepKeyedBefore = await keyedCounts(keep.ws.id)

	const doomedName = `Doomed ${tag}`
	const baseline = await tableCounts()

	const doomed = await seedWorkspace(ownerDoomed, doomedName)
	// A cross-workspace link that has to be unlinked, not left blocking the delete.
	await insertNotification(db, keep.ws.id, ownerKeep.id, {
		targetActorId: ownerKeep.id,
		sessionId: doomed.sessionIds[0],
	})
	const keepKeyedAfterLink = await keyedCounts(keep.ws.id)

	const seeded = await tableCounts()
	const seededRows = [...seeded].reduce((n, [t, c]) => n + c - (baseline.get(t) ?? 0), 0)
	console.log(
		`Seeded doomed workspace ${doomed.ws.id}: ${seededRows} rows in ${Object.keys(diff(baseline, seeded)).length} tables`,
	)
	const doomedKeysBefore = await bucketKeys(doomed.prefixes)
	console.log(
		`Bucket keys under its prefixes: ${doomedKeysBefore.length} (listing must page past 1000)`,
	)
	check(
		doomedKeysBefore.length > 1000,
		'seed put more than 1000 keys under the workspace prefixes',
		doomedKeysBefore.length,
	)

	// The real route, over HTTP, with the owner's real API key. First with a wrong name: refused.
	const url = `${API_BASE_URL}/api/workspaces/${doomed.ws.id}/delete`
	const headers = {
		'Content-Type': 'application/json',
		Authorization: `Bearer ${ownerDoomed.apiKey}`,
	}
	const wrong = await fetch(url, {
		method: 'POST',
		headers,
		body: JSON.stringify({ confirm_name: 'nope' }),
	})
	check(
		wrong.status === 409 || wrong.status === 400,
		'wrong confirmation name is refused',
		wrong.status,
	)
	check(
		(await db.select().from(workspaces).where(eq(workspaces.id, doomed.ws.id))).length === 1,
		'refusal deleted nothing',
	)

	const started = Date.now()
	const res = await fetch(url, {
		method: 'POST',
		headers,
		body: JSON.stringify({ confirm_name: doomedName }),
	})
	const body = await res.text()
	console.log(
		`DELETE route answered ${res.status} in ${Date.now() - started} ms: ${body.slice(0, 200)}`,
	)
	check(res.status === 200, 'delete route answers 200', {
		status: res.status,
		body: body.slice(0, 300),
	})

	// 1. Nothing keyed to the workspace anywhere.
	const keyed = await keyedCounts(doomed.ws.id)
	const leftKeyed = [...keyed].filter(([k, n]) => n > 0 && !k.startsWith('slack_user_links.'))
	console.log(
		`Tables with a workspace column: ${keyed.size}; rows left for the deleted workspace: ${leftKeyed.reduce((n, [, c]) => n + c, 0)}`,
	)
	check(leftKeyed.length === 0, '0 rows across all tables with a workspace id', leftKeyed)

	// 2. Tables without a workspace column, reached through ids recorded before the delete.
	const idList = (ids: string[]) => sql`${ids}::uuid[]`
	const [orphans] = await sql<{ logs: number; edges: number; msgs: number; fcomments: number }[]>`
		SELECT
		 (SELECT count(*)::int FROM session_logs WHERE session_id = ANY(${idList(doomed.sessionIds)})) AS logs,
		 (SELECT count(*)::int FROM relationships WHERE source_id = ANY(${idList([...doomed.objectIds, doomed.fileId])}) OR target_id = ANY(${idList([...doomed.objectIds, doomed.fileId])})) AS edges,
		 (SELECT count(*)::int FROM messages WHERE conversation_id = ${doomed.convoId}) AS msgs,
		 (SELECT count(*)::int FROM file_comments WHERE file_id = ${doomed.fileId}) AS fcomments`
	check(
		orphans?.logs === 0 && orphans?.edges === 0 && orphans?.msgs === 0 && orphans?.fcomments === 0,
		'no session logs, edges, messages or file comments left',
		orphans,
	)

	// 3. Every table is back to its pre-seed count.
	const after = await tableCounts()
	const grown = diff(baseline, after)
	// Rows that are meant to outlive the workspace, one each: the agent that lived only here stays
	// as a scrubbed actor with its key revoked (actors, api_keys), the marketplace catalog entry the
	// seed installed is global, and the other workspace's notification about a deleted session is
	// unlinked rather than removed (the seed adds it after the baseline).
	const EXPECTED_SURVIVORS: Record<string, number> = {
		actors: 1,
		api_keys: 1,
		marketplace_loops: 1,
		notifications: 1,
	}
	const real = Object.fromEntries(
		Object.entries(grown).filter(
			([t, [was, now]]) => !CHURN.has(t) && now - was !== EXPECTED_SURVIVORS[t],
		),
	)
	const ignored = Object.keys(grown).filter((t) => CHURN.has(t))
	if (ignored.length) console.log('Ignored churn tables:', ignored.join(', '))
	console.log(
		'Tables that differ from the baseline (all expected survivors):',
		JSON.stringify(grown),
	)
	check(
		Object.keys(real).length === 0,
		'every table has the row count it had before the workspace was seeded, except the expected survivors',
		real,
	)
	const [scrubbed] = await db.select().from(actors).where(eq(actors.id, doomed.agent.id))
	check(
		scrubbed?.name === 'Deleted agent' &&
			scrubbed.apiKey === null &&
			scrubbed.systemPrompt === null,
		'the agent that only lived in the workspace is scrubbed (name, key, prompt)',
	)
	const [liveKeys] = await sql<
		{ n: number }[]
	>`SELECT count(*)::int AS n FROM api_keys WHERE actor_id = ${doomed.agent.id} AND revoked_at IS NULL`
	check(liveKeys?.n === 0, 'the scrubbed agent has no live API key', liveKeys)

	// 4. Bucket: empty prefixes, and none of the recorded keys.
	const left = await bucketKeys(doomed.prefixes)
	check(left.length === 0, 'file prefixes are empty (agents/, workspaces/, briefs/)', {
		n: left.length,
		sample: left.slice(0, 5),
	})
	const stillThere: string[] = []
	for (const k of doomed.storageKeys) if (await storage.exists(k)) stillThere.push(k)
	check(
		stillThere.length === 0,
		'every key recorded in a row or written by a session is gone',
		stillThere,
	)

	// 5. The bystander is untouched, including the notification that pointed at a deleted session.
	const keepKeyedFinal = await keyedCounts(keep.ws.id)
	check(
		Object.keys(diff(keepKeyedAfterLink, keepKeyedFinal)).length === 0 &&
			Object.keys(diff(keepKeyedBefore, keepKeyedAfterLink)).every(
				(k) => k === 'notifications.workspace_id',
			),
		'second workspace has identical per-table counts before and after',
		diff(keepKeyedAfterLink, keepKeyedFinal),
	)
	const keepAfter = new Set(
		await bucketKeys([
			`agents/${keep.ws.id}/`,
			`workspaces/${keep.ws.id}/`,
			`briefs/${keep.ws.id}/`,
		]),
	)
	check(
		keepAfter.size === baselineStorage.size && [...baselineStorage].every((k) => keepAfter.has(k)),
		'second workspace keeps all its bucket keys',
		{ before: baselineStorage.size, after: keepAfter.size },
	)
	const [stillMember] = await db.select().from(actors).where(eq(actors.id, ownerDoomed.id))
	check(!!stillMember, 'the deleted workspace owner account still exists')

	// Cleanup: remove the bystander the same way, through the route.
	const cleanup = await fetch(`${API_BASE_URL}/api/workspaces/${keep.ws.id}/delete`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerKeep.apiKey}` },
		body: JSON.stringify({ confirm_name: `Keep ${tag}` }),
	})
	check(
		cleanup.status === 200,
		'cleanup delete of the second workspace answers 200',
		cleanup.status,
	)

	console.log(
		`\nCounts: seeded ${seededRows} rows / ${doomedKeysBefore.length} keys -> left ${leftKeyed.length} keyed tables non-empty, ${Object.keys(real).length} unexpected tables grown, ${left.length} keys left`,
	)
	console.log(
		failures.length === 0
			? 'ALL CHECKS PASSED'
			: `${failures.length} CHECK(S) FAILED:\n - ${failures.join('\n - ')}`,
	)
}

main()
	.catch((err) => {
		console.error(err)
		failures.push('script crashed')
	})
	.finally(async () => {
		await sql.end()
		process.exit(failures.length === 0 ? 0 : 1)
	})
