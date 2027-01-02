import './lib/sentry'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import {
	AGENT_PUSH_DIRECTORIES,
	type AgentPushDirectory,
	MODEL_NAME_RE,
	type PushAgentFilesResponse,
	type StopSessionOutcome,
	buildSetModelRequest,
} from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { type Context, Hono } from 'hono'
import { stream } from 'hono/streaming'
import { z } from 'zod'
import { bearerAuth } from './lib/auth'
import { resolveBuildInfo } from './lib/build-info'
import { type AgentServerEnv, parseEnv } from './lib/env'
import { checkHostHealth, createHealthTransitionLogger } from './lib/host-health'
import { logger } from './lib/logger'
import { startMetricsServer } from './lib/metrics'
import { Sentry } from './lib/sentry'
import { StallTracker } from './lib/stall-tracker'
import { ImageWarmer } from './services/image-warmer'
import { InputQueue } from './services/input-queue'
import {
	type MicrosandboxDeps,
	type PullPolicy,
	SECRET_HOST_RE,
	defaultRunner,
	ensureAgentServerSshKey,
	launchSessionExec,
	listSandboxNames,
	readMsbVersion,
	removeSandbox,
	spawnSession,
	stopSandbox,
	waitForCompletion,
} from './services/microsandbox'
import {
	deleteSessionDir,
	pullSessionWorkspace,
	pushSessionWorkspace,
	stageSessionSkills,
} from './services/session-workspace'
import {
	DESKTOP_PREFIX,
	DesktopLimitError,
	WorkspaceDesktopRegistry,
	handleDesktopUpgrade,
	isValidAgentId,
	isValidWorkspaceId,
} from './services/workspace-desktop'

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

// Skill-name whitelist mirroring `workspaceSkills.name`'s file-system safety
// contract — reject anything with a slash, `..`, or a NUL byte before it
// becomes a directory name under `<sessionDir>/skills/`. Same regex that
// `pullWorkspaceSkillsForAgent`'s DB layer already enforces on write, applied
// here so a poisoned manifest (e.g. via a stolen bearer token) can't escape
// the mount and land bytes elsewhere on the host.
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
// Each entry lands at `<sessionDir>/skills/<name>/<relativePath>`. The
// relative-path regex forbids leading slashes, `..` segments and NUL bytes
// so a folder skill can't traverse out of its own directory. The full-file-
// listing pattern is intentionally strict — an empty prefix means "at the
// skill root" (i.e. `SKILL.md` — the common single-file case).
const SKILL_RELATIVE_PATH_RE =
	/^(?!\.\.?(?:\/|$))(?!.*\/\.\.?(?:\/|$))[A-Za-z0-9._][A-Za-z0-9._/-]*$/
// Storage keys are opaque to agent-server; the storage provider validates
// the actual key on `.get()`. But we still cap length and reject control
// bytes here as a network-input sanity floor (`.claude/rules/input-validation.md`).
const SKILL_STORAGE_KEY_RE = /^[\x20-\x7e]{1,1024}$/

// Bounded to keep a poisoned/malformed manifest from ballooning the dispatch
// payload beyond a few hundred KB. Real agents attach fewer than 20 skills;
// the ceiling is generous enough that a legitimate change never hits it.
const MAX_MANIFEST_SKILLS = 100
const MAX_MANIFEST_FILES_PER_SKILL = 200

const SESSION_SKILL_MANIFEST_ENTRY_SCHEMA = z.object({
	name: z.string().regex(SKILL_NAME_RE, 'skill name must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
	files: z
		.array(
			z.object({
				relativePath: z
					.string()
					.regex(SKILL_RELATIVE_PATH_RE, 'skill file relativePath must not traverse'),
				storageKey: z.string().regex(SKILL_STORAGE_KEY_RE, 'storageKey out of range'),
			}),
		)
		.min(1)
		.max(MAX_MANIFEST_FILES_PER_SKILL),
})

// Images on a user turn (the screenshot sent when a person hands a computer back). A network-input
// floor: few, of a known type, and of bounded size, so a stolen bearer token cannot push bulk bytes
// through the input queue.
const TURN_IMAGES_SCHEMA = z
	.array(
		z.object({
			media_type: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
			data: z
				.string()
				.max(8 * 1024 * 1024)
				.regex(/^[A-Za-z0-9+/]+={0,2}$/, 'data must be base64'),
		}),
	)
	.max(4)

function parseTurnImages(raw: unknown): z.infer<typeof TURN_IMAGES_SCHEMA> | 'invalid' {
	if (raw === undefined) return []
	const parsed = TURN_IMAGES_SCHEMA.safeParse(raw)
	return parsed.success ? parsed.data : 'invalid'
}

const SESSION_REQUEST_SCHEMA = z.object({
	sessionId: z
		.string()
		.regex(
			/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/,
			'sessionId must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$',
		),
	image: z.string().min(1),
	env: z
		.record(
			z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'env key must be a valid shell identifier'),
			z.string(),
		)
		.default({}),
	// Keys the box must hold only a stand-in for (bet "Keys stay outside the agent's box"). Each is
	// declared to the engine with the sites its real value may go to; apps/dev leaves the key out
	// of `env`. Absent from an older apps/dev, which sends every key in `env` as before.
	secrets: z
		.array(
			z.object({
				name: z
					.string()
					.regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'secret name must be a shell identifier'),
				value: z.string().min(1),
				hosts: z
					.array(z.string().max(253).regex(SECRET_HOST_RE, 'a site must be a host name'))
					.min(1)
					.max(8),
				query: z.boolean().optional(),
				body: z.boolean().optional(),
			}),
		)
		.max(64)
		.default([]),
	memoryMib: z.number().int().positive().optional(),
	cpus: z.number().int().positive().optional(),
	sourceSessionId: z.string().regex(SESSION_ID_RE).optional(),
	// Workspace skills the dispatcher resolved for this session's agent.
	// Staged host-side into `<sessionDir>/skills/<name>/` after the S3
	// snapshot restore and BEFORE `spawnSession` mounts `<sessionDir>` as
	// `/agent` — the only mount that reaches the guest. Optional + `.default([])`
	// so an older apps/dev that predates the field (or a session for an agent
	// with no attached skills) is indistinguishable from an empty manifest
	// and the host-side stager treats them the same.
	skills: z.array(SESSION_SKILL_MANIFEST_ENTRY_SCHEMA).max(MAX_MANIFEST_SKILLS).default([]),
})

// POST /desktops/:workspaceId/:agentId/ports body. The relay port is never
// part of the request: agent-server picks it from the computer's own block.
const EXPOSE_PORT_REQUEST_SCHEMA = z.object({
	session_id: z.string().regex(SESSION_ID_RE),
	guest_port: z.number().int().min(1).max(65535),
})

// How long POST /sessions waits for the previous run of the same session id to finish
// removing its folder and sandbox. Deleting a large workspace can take a while.
const PREVIOUS_RUN_WAIT_MS = 60_000

// POST /sessions/:id/stop body — the settle-side reason/source pair so the
// stop handler can log a legible provenance next to the FORCED_STOP_EXIT_CODE
// seed. Mirrors `StopSessionRequest` in @maskin/shared; kept as a Zod schema
// here so a malformed request is rejected at the boundary rather than
// silently taking a poisoned string into the log line.
const STOP_SESSION_REQUEST_SCHEMA = z.object({
	reason: z.enum(['complete', 'fail', 'timeout', 'stop', 'pause']),
	source: z.enum([
		'sandbox-exit',
		'reaper',
		'reconciler',
		'user-stop',
		'timeout-watchdog',
		'dispatch-queue',
		'idle-watcher',
	]),
})

// POST /sessions/:id/push-agent-files body — the shared constant is the only
// legal input for `directories`; anything else is rejected so a poisoned
// request cannot ask the handler to read from an unbounded relative path.
// `keyPrefix` is derived by apps/dev via `agentStorageS3Prefix` and pinned to
// the `agents/<uuid>/<uuid>` shape so the handler cannot be steered into
// writing outside the agent-scoped tree.
const PUSH_AGENT_FILES_KEY_PREFIX_RE =
	/^agents\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const PUSH_AGENT_FILES_REQUEST_SCHEMA = z.object({
	directories: z.array(z.enum(AGENT_PUSH_DIRECTORIES)).min(1).max(AGENT_PUSH_DIRECTORIES.length),
	keyPrefix: z
		.string()
		.regex(PUSH_AGENT_FILES_KEY_PREFIX_RE, 'keyPrefix must match agents/<id>/<id>'),
})

export type AppDeps = {
	env: AgentServerEnv
	storage: StorageProvider | null
	msb: MicrosandboxDeps
	warmer?: ImageWarmer | null
	/**
	 * Shared with `main()`'s boot-time `reconcileOnBoot` pass so a reattached
	 * `monitorSession()` call for a sandbox that survived a restart writes into
	 * the same map the HTTP handlers below read from. Tests may also inject a
	 * map directly to assert what the /stop and /complete handlers write into
	 * it. Omitted → buildApp creates its own fresh map (still fully
	 * backward-compatible for any caller that doesn't need to share it).
	 */
	sessionExitCodes?: Map<string, number>
	/** Same sharing rationale as `sessionExitCodes` — see its doc comment. */
	sessionLogRouters?: Map<string, (line: string) => void>
	/**
	 * How long POST /sessions waits for the previous run of the same session id to
	 * finish its cleanup before answering 409. Defaults to PREVIOUS_RUN_WAIT_MS;
	 * tests shorten it to reach the timeout.
	 */
	previousRunWaitMs?: number
	/**
	 * Mutable flag flipped by `main()`'s SIGTERM handler. `POST /sessions`
	 * rejects new work with 503 while `draining` is true, so a session request
	 * that arrives in the shutdown window can't be left half-spawned (created
	 * but never registered with `monitorSession`) when the process exits.
	 * Omitted → never drains (always accepts), which is what every existing
	 * test expects.
	 */
	drainState?: { draining: boolean }
	/**
	 * Mutable flag flipped once `main()`'s boot-time `reconcileOnBoot()` pass
	 * finishes (success or failure). `POST /sessions` rejects new work with
	 * 503 while `ready` is false, so a session apps/dev dispatches to this box
	 * in the window between the HTTP listener coming up and reconcileOnBoot's
	 * `msb list` snapshot completing can never be spawned here — otherwise
	 * that snapshot could see the new sandbox and reconcileOnBoot's reattach
	 * loop would call `monitorSession` on it a second time (duplicate S3
	 * push/completion report, clobbered log routing), or worse, apps/dev could
	 * still be mid-write on the session's DB row and report it back as an
	 * unclaimed orphan, causing reconcileOnBoot to force-remove a sandbox that
	 * was just created. Omitted → always ready (always accepts), which is
	 * what every existing test expects.
	 */
	readyState?: { ready: boolean }
	/**
	 * Feeds the `maskin_sessions_stalled` gauges (see lib/stall-tracker.ts).
	 * Shared with `main()` for the same reason as the maps above: the metrics
	 * registry lives out there, and reconcileOnBoot must register the sessions
	 * it reattaches so they are counted as UNOBSERVED rather than silently
	 * omitted. Omitted -> buildApp creates its own, which tests can ignore.
	 */
	stallTracker?: StallTracker
	/**
	 * Workspace desktops (see services/workspace-desktop.ts). Shared with
	 * `main()` for the boot-time reconcile pass and the WebSocket upgrade
	 * handler, which lives on the raw http.Server rather than in Hono. Omitted
	 * → the /desktops routes are not registered.
	 */
	desktops?: WorkspaceDesktopRegistry
}

// How long a session's stdout sits in this box's buffer before being POSTed
// to apps/dev's /agent-server-reconcile ingest route. This is the DOMINANT
// term in end-to-end chat latency: the web client polls session_logs from the
// DB, so nothing can appear in the transcript until this flush lands. Keep it
// at or below the web client's active poll interval (ACTIVE_POLL_MS in
// apps/web/src/hooks/use-session-activity-logs.ts) — raising it there without
// raising it here just adds dead time.
const LOG_FLUSH_INTERVAL_MS = 1_000
const LOG_FLUSH_MAX_LINES = 100

// Comfortably under the log-ingest route's per-line cap (currently 1MB, see
// MAX_LOG_LINE_BYTES in apps/dev/src/routes/agent-server-reconcile.ts) so a
// truncated line is never itself rejected. Coding-agent CLIs routinely emit a
// single NDJSON stdout line with no embedded newline (a full tool result,
// large diff, base64 image) that can reach hundreds of KB or more — batching
// that raw line into a POST used to fail server-side validation for the
// ENTIRE batch (up to 100 lines), silently destroying visibility into the
// rest of the session's output. See
// docs/runbooks/agent-session-failures-2026-08-11.md, Issue 1.
export const MAX_LOG_LINE_BYTES = 60_000

/**
 * Truncate a single log line to at most `maxBytes` (measured in UTF-8 bytes,
 * not JS string length, so multi-byte content like emoji or non-Latin text
 * isn't undercounted) and append a visible marker noting how much was cut.
 * Lines within the limit are returned unchanged.
 */
export function truncateLogLine(line: string, maxBytes: number = MAX_LOG_LINE_BYTES): string {
	const bytes = new TextEncoder().encode(line)
	if (bytes.length <= maxBytes) return line

	const hasTrailingNewline = line.endsWith('\n')
	const truncatedBytes = bytes.subarray(0, maxBytes)
	// Lenient decode: a byte-boundary cut can land mid-codepoint. `fatal: false`
	// drops the partial trailing sequence instead of throwing.
	const truncated = new TextDecoder('utf-8', { fatal: false }).decode(truncatedBytes)
	const droppedBytes = bytes.length - maxBytes
	return `${truncated}...[truncated ${droppedBytes} bytes]${hasTrailingNewline ? '\n' : ''}`
}

/**
 * Fire-and-forget POST to apps/dev reporting the outcome of host-side skill
 * staging for `sessionId`. Feeds the G1 signal set on the dev side —
 * `skills_staged` for the count actually landed on disk, `session_skill_load_failed`
 * for the per-skill failure list — without adding a hard dependency on
 * apps/dev's availability at spawn time. A failed report is logged and
 * dropped; the session boots regardless. Never throws (its caller wraps it
 * in `.catch` but we defend in depth here too).
 */
export async function reportSkillStagingToBackend(
	sessionId: string,
	maskinBaseUrl: string,
	agentServerSecret: string,
	manifestSkills: number,
	stagingResult: { staged: number; failures: { name: string; error: string }[] },
	fetchImpl: typeof fetch = fetch,
): Promise<void> {
	try {
		const res = await fetchImpl(
			`${maskinBaseUrl}/api/internal/agent-servers/sessions/${sessionId}/skill-staging`,
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${agentServerSecret}`,
				},
				body: JSON.stringify({
					manifest_skills: manifestSkills,
					staged: stagingResult.staged,
					failures: stagingResult.failures,
				}),
			},
		)
		if (!res.ok) {
			logger.warn('backend rejected skill-staging report', {
				sessionId,
				status: res.status,
			})
		}
	} catch (err) {
		logger.warn('failed to POST skill-staging report to backend', {
			sessionId,
			error: String(err),
		})
	}
}

// Delay before stopping a microVM after it signals completion. `msb stop` tears
// down the VM's (smoltcp) network, so we must let the {ok:true} response flush
// back to agent-run.sh's report_complete curl FIRST. Stopping synchronously
// strands that curl (it never receives the response, and curl's --max-time is
// not honored once msb destroys the socket), which wedges the VM's EXIT trap and
// leaves the session "running" until the max-duration backstop fires (hours).
const COMPLETE_STOP_DELAY_MS = 2_000

// Exit code seeded into `sessionExitCodes` when a session is force-stopped via
// POST /sessions/:id/stop (as opposed to a graceful exit reported through
// POST /sessions/:id/complete, whose EXIT trap always supplies a real exit
// code). Guarantees that if monitorSession's independent waitForCompletion
// poll ever notices this session's VM went to "stopped" as a side effect of
// the forced kill, it reports a nonzero code — never the 0 default at
// `sessionExitCodes?.get(sessionId) ?? 0` below — so markRemoteSessionComplete
// always computes 'failed', never 'completed', for an explicitly-stopped
// session, even if apps/dev crashes before it can record the stop itself.
// 137 = 128 + SIGKILL(9), the conventional "force-killed" exit code.
//
// Accepted tradeoff: if the session's own agent-run.sh EXIT trap reports a
// real exit code to /complete within the same narrow window as a stop
// request — in either order — the later write wins and the earlier one is
// silently overwritten. A stop racing a natural completion within
// milliseconds is a genuine ambiguity, not a bug this fix is meant to close.
export const FORCED_STOP_EXIT_CODE = 137

// Filename of the marker written into a session's own dir the moment
// POST /sessions/:id/complete records its exit code (see that handler below).
// Unlike sessionExitCodes and the deferred stopSandbox timer in that handler,
// this file lives on disk and survives a process restart, so reconcileOnBoot
// can recover a session's real exit code and re-issue its stop on the next
// boot if this process is killed before that timer ever fires.
const EXIT_CODE_MARKER_FILENAME = '.exit-code'

// Upper bound on how long a `sessionExitCodes` entry seeded by /stop may
// outlive its write. monitorSession (the only reader/deleter, see its
// `sessionExitCodes?.delete(sessionId)` below) polls sandbox status every
// COMPLETION_POLL_INTERVAL_MS (5s in services/microsandbox.ts), so a session
// it's still actively tracking will consume the entry within seconds of the
// sandbox actually stopping. A /stop call for a session with no live monitor
// on this box (already finished here, or never dispatched here) would
// otherwise leak this entry for the life of the process — this timer bounds
// that instead of relying on an unbounded Map.
export const SESSION_EXIT_CODE_SENTINEL_TTL_MS = 10 * 60 * 1000

/**
 * Background task that runs after a session's microVM is confirmed Running.
 * Streams logs back to the Maskin backend (when MASKIN_BASE_URL is set),
 * waits for the sandbox to exit, pushes the workspace to S3, reports
 * completion to the backend, then cleans up the host-side session dir.
 *
 * Log lines arrive via the /sessions/:id/logs/ingest HTTP endpoint that
 * agent-run.sh pipes into via curl. The `sessionLogRouters` map connects
 * that endpoint to this function's log buffer.
 */
async function monitorSession(
	sessionId: string,
	sessionDir: string,
	storage: StorageProvider | null,
	msb: MicrosandboxDeps,
	maskinBaseUrl?: string,
	agentServerSecret?: string,
	sessionLogRouters?: Map<string, (line: string) => void>,
	sessionExitCodes?: Map<string, number>,
): Promise<void> {
	const run = msb.run ?? defaultRunner()
	const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

	// Log streaming: buffer lines and POST them to the Maskin backend in batches.
	// Best-effort — if the POST fails, sessions still complete.
	let logBuffer: Array<{ stream: 'stdout' | 'stderr'; content: string }> = []
	let flushTimer: NodeJS.Timeout | null = null
	// Last few lines the agent wrote (agent-run.sh merges stderr into this
	// stream), kept so a non-zero exit can leave a tail in the host log.
	const RECENT_LINES_KEPT = 20
	const recentLines: string[] = []

	// 6 attempts with exponential backoff (2s, 4s, 8s, 16s, 16s — capped) give a
	// worst-case retry window of ~46s. This is deliberately longer than the flat
	// 3-attempts/2s (~4s total) it replaces: that budget was too short to survive
	// the ~27-30s zero-healthy-backend gaps seen during Maskin API rolling
	// deploys (Sentry MASKIN-AGENT-SERVER-1; see also the 2026-08-14 session
	// freeze incident), which dropped real log batches on every affected session.
	const LOG_FLUSH_RETRIES = 6
	const LOG_FLUSH_RETRY_BASE_DELAY_MS = 2_000
	const LOG_FLUSH_RETRY_MAX_DELAY_MS = 16_000

	// Set when Maskin tells us this session is permanently un-ingestable (410 —
	// the `sessions` row was hard-deleted while the sandbox was still alive).
	// Retrying, or even buffering, is pointless from that moment on: every
	// subsequent batch fails the same foreign-key check. Without this latch a
	// single orphaned session burns 6 retries per batch for the rest of the
	// sandbox's life — the storm behind Sentry MASKIN-DEV-5 / MASKIN-AGENT-SERVER-1.
	let logDeliveryAbandoned = false

	// Statuses where a retry provably cannot change the outcome: a malformed or
	// oversized batch, or a route/session that is gone. 410 is handled ahead of
	// this as a terminal latch. Auth statuses are deliberately absent — see the
	// comment at the check below.
	const NON_RETRYABLE_LOG_STATUSES = new Set([400, 404, 413, 422])

	const flushLogs = async (): Promise<void> => {
		if (!maskinBaseUrl || logDeliveryAbandoned || logBuffer.length === 0) {
			logBuffer = []
			return
		}
		const batch = logBuffer.splice(0)
		for (let attempt = 1; attempt <= LOG_FLUSH_RETRIES; attempt++) {
			try {
				const res = await fetch(
					`${maskinBaseUrl}/api/internal/agent-servers/sessions/${sessionId}/logs`,
					{
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							Authorization: `Bearer ${agentServerSecret}`,
						},
						body: JSON.stringify({ logs: batch }),
					},
				)
				// 410 Gone: the session no longer exists in Maskin's DB. Terminal —
				// stop streaming for this session entirely rather than retrying.
				if (res.status === 410) {
					logDeliveryAbandoned = true
					logger.warn('Maskin reports session is gone — abandoning log delivery', {
						sessionId,
						droppedLines: batch.length,
					})
					return
				}
				// A closed set of 4xx responses are client-side faults that repeat
				// identically on retry, so they get dropped rather than burning the
				// budget. Everything else — 5xx, 408, 429, and critically 401/403 —
				// stays retryable: an AGENT_SERVER_SECRET rotation or a mid-deploy
				// config gap produces auth failures in exactly the ~30s window this
				// budget was widened to survive (see session-manager.ts's
				// "secret rotation race").
				if (!res.ok && NON_RETRYABLE_LOG_STATUSES.has(res.status)) {
					logger.error('Maskin rejected log batch as non-retryable, batch dropped', {
						sessionId,
						status: res.status,
						droppedLines: batch.length,
					})
					return
				}
				if (!res.ok) {
					throw new Error(`Maskin log ingest responded with ${res.status}`)
				}
				// A 200 can still mean a partial batch: the server rejects any
				// individual oversized line rather than failing the whole batch
				// (see MAX_LOG_LINE_BYTES on the server route). That's not
				// retryable — the line's already truncated client-side to well
				// under the server cap — but it must not pass silently, or the
				// gap is exactly as invisible as the bug this batching logic was
				// written to fix.
				const body = (await res.json().catch(() => null)) as { accepted?: number } | null
				if (body && typeof body.accepted === 'number' && body.accepted < batch.length) {
					logger.warn('Maskin log ingest accepted fewer lines than sent', {
						sessionId,
						sent: batch.length,
						accepted: body.accepted,
					})
				}
				return
			} catch (err) {
				logger.warn('failed to POST logs to Maskin, will retry', {
					sessionId,
					attempt,
					maxAttempts: LOG_FLUSH_RETRIES,
					error: String(err),
				})
				if (attempt < LOG_FLUSH_RETRIES) {
					const delay = Math.min(
						LOG_FLUSH_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
						LOG_FLUSH_RETRY_MAX_DELAY_MS,
					)
					await sleep(delay)
				}
			}
		}
		// All retries exhausted — this batch is genuinely gone. Leave a visible
		// marker for the next successful flush so the gap isn't silent.
		logger.error('failed to POST logs to Maskin after all retries, batch dropped', {
			sessionId,
			droppedLines: batch.length,
		})
		logBuffer.push({
			stream: 'stdout',
			content: `[system] ${batch.length} log lines failed to reach Maskin after ${LOG_FLUSH_RETRIES} attempts and were dropped\n`,
		})
	}

	const scheduleFlush = (): void => {
		if (flushTimer) return
		flushTimer = setTimeout(() => {
			flushTimer = null
			void flushLogs()
		}, LOG_FLUSH_INTERVAL_MS)
	}

	// Register a push function so the /sessions/:id/logs/ingest endpoint can
	// deliver lines into this session's log buffer.
	if (sessionLogRouters && maskinBaseUrl) {
		sessionLogRouters.set(sessionId, (line: string) => {
			const truncated = truncateLogLine(line)
			recentLines.push(truncated)
			if (recentLines.length > RECENT_LINES_KEPT) recentLines.shift()
			logBuffer.push({ stream: 'stdout', content: truncated })
			if (logBuffer.length >= LOG_FLUSH_MAX_LINES) {
				void flushLogs()
			} else {
				scheduleFlush()
			}
		})
	}

	await waitForCompletion(msb.msbBin, sessionId, { run, sleep, now: Date.now })

	// Unregister before flushing so no new lines arrive mid-flush.
	sessionLogRouters?.delete(sessionId)
	if (flushTimer) {
		clearTimeout(flushTimer)
		flushTimer = null
	}
	await flushLogs()

	// Read the exit code recorded by the /complete endpoint, then clean up the entry.
	const exitCode = sessionExitCodes?.get(sessionId) ?? 0
	sessionExitCodes?.delete(sessionId)

	if (exitCode !== 0) {
		logger.warn('session exited non-zero, last output lines follow', {
			sessionId,
			exitCode,
			lastLines: recentLines,
		})
	}

	// Push workspace BEFORE reporting completion so a lost workspace is already on
	// the session's log when it settles. A lost save does NOT change the exit code:
	// the agent's own result stands, so a run that finished cleanly stays completed
	// instead of reading as failed (and being re-run) because storage throttled us.
	// The loss is recorded as its own [system] log line plus the Sentry error below.
	// pushSessionWorkspace already retries transient storage errors (e.g. S3
	// `SlowDown` throttling) internally — only a failure that survives those
	// retries reaches this catch.
	if (storage) {
		try {
			const { archiveBytes } = await pushSessionWorkspace(storage, sessionId, sessionDir, {
				sleep,
			})
			logger.info('session workspace pushed to S3', { sessionId, archiveBytes })
		} catch (err) {
			logger.error('session workspace push failed after retries', {
				sessionId,
				error: String(err),
			})
			logBuffer.push({
				stream: 'stdout',
				content: `[system] workspace lost: saving this session's workspace to storage failed after retries (${String(err)}). The run itself is unaffected; its files, memory and learnings were not stored.\n`,
			})
			await flushLogs()
		}
	}

	if (maskinBaseUrl) {
		// 6 attempts with exponential backoff (5s, 10s, 20s, 40s, 40s — capped)
		// give a worst-case retry window of ~115s. This replaces a flat
		// 3-attempts/5s budget (~10s total) that was too short to survive the
		// ~27-30s zero-healthy-backend gaps seen during Maskin API rolling
		// deploys (Sentry MASKIN-AGENT-SERVER-2; see also the flushLogs retry
		// budget above and the 2026-08-14 session freeze incident) — a session
		// whose report fell in that window silently orphaned as `running` until
		// the 2-hour watchdog reaper caught it. Cleanup (deleteSessionDir +
		// removeSandbox) only runs after a successful report so the sandbox is
		// never silently orphaned: if we clean up before reporting, there is
		// nothing left to retry with.
		const REPORT_RETRIES = 6
		const REPORT_RETRY_BASE_DELAY_MS = 5_000
		const REPORT_RETRY_MAX_DELAY_MS = 40_000
		let reported = false
		for (let attempt = 1; attempt <= REPORT_RETRIES; attempt++) {
			try {
				const res = await fetch(
					`${maskinBaseUrl}/api/internal/agent-servers/sessions/${sessionId}/complete`,
					{
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							Authorization: `Bearer ${agentServerSecret}`,
						},
						body: JSON.stringify({ exitCode }),
					},
				)
				if (!res.ok) {
					// A non-2xx response (e.g. a transient 5xx, or apps/dev rejecting the
					// body) must not be logged as a success — it means Maskin's session
					// row was never updated with this exit code. Throwing here routes
					// into the same catch/retry path as a network-level failure below.
					const text = await res.text().catch(() => '<unreadable body>')
					throw new Error(
						`Maskin completion endpoint responded with ${res.status}: ${text.slice(0, 200)}`,
					)
				}
				logger.info('session completion reported to Maskin', { sessionId, exitCode })
				reported = true
				break
			} catch (err) {
				logger.warn('failed to report session completion to Maskin, will retry', {
					sessionId,
					attempt,
					maxAttempts: REPORT_RETRIES,
					error: String(err),
				})
				if (attempt < REPORT_RETRIES) {
					const delay = Math.min(
						REPORT_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
						REPORT_RETRY_MAX_DELAY_MS,
					)
					await sleep(delay)
				}
			}
		}
		if (!reported) {
			// All retries exhausted. The session row in apps/dev will stay `running`
			// until the watchdog reaper (or a reconcile call on next boot) marks it
			// terminal. Cleanup still runs so the stopped VM and tmp dir don't linger
			// on disk indefinitely — the workspace is already safely in S3.
			logger.error(
				'session completion report failed after all retries — session may appear running until watchdog fires',
				{ sessionId, exitCode },
			)
		}
	}

	try {
		await deleteSessionDir(sessionDir)
		logger.info('session dir cleaned up', { sessionId, sessionDir })
	} catch (err) {
		logger.warn('session dir cleanup failed', { sessionId, error: String(err) })
	}

	// A `create`d sandbox lingers in "stopped" state after it stops (via the
	// /complete signal or the max-duration backstop) until explicitly removed.
	// Remove it so stopped VMs don't accumulate in `msb list` across sessions.
	try {
		await removeSandbox(sessionId, msb)
		logger.info('sandbox removed', { sessionId })
	} catch (err) {
		logger.warn('sandbox removal failed', { sessionId, error: String(err) })
	}
}

export function buildApp(deps: AppDeps): Hono {
	const app = new Hono()
	app.onError((err, c) => {
		// Guarded — this is the last line of defense before a response goes out.
		// A throwing Sentry call must never suppress the actual error response
		// or the diagnostic log line below.
		try {
			Sentry.captureException(err, { tags: { path: c.req.path, method: c.req.method } })
		} catch (sentryErr) {
			process.stderr.write(`[sentry] captureException failed: ${String(sentryErr)}\n`)
		}
		logger.error(
			'unhandled error',
			{ path: c.req.path, method: c.req.method, error: String(err) },
			{ skipSentry: true },
		)
		return c.json({ error: 'internal_error' }, 500)
	})
	// Interactive-turn delivery is the one path where a silent failure looks
	// exactly like a quiet conversation, so every state change is logged. Volume
	// is a handful of lines per turn and nothing at all while idle.
	const stallTracker =
		deps.stallTracker ?? new StallTracker({ thresholdMs: deps.env.AGENT_SERVER_STALL_THRESHOLD_MS })
	const inputQueue = new InputQueue((event, data) => {
		logger.info(`input: ${event}`, data)
		// `stream registered` is the ONLY place the guest's acked high-water mark
		// is observable — it arrives as the `after` query param on every
		// (re)connect and nothing else in this process sees it. A rising value
		// here is the only proof a turn actually reached the CLI, which is
		// exactly the split between the `undelivered` and `no_output` arms.
		// `turn acked` is the same mark, sent by the guest right after it feeds a
		// turn, so a connection that is never re-dialled still proves delivery.
		if (
			(event === 'stream registered' || event === 'turn acked') &&
			typeof data.ackedThrough === 'number'
		) {
			stallTracker.turnAcked(String(data.sessionId), data.ackedThrough)
		}
	})
	// Connects the /sessions/:id/logs/ingest endpoint to monitorSession's buffer.
	// Injectable via deps so main()'s boot-time reconcile pass can reattach
	// monitorSession for sandboxes that survived a restart (see AppDeps.sessionLogRouters).
	const sessionLogRouters = deps.sessionLogRouters ?? new Map<string, (line: string) => void>()
	/**
	 * Highest output-line sequence stored per session, for /logs/batch.
	 *
	 * Deliberately not cleared when a session's router is removed: the guest may
	 * still be retrying its final batches after the agent exited, and resetting
	 * to 0 would ack from the start of a sequence space the guest has long since
	 * moved past — the same stale-mark hazard the input side's epoch guards
	 * against. Cleared with the rest of the session's state on completion.
	 */
	const sessionLogSeqs = new Map<string, number>()
	// Receives exit codes from the /sessions/:id/complete and /sessions/:id/stop
	// endpoints for monitorSession. Injectable via deps (see AppDeps.sessionExitCodes).
	const sessionExitCodes = deps.sessionExitCodes ?? new Map<string, number>()
	// The run of each session this process is monitoring, until monitorSession has
	// finished its cleanup (workspace saved, completion reported, session folder and
	// sandbox removed). A paused session is started again under the same id, and its
	// folder and sandbox name are the old run's: POST /sessions waits on this so the
	// new run never restores into a folder that is being deleted.
	const sessionRuns = new Map<string, Promise<void>>()

	// The microVM can reach us at host.microsandbox.internal (written into the
	// VM's /etc/hosts by microsandbox) on our own PORT — used both to bake
	// AGENT_SERVER_URL into a session's boot-time env.
	const agentServerInternalHost =
		deps.env.AGENT_SERVER_INTERNAL_HOST ?? 'host.microsandbox.internal'

	const logHealthTransition = createHealthTransitionLogger(logger)

	app.get('/health', async (c) => {
		// `ok` must track msb liveness — a box whose `msb` is missing or broken
		// is not healthy, even though the process is up. readMsbVersion returns
		// null on any failure, so a null version is an unhealthy box (503).
		const msbVersion = await readMsbVersion({ msbBin: deps.msb.msbBin, run: deps.msb.run })
		const msbOk = msbVersion !== null
		// A box that answers but cannot write or read is worse than a down one: it keeps
		// being given sessions. Red carries a `reason` so apps/dev can tell this apart
		// from a plain msb failure.
		const host = await checkHostHealth({
			sessionRoot: deps.env.AGENT_SESSION_ROOT,
			storage: deps.storage,
			minFreePercent: deps.env.HEALTH_MIN_FREE_PERCENT,
			minFreeBytes: deps.env.HEALTH_MIN_FREE_GB * 1024 ** 3,
			storageTimeoutMs: deps.env.HEALTH_STORAGE_TIMEOUT_MS,
		})
		const ok = msbOk && host.ok
		logHealthTransition(
			ok
				? { ok: true }
				: {
						ok: false,
						reason: host.ok ? 'msb_unavailable: msb did not report a version' : host.reason,
					},
		)
		return c.json(
			{
				ok,
				backend: 'microsandbox',
				msb_version: msbVersion,
				...(host.ok ? {} : { reason: host.reason }),
			},
			ok ? 200 : 503,
		)
	})

	// VM-facing endpoints — registered BEFORE requireBearer so microsandbox VMs
	// (which hold no AGENT_SERVER_SECRET) can reach them. Security relies on the
	// 122-bit session ID entropy and host-loopback reachability.

	// GET /sessions/:id/input/stream — VM polls here to receive newline-delimited
	// JSON user turns for interactive sessions.
	//
	// `?after=<seq>` is the VM's high-water mark: the seq of the last turn it
	// actually fed to the CLI. It acknowledges everything up to that point and
	// asks for whatever followed. Turns are retained until acked, so a write
	// that silently vanished into a half-open socket is redelivered here rather
	// than lost (see InputQueue's class comment). A VM that has consumed
	// nothing sends 0, or omits it entirely.
	//
	// Each line goes out wrapped as {"maskin_seq":N,"turn":<envelope>} so the
	// VM can track what it consumed. input-stream.js unwraps it and writes only
	// the inner envelope to the CLI's stdin, which must carry NDJSON turns and
	// nothing else.
	app.get('/sessions/:id/input/stream', async (c) => {
		const { id } = c.req.param()
		if (!SESSION_ID_RE.test(id)) return c.json({ error: 'Invalid session id' }, 400)
		const rawAfter = Number(c.req.query('after'))
		const after = Number.isFinite(rawAfter) && rawAfter > 0 ? Math.floor(rawAfter) : 0
		const epoch = c.req.query('epoch')
		return stream(c, async (s) => {
			let resolveStream!: () => void
			const done = new Promise<void>((resolve) => {
				resolveStream = resolve
			})
			const openedAt = Date.now()
			let closeReason = 'handler returned'
			const unregister = await inputQueue.registerStream(
				id,
				async (line, seq) => {
					try {
						await s.write(
							`${JSON.stringify({
								maskin_epoch: inputQueue.epoch,
								maskin_seq: seq,
								turn: line.trimEnd(),
							})}\n`,
						)
						return true
					} catch {
						closeReason = 'turn write failed'
						resolveStream()
						return false
					}
				},
				after,
				epoch,
			)
			// Between turns this stream carries nothing for however long the
			// human takes to reply — minutes-long silences that NAT/proxy
			// idle-timeouts reap. A bare newline every 30s keeps the connection
			// warm and, crucially, gives the VM something to miss: input-stream.js
			// re-dials when no byte arrives for 90s (three missed heartbeats),
			// which is how a silently blackholed connection gets noticed at all.
			//
			// It is NOT a delivery guarantee. A write into a half-open socket
			// succeeds against the kernel buffer while nothing reaches the guest,
			// so neither this heartbeat nor the turn writes above can confirm
			// arrival — only the VM's `after` ack can. That is why turns survive
			// a "successful" write.
			const heartbeat = setInterval(async () => {
				try {
					await s.write('\n')
				} catch {
					resolveStream()
				}
			}, 30_000)
			c.req.raw.signal.addEventListener('abort', () => {
				closeReason = 'client aborted'
				unregister()
				resolveStream()
			})
			await done
			clearInterval(heartbeat)
			unregister()
			// How long the guest held this connection, and why it ended. A guest
			// that is re-dialling on its idle timer produces a steady series of
			// ~90s connections; one that never appears again after its first is
			// not re-dialling at all, which no other signal distinguishes.
			logger.info('input: stream closed', {
				sessionId: id,
				reason: closeReason,
				heldMs: Date.now() - openedAt,
			})
		})
	})

	// POST /sessions/:id/input/ack?after=<seq>&epoch=<epoch> — the VM reports the
	// seq of the last turn it fed to the CLI, right after doing so. Re-dialling
	// the stream also acks, but a healthy connection is heartbeated every 30s and
	// is never re-dialled, so without this the acked mark stays at 0 for the whole
	// session and the stall detector's `undelivered` arm fires on healthy ones.
	app.post('/sessions/:id/input/ack', async (c) => {
		const { id } = c.req.param()
		if (!SESSION_ID_RE.test(id)) return c.json({ error: 'Invalid session id' }, 400)
		const after = Math.floor(Number(c.req.query('after')))
		if (!Number.isFinite(after) || after <= 0) return c.json({ error: 'Invalid after' }, 400)
		const applied = inputQueue.acknowledge(id, after, c.req.query('epoch'))
		return c.json({ ok: true, applied })
	})

	// POST /sessions/:id/logs/batch — output-stream.js ships the agent's output
	// here in bounded, acknowledged batches.
	//
	// This replaced a single long-lived chunked upload that could not survive
	// microsandbox's egress proxy: when the proxy's guest-side leg died the
	// upload never EOFed and never errored, so the guest blocked in a write
	// forever and the agent's reply never left the VM. The user saw silence
	// even though the agent had answered (wedges of 2026-08-21..24).
	//
	// `from` is the sequence of the first line in `lines`. The response carries
	// the highest sequence stored, and the guest only forgets lines that come
	// back acked — so a batch that vanishes into a half-open socket is simply
	// resent. Retries are expected and must be idempotent: anything at or below
	// what we have already stored is skipped rather than appended twice.
	app.post('/sessions/:id/logs/batch', async (c) => {
		const { id } = c.req.param()
		if (!SESSION_ID_RE.test(id)) return c.json({ error: 'Invalid session id' }, 400)

		let body: unknown
		try {
			body = await c.req.json()
		} catch {
			return c.json({ error: 'Invalid JSON' }, 400)
		}
		const from = Number((body as Record<string, unknown>)?.from)
		const lines = (body as Record<string, unknown>)?.lines
		if (!Number.isFinite(from) || from < 1 || !Array.isArray(lines)) {
			return c.json({ error: 'Expected { from: number, lines: string[] }' }, 400)
		}

		const push = sessionLogRouters.get(id)

		// No record of this session's sequence at all. That is the normal state
		// after an agent-server restart, where the reconcile pass reattaches a
		// live session whose guest is already at sequence N — and it is not a
		// gap we can complain about, because we have stored nothing that a wrong
		// answer here could discard. Adopt the guest's position. Refusing
		// instead (the previous behaviour) left both sides stuck forever: the
		// server acking 0, the guest already past it, neither able to move.
		const known = sessionLogSeqs.has(id)
		let stored = known ? (sessionLogSeqs.get(id) ?? 0) : from - 1

		// The guest declares a resync when its buffer overflowed and it dropped
		// the oldest lines. Those lines no longer exist anywhere, so waiting for
		// them is waiting forever. Accept the new floor and record the hole in
		// the transcript rather than leaving a silent discontinuity.
		if (body && (body as Record<string, unknown>).resync === true && from > stored + 1) {
			const droppedRaw = Number((body as Record<string, unknown>).dropped)
			const droppedCount =
				Number.isFinite(droppedRaw) && droppedRaw > 0 ? droppedRaw : from - stored - 1
			logger.warn('output: guest resynced after dropping lines', {
				sessionId: id,
				storedThrough: stored,
				resumingFrom: from,
				dropped: droppedCount,
			})
			push?.(
				`[system] output-stream: ${droppedCount} line(s) of agent output were dropped here — the agent-server was unreachable for long enough to overflow the guest's buffer`,
			)
			stored = from - 1
		}

		let ack = stored
		for (let i = 0; i < lines.length; i++) {
			const seq = from + i
			// Already stored on an earlier attempt whose ack never made it back.
			if (seq <= stored) continue
			// A gap the guest has NOT declared means an earlier batch is still
			// outstanding; acking past it would let the guest discard lines we
			// never received. Stop and let it resend from where we actually are.
			if (seq > ack + 1) break
			const line = lines[i]
			if (typeof line !== 'string') break
			push?.(line)
			// Agent output, and only agent output. /logs/ingest is deliberately not
			// wired here — see StallTracker.outputObserved.
			stallTracker.outputObserved(id, line)
			ack = seq
		}
		sessionLogSeqs.set(id, ack)
		return c.json({ ack })
	})

	// POST /sessions/:id/logs/ingest — legacy unacked path, still used by
	// input-stream.js for its own one-shot diagnostic lines (which are cheap to
	// lose and must never block on an ack). Agent output no longer flows here;
	// see /logs/batch above.
	app.post('/sessions/:id/logs/ingest', async (c) => {
		const { id } = c.req.param()
		if (!SESSION_ID_RE.test(id)) return c.json({ error: 'Invalid session id' }, 400)

		const push = sessionLogRouters.get(id)
		const rawBody = c.req.raw.body
		if (!rawBody) return c.json({ ok: true })

		const handleLine = push ?? ((_line: string) => {}) // drain body even if not monitored
		const decoder = new TextDecoder()
		let buf = ''
		const reader = rawBody.getReader()
		try {
			for (;;) {
				const { done, value } = await reader.read()
				if (done) break
				buf += decoder.decode(value as Uint8Array, { stream: true })
				let nl = buf.indexOf('\n')
				while (nl !== -1) {
					const line = buf.slice(0, nl + 1)
					buf = buf.slice(nl + 1)
					if (line.trimEnd()) handleLine(line)
					nl = buf.indexOf('\n')
				}
			}
			const remaining = buf + decoder.decode()
			if (remaining.trimEnd()) handleLine(remaining)
		} catch {
			// Connection closed early — that's fine, we have what we got
		}
		return c.json({ ok: true })
	})

	// POST /sessions/:id/complete — agent-run.sh's EXIT trap signals that the
	// session workload finished. A `create`d microVM is persistent and does NOT
	// power off when its entrypoint exits (its PID 1 is microsandbox's agentd),
	// so we stop it here. The resulting running → stopped transition is what
	// monitorSession's waitForCompletion polls for; it then flushes logs, reports
	// completion, pushes the workspace to S3, and removes the sandbox. Registered
	// before requireBearer because the VM holds no AGENT_SERVER_SECRET — the 122-bit
	// session id + host-loopback reachability are the guard, same as ingest/input.
	app.post('/sessions/:id/complete', async (c) => {
		const { id } = c.req.param()
		if (!SESSION_ID_RE.test(id)) return c.json({ error: 'Invalid session id' }, 400)

		// Parse optional exit code from agent-run.sh. Missing body or parse failure
		// defaults to 0 so the endpoint stays compatible with older agent images.
		let exitCode = 0
		try {
			const raw = await c.req.json()
			if (raw && typeof raw === 'object' && typeof raw.exitCode === 'number') {
				exitCode = raw.exitCode
			}
		} catch {
			// no body or non-JSON — keep default 0
		}
		sessionExitCodes.set(id, exitCode)

		// Persist the exit code to the session's own dir — see
		// EXIT_CODE_MARKER_FILENAME's comment for why this needs to survive a
		// restart independently of sessionExitCodes and the deferred stop below.
		await writeFile(
			join(deps.env.AGENT_SESSION_ROOT, id, EXIT_CODE_MARKER_FILENAME),
			String(exitCode),
			'utf8',
		).catch((err) => {
			logger.warn('failed to persist exit code marker', { sessionId: id, error: String(err) })
		})

		logger.info('completion signal received', { sessionId: id, exitCode })
		// Graceful stop (not force-remove) so the bind-mounted /agent workspace
		// flushes before the S3 push. Deferred (not immediate): `msb stop` tears
		// down this VM's network, and if we stop before this response flushes back
		// to the VM, agent-run.sh's report_complete curl blocks indefinitely (curl
		// --max-time isn't honored once the smoltcp socket is destroyed), wedging
		// the EXIT trap so the session never actually completes. Responding first
		// and stopping after COMPLETE_STOP_DELAY_MS lets the curl return cleanly.
		// Best-effort and idempotent.
		setTimeout(() => {
			void stopSandbox(id, deps.msb).catch((err) => {
				logger.warn('failed to stop sandbox on completion signal', {
					sessionId: id,
					error: String(err),
				})
			})
		}, COMPLETE_STOP_DELAY_MS)
		return c.json({ ok: true })
	})

	// All other /sessions routes require the shared bearer token.
	const requireBearer = bearerAuth({ expectedSecret: deps.env.AGENT_SERVER_SECRET })
	app.use('/sessions', requireBearer)
	app.use('/sessions/*', requireBearer)

	// Agent desktops — one long-lived noVNC desktop VM per agent (identified by
	// workspace + agent), independent of any session. The WebSocket stream itself
	// is served from the raw http.Server (see handleDesktopUpgrade); these are the
	// control routes. apps/dev decides WHO may reach WHICH agent's desktop; this
	// server only trusts the shared bearer.
	const desktops = deps.desktops
	if (desktops) {
		app.use('/desktops/*', requireBearer)

		const invalidIds = (workspaceId: string, agentId: string): string | null =>
			!isValidWorkspaceId(workspaceId)
				? 'Invalid workspace id'
				: !isValidAgentId(agentId)
					? 'Invalid agent id'
					: null

		// Which agents in a workspace have a computer, and whether it is asleep.
		// Never includes the VNC passwords.
		app.get('/desktops/:workspaceId', (c) => {
			const { workspaceId } = c.req.param()
			if (!isValidWorkspaceId(workspaceId)) return c.json({ error: 'Invalid workspace id' }, 400)
			return c.json({
				desktops: desktops.listForWorkspace(workspaceId).map((d) => ({
					agent_id: d.agentId,
					status: d.status,
				})),
			})
		})

		const limitResponse = (c: Context, err: DesktopLimitError) =>
			c.json(
				{ error: 'desktop_limit_reached', message: err.message, max_running: err.maxRunning },
				503,
			)

		// Starting or waking a computer writes its layers to this host's disk. Below
		// the floor GET /health reports, that cannot finish: the guest never becomes
		// ready, the start waits out DESKTOP_READY_TIMEOUT_MS and the failed attempt
		// leaves layers behind. Refuse before touching the sandbox, and say why, so
		// the caller waits instead of retrying a start that cannot work.
		const desktopDiskLow = async (): Promise<string | null> => {
			const host = await checkHostHealth({
				sessionRoot: deps.env.AGENT_SESSION_ROOT,
				// A desktop start never reads file storage, so only the disk can refuse it.
				storage: null,
				minFreePercent: deps.env.HEALTH_MIN_FREE_PERCENT,
				minFreeBytes: deps.env.HEALTH_MIN_FREE_GB * 1024 ** 3,
				storageTimeoutMs: 0,
			})
			return !host.ok && host.reason.startsWith('disk_low') ? host.reason : null
		}

		// PUT is idempotent: returns the running desktop, provisioning (or waking) it if needed.
		app.put('/desktops/:workspaceId/:agentId', async (c) => {
			const { workspaceId, agentId } = c.req.param()
			const invalid = invalidIds(workspaceId, agentId)
			if (invalid) return c.json({ error: invalid }, 400)
			if (deps.drainState?.draining) return c.json({ error: 'draining' }, 503)
			const diskLow = await desktopDiskLow()
			if (diskLow) {
				logger.warn('workspace desktop start refused, host disk is low', {
					workspaceId,
					agentId,
					reason: diskLow,
				})
				return c.json(
					{
						error: 'host_disk_low',
						message:
							'The server hosting this computer is low on disk, so the computer cannot start. Nothing was started; try again once space has been freed.',
						reason: diskLow,
					},
					503,
				)
			}
			try {
				const desktop = await desktops.ensure(workspaceId, agentId)
				if (!desktop) return c.json({ error: 'desktop_provision_failed' }, 502)
				return c.json({ status: 'running', password: desktop.password })
			} catch (err) {
				if (err instanceof DesktopLimitError) return limitResponse(c, err)
				throw err
			}
		})

		app.get('/desktops/:workspaceId/:agentId', (c) => {
			const { workspaceId, agentId } = c.req.param()
			const invalid = invalidIds(workspaceId, agentId)
			if (invalid) return c.json({ error: invalid }, 400)
			const desktop = desktops.get(workspaceId, agentId)
			if (!desktop) return c.json({ error: 'not_found' }, 404)
			// Reports `suspended` rather than waking it: a status poll must not undo
			// the idle suspend. Opening the stream or PUT-ing the desktop wakes it.
			return c.json({
				status: desktop.status,
				password: desktop.password,
				host: desktops.hostInfo(),
			})
		})

		app.delete('/desktops/:workspaceId/:agentId', async (c) => {
			const { workspaceId, agentId } = c.req.param()
			const invalid = invalidIds(workspaceId, agentId)
			if (invalid) return c.json({ error: invalid }, 400)
			const existed = await desktops.remove(workspaceId, agentId)
			return c.json({ removed: existed })
		})

		// Dev servers in an agent's session sandbox, reachable from its computer.
		// apps/dev has already checked the session is this agent's and runs on this
		// server. The URL is what the computer's browser opens.
		const portUrl = (relayPort: number): string => `http://${agentServerInternalHost}:${relayPort}`

		app.post('/desktops/:workspaceId/:agentId/ports', async (c) => {
			const { workspaceId, agentId } = c.req.param()
			const invalid = invalidIds(workspaceId, agentId)
			if (invalid) return c.json({ error: invalid }, 400)
			const parsed = EXPOSE_PORT_REQUEST_SCHEMA.safeParse(await c.req.json().catch(() => null))
			if (!parsed.success) {
				return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400)
			}
			const { session_id: sessionId, guest_port: guestPort } = parsed.data
			const result = await desktops.exposePort(workspaceId, agentId, sessionId, guestPort)
			if (!result.ok) {
				const status =
					result.reason === 'no_desktop' ? 404 : result.reason === 'relay_failed' ? 502 : 409
				return c.json({ error: result.reason, message: result.message }, status)
			}
			return c.json({
				guest_port: result.port.guestPort,
				relay_port: result.port.relayPort,
				url: portUrl(result.port.relayPort),
			})
		})

		app.get('/desktops/:workspaceId/:agentId/ports', (c) => {
			const { workspaceId, agentId } = c.req.param()
			const invalid = invalidIds(workspaceId, agentId)
			if (invalid) return c.json({ error: invalid }, 400)
			return c.json({
				ports: desktops.listPorts(workspaceId, agentId).map((p) => ({
					guest_port: p.guestPort,
					relay_port: p.relayPort,
					session_id: p.sessionId,
					url: portUrl(p.relayPort),
				})),
			})
		})

		app.delete('/desktops/:workspaceId/:agentId/ports/:relayPort', (c) => {
			const { workspaceId, agentId, relayPort } = c.req.param()
			const invalid = invalidIds(workspaceId, agentId)
			if (invalid) return c.json({ error: invalid }, 400)
			const port = Number(relayPort)
			if (!Number.isInteger(port) || port < 1 || port > 65535) {
				return c.json({ error: 'Invalid relay port' }, 400)
			}
			return c.json({ closed: desktops.closePort(workspaceId, agentId, port) })
		})

		// Agent control (screenshot / input / exec). The body is forwarded to the
		// desktop's own desktopd, which re-validates it; apps/dev validates first.
		for (const action of ['screenshot', 'input', 'exec'] as const) {
			app.post(`/desktops/:workspaceId/:agentId/${action}`, async (c) => {
				const { workspaceId, agentId } = c.req.param()
				const invalid = invalidIds(workspaceId, agentId)
				if (invalid) return c.json({ error: invalid }, 400)
				const body = await c.req.json().catch(() => ({}))
				try {
					const result = await desktops.control(workspaceId, agentId, `/${action}`, body)
					if (!result) return c.json({ error: 'not_found' }, 404)
					return c.json(result.body as Record<string, unknown>, result.status as 200)
				} catch (err) {
					if (err instanceof DesktopLimitError) return limitResponse(c, err)
					logger.warn('workspace desktop control failed', {
						workspaceId,
						agentId,
						action,
						error: String(err),
					})
					return c.json({ error: 'desktop_unreachable' }, 502)
				}
			})
		}
	}

	app.post('/sessions', async (c) => {
		// Reject new work once shutdown has begun — otherwise a session created
		// in the ~10s shutdown window could be only half-spawned (sandbox
		// created but never registered with monitorSession) when the process
		// exits, leaving one more stray orphan for the next boot's reconcile
		// pass to clean up. Already-running sessions are unaffected by this.
		if (deps.drainState?.draining) {
			return c.json({ error: 'draining' }, 503)
		}
		// Reject new work until the boot-time reconcile pass has finished —
		// otherwise this session's sandbox could be snapshotted by reconcileOnBoot
		// mid-creation and either get a duplicate monitorSession attached or be
		// force-removed as a false-positive orphan (see AppDeps.readyState).
		if (deps.readyState && !deps.readyState.ready) {
			return c.json({ error: 'starting_up' }, 503)
		}
		let raw: unknown
		try {
			raw = await c.req.json()
		} catch {
			return c.json({ error: 'invalid_json' }, 400)
		}

		const parsed = SESSION_REQUEST_SCHEMA.safeParse(raw)
		if (!parsed.success) {
			return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400)
		}
		const body = parsed.data

		const sessionDir = join(deps.env.AGENT_SESSION_ROOT, body.sessionId)

		// A resume starts the session again under its own id while the run before it
		// may still be removing its folder and sandbox. 409 is retried by the caller.
		const previousRun = sessionRuns.get(body.sessionId)
		if (previousRun) {
			const ended = await Promise.race([
				previousRun.then(() => true),
				new Promise<boolean>((resolve) =>
					setTimeout(() => resolve(false), deps.previousRunWaitMs ?? PREVIOUS_RUN_WAIT_MS),
				),
			])
			if (!ended) {
				logger.warn('session start refused: the previous run is still ending', {
					sessionId: body.sessionId,
				})
				return c.json({ error: 'previous_run_still_ending' }, 409)
			}
		}

		if (deps.storage) {
			try {
				const { restored, archiveBytes } = await pullSessionWorkspace(
					deps.storage,
					body.sessionId,
					sessionDir,
					body.sourceSessionId,
				)
				logger.info('session workspace pulled', {
					sessionId: body.sessionId,
					restored,
					archiveBytes,
				})
			} catch (err) {
				logger.error('session workspace pull failed', {
					sessionId: body.sessionId,
					error: String(err),
				})
				return c.json({ error: 'workspace_pull_failed' }, 502)
			}

			// Stage workspace skills into <sessionDir>/skills/<name>/ AFTER the
			// snapshot restore + ensureSkeleton() and BEFORE spawnSession — the
			// mount `<sessionDir>:/agent` only reaches the guest on entry, so a
			// write after spawnSession would land host-side and never enter the
			// VM. This is the fix for the Layer 1 provisioning gap: prior to
			// this call, `/agent/skills/` was always empty for a fresh queue-
			// dispatched session (see tech spec §2). Report the outcome back to
			// apps/dev so `session_skill_load_failed` fires on a real failure
			// (per tech spec §7) rather than the defect reproducing invisibly.
			//
			// Degraded-start: `stageSessionSkills` never throws; a per-skill
			// failure is recorded and the session still boots, so an S3 blip
			// on one skill does not take down the whole agent (see spec §6).
			const stagingResult = await stageSessionSkills(deps.storage, sessionDir, body.skills ?? [])
			logger.info('session skills staged', {
				sessionId: body.sessionId,
				manifestSkills: body.skills?.length ?? 0,
				staged: stagingResult.staged,
				failed: stagingResult.failures.length,
			})
			// Best-effort back-report to apps/dev. Fire-and-forget so a slow or
			// unreachable Maskin backend never delays session spawn — an outage
			// on the reporting side degrades to the same observable state as
			// today (session boots, no G1 signal), rather than blocking dispatch.
			if (
				(body.skills?.length ?? 0) > 0 &&
				deps.env.MASKIN_BASE_URL &&
				deps.env.AGENT_SERVER_SECRET
			) {
				void reportSkillStagingToBackend(
					body.sessionId,
					deps.env.MASKIN_BASE_URL,
					deps.env.AGENT_SERVER_SECRET,
					body.skills?.length ?? 0,
					stagingResult,
				).catch((err) => {
					logger.warn('Failed to report skill staging outcome to backend', {
						sessionId: body.sessionId,
						error: String(err),
					})
				})
			}
		}

		// If the warmer has this image in libkrun's local cache we can skip the
		// network pull (`--pull missing`). Otherwise fall back to the cold
		// `--pull always` path, which self-corrects by pulling if absent.
		const warmHit = deps.warmer?.isWarm(body.image) ?? false
		const pullPolicy: PullPolicy = warmHit ? 'if-missing' : 'always'

		// Inject AGENT_SERVER_URL so agent-run.sh can stream interactive input
		// from this server (agentServerInternalHost is computed once above).
		// TZ pins agent sessions to Copenhagen local time so injected currentDate
		// and in-guest `date` calls agree; per-workspace TZ is a follow-on insight.
		const sessionEnv: Record<string, string> = {
			...body.env,
			AGENT_SERVER_URL: `http://${agentServerInternalHost}:${deps.env.PORT}`,
			TZ: 'Europe/Copenhagen',
		}

		try {
			const result = await spawnSession(
				{
					sessionId: body.sessionId,
					image: body.image,
					env: sessionEnv,
					...(body.secrets.length > 0 && { secrets: body.secrets }),
					...(body.memoryMib !== undefined && { memoryMib: body.memoryMib }),
					...(body.cpus !== undefined && { cpus: body.cpus }),
					hostPort: deps.env.PORT,
					...(deps.env.MASKIN_AGENT_SERVER_PUBLIC_HOST !== undefined && {
						publicHost: deps.env.MASKIN_AGENT_SERVER_PUBLIC_HOST,
					}),
					sessionDir,
					pullPolicy,
					...(deps.env.SESSION_MAX_DURATION !== '' &&
						deps.env.SESSION_MAX_DURATION !== '0' && {
							maxDuration: deps.env.SESSION_MAX_DURATION,
						}),
				},
				deps.msb,
			)
			logger.info('session spawned', {
				sessionId: body.sessionId,
				image: body.image,
				warmHit,
				pullPolicy,
				envOverflowSpilled: result.envOverflowSpilled,
				envSanitized: result.envSanitized,
				secretsHidden: result.secretsHidden,
			})

			// Write exec trigger to the bind-mounted session dir. entrypoint.sh sleeps
			// during create-time (no trigger); finding this file tells it to run the
			// real workload. Must happen before msb exec is launched.
			await writeFile(join(sessionDir, '.exec-trigger'), '1', { mode: 0o644 })

			// Background: wait for VM exit → flush logs → report completion →
			// push workspace to S3 → delete local dir → drain input queue.
			// Register session in sessionLogRouters synchronously (before first await)
			// so ingest calls from the forthcoming exec don't miss.
			// Only interactive sessions take user turns, so only they can show the
			// input-pending/output-absent asymmetry. INTERACTIVE=1 is set by
			// apps/dev's session-manager and arrives in body.env.
			stallTracker.trackSession(body.sessionId, { interactive: sessionEnv.INTERACTIVE === '1' })

			const run: Promise<void> = monitorSession(
				body.sessionId,
				sessionDir,
				deps.storage,
				deps.msb,
				deps.env.MASKIN_BASE_URL,
				deps.env.AGENT_SERVER_SECRET,
				sessionLogRouters,
				sessionExitCodes,
			)
				.catch((err) => {
					logger.error('monitorSession crashed unexpectedly', {
						sessionId: body.sessionId,
						error: String(err),
					})
				})
				.finally(() => {
					inputQueue.drainSession(body.sessionId)
					stallTracker.endSession(body.sessionId)
					sessionLogSeqs.delete(body.sessionId)
					// The sandbox is gone; so is anything an agent's computer tunnelled into.
					desktops?.closeSessionRelays(body.sessionId)
					// Only this run's entry: a newer run may already have replaced it.
					if (sessionRuns.get(body.sessionId) === run) sessionRuns.delete(body.sessionId)
				})
			sessionRuns.set(body.sessionId, run)

			// Launch msb exec in the background. entrypoint.sh finds the trigger and
			// runs agent-run.sh under the exec TCP proxy (the proxy is only active
			// during exec sessions, not during the VM's create-time boot).
			launchSessionExec(body.sessionId, deps.msb)

			return c.json(
				{
					sessionId: body.sessionId,
					sandboxName: result.sandboxName,
					connection: result.connection,
					warm_hit: warmHit,
					env_overflow_spilled: result.envOverflowSpilled,
					env_sanitized: result.envSanitized,
				},
				201,
			)
		} catch (err) {
			logger.error('session spawn failed', { sessionId: body.sessionId, error: String(err) })
			return c.json({ error: 'spawn_failed', message: String(err) }, 500)
		}
	})

	// POST /sessions/:id/input — apps/dev calls this to deliver a user turn to an
	// interactive session. Bearer auth is inherited from the /sessions/* middleware.
	app.post('/sessions/:id/input', async (c) => {
		const { id } = c.req.param()
		if (!SESSION_ID_RE.test(id)) return c.json({ error: 'Invalid session id' }, 400)
		let body: unknown
		try {
			body = await c.req.json()
		} catch {
			return c.json({ error: 'Invalid JSON' }, 400)
		}
		// A model switch rides the same queue as user turns so it is delivered in
		// order with them, but it is not a turn: nothing is pending on the CLI
		// afterwards, so the stall tracker must not be told to expect output.
		const requestedModel =
			body && typeof body === 'object' ? (body as Record<string, unknown>).model : undefined
		if (requestedModel !== undefined) {
			if (typeof requestedModel !== 'string' || !MODEL_NAME_RE.test(requestedModel)) {
				return c.json({ error: 'Invalid model field' }, 400)
			}
			const control = buildSetModelRequest(requestedModel, crypto.randomUUID())
			await inputQueue.enqueue(id, `${JSON.stringify(control)}\n`)
			return c.json({ ok: true })
		}
		if (
			!body ||
			typeof body !== 'object' ||
			typeof (body as Record<string, unknown>).content !== 'string'
		) {
			return c.json({ error: 'Missing content field' }, 400)
		}
		const images = parseTurnImages((body as Record<string, unknown>).images)
		if (images === 'invalid') return c.json({ error: 'Invalid images field' }, 400)
		const text = (body as Record<string, unknown>).content as string
		const payload = {
			type: 'user',
			message: {
				role: 'user',
				// Images ride after the text as content blocks, the form the CLI reads.
				content:
					images.length > 0
						? [
								{ type: 'text', text },
								...images.map((image) => ({
									type: 'image',
									source: { type: 'base64', media_type: image.media_type, data: image.data },
								})),
							]
						: text,
			},
		}
		const seq = await inputQueue.enqueue(id, `${JSON.stringify(payload)}\n`)
		stallTracker.turnEnqueued(id, seq)
		return c.json({ ok: true })
	})

	// POST /sessions/:id/stop — apps/dev's settleSession routes here for the
	// remote sandbox teardown. Bearer auth is inherited from the /sessions/*
	// middleware. Idempotent, like the /complete handler's deferred
	// stopSandbox call above: stopping an already-stopped or absent sandbox is
	// not an error — the response's `stopped` outcome names which of the three
	// non-error states applied (sandbox-stopped / sandbox-already-gone /
	// sandbox-not-found).
	app.post('/sessions/:id/stop', async (c) => {
		const { id } = c.req.param()
		if (!SESSION_ID_RE.test(id)) return c.json({ error: 'Invalid session id' }, 400)
		// Seed BEFORE stopping the sandbox, and regardless of whether the stop
		// below succeeds — see FORCED_STOP_EXIT_CODE's comment. Load-bearing for
		// /complete's exit-code recovery, so this line stays put and remains
		// unconditional on body parsing.
		sessionExitCodes.set(id, FORCED_STOP_EXIT_CODE)
		// Self-cleaning: only deletes if nothing has consumed or overwritten the
		// entry by then — see SESSION_EXIT_CODE_SENTINEL_TTL_MS's comment.
		setTimeout(() => {
			if (sessionExitCodes.get(id) === FORCED_STOP_EXIT_CODE) {
				sessionExitCodes.delete(id)
			}
		}, SESSION_EXIT_CODE_SENTINEL_TTL_MS).unref()

		let raw: unknown
		try {
			raw = await c.req.json()
		} catch {
			return c.json({ error: 'invalid_json' }, 400)
		}
		const parsed = STOP_SESSION_REQUEST_SCHEMA.safeParse(raw)
		if (!parsed.success) {
			return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400)
		}
		const req = parsed.data

		// Distinguish "the sandbox is present and we just stopped it" from
		// "the sandbox was never there / already reaped" so settleSession can
		// treat the absent case as a non-error for sources that expect it
		// (sandbox-exit, agent-completed).
		let sandboxNames: Set<string>
		try {
			sandboxNames = new Set(await listSandboxNames(deps.msb))
		} catch (err) {
			logger.warn('failed to list sandboxes on external stop request', {
				sessionId: id,
				error: String(err),
			})
			// If we can't observe the sandbox list at all, treat the request as a
			// best-effort stop attempt with the outcome unknown — fall through and
			// let the stopSandbox call itself decide between stopped/already-gone.
			sandboxNames = new Set([id])
		}

		let outcome: StopSessionOutcome
		if (!sandboxNames.has(id)) {
			outcome = 'sandbox-not-found'
		} else {
			try {
				await stopSandbox(id, deps.msb)
				outcome = 'sandbox-stopped'
			} catch (err) {
				logger.warn('failed to stop sandbox on external stop request', {
					sessionId: id,
					error: String(err),
				})
				outcome = 'sandbox-already-gone'
			}
		}

		logger.info('sandbox stop handled', {
			sessionId: id,
			reason: req.reason,
			source: req.source,
			outcome,
		})
		return c.json({ stopped: outcome })
	})

	// POST /sessions/:id/push-agent-files — apps/dev's settleSession dispatches
	// here to flush the guest-side `learnings/` and `memory/` directories back
	// to S3 for a remote session. The dirs live under `<sessionDir>/{name}/` on
	// the agent-server host (bind-mounted as `/agent/` inside the guest), so
	// this handler reads directly from the host without ever touching msb.
	// Missing dirs are tolerated — the response reports zero-file entries with
	// no error, matching the settle-side contract that a startup-stalled
	// session (which never wrote learnings) is not itself a push failure.
	app.post('/sessions/:id/push-agent-files', async (c) => {
		const { id } = c.req.param()
		if (!SESSION_ID_RE.test(id)) return c.json({ error: 'Invalid session id' }, 400)
		if (!deps.storage) {
			return c.json({ error: 'storage_unavailable' }, 503)
		}

		let raw: unknown
		try {
			raw = await c.req.json()
		} catch {
			return c.json({ error: 'invalid_json' }, 400)
		}
		const parsed = PUSH_AGENT_FILES_REQUEST_SCHEMA.safeParse(raw)
		if (!parsed.success) {
			return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400)
		}

		const sessionDir = join(deps.env.AGENT_SESSION_ROOT, id)
		const pushed: PushAgentFilesResponse['pushed'] = {}
		const errors: PushAgentFilesResponse['errors'] = []
		const keyPrefix = parsed.data.keyPrefix.replace(/\/$/, '')

		for (const dir of parsed.data.directories as AgentPushDirectory[]) {
			const localDir = join(sessionDir, dir)
			try {
				const dirStat = await stat(localDir).catch(() => null)
				if (!dirStat?.isDirectory()) {
					// A missing directory is a non-error — nothing was ever written.
					pushed[dir] = { files: 0, bytes: 0 }
					continue
				}

				let files = 0
				let bytes = 0
				for (const entry of await readdir(localDir)) {
					const filePath = join(localDir, entry)
					const fileStat = await stat(filePath).catch(() => null)
					if (!fileStat?.isFile()) continue
					const data = await readFile(filePath)
					pushed[dir] = pushed[dir] ?? { files: 0, bytes: 0 }
					// biome-ignore lint/style/noNonNullAssertion: initialised on the preceding line
					pushed[dir]!.files += 1
					// biome-ignore lint/style/noNonNullAssertion: initialised above
					pushed[dir]!.bytes += data.length
					files += 1
					bytes += data.length
					// Land under the workspace-scoped read prefix the concurrent
					// bet's memory staging pulls from. `keyPrefix` came in as
					// `agents/<ws>/<actor>` (validated by the request schema);
					// tack on `/<dir>/<entry>` so the resulting object matches
					// exactly what `agentStorage.pushAgentFiles`'s local path
					// writes for a same-shape local session.
					await deps.storage.put(`${keyPrefix}/${dir}/${entry}`, data)
				}
				logger.info('session agent files pushed', {
					sessionId: id,
					dir,
					files,
					bytes,
				})
			} catch (err) {
				errors.push({ dir, message: err instanceof Error ? err.message : String(err) })
				logger.warn('session agent files push failed for directory', {
					sessionId: id,
					dir,
					error: String(err),
				})
			}
		}

		return c.json<PushAgentFilesResponse>({ pushed, errors })
	})

	return app
}

/**
 * Reads the exit-code marker written by POST /sessions/:id/complete (see
 * EXIT_CODE_MARKER_FILENAME). Returns null if the session hasn't completed
 * yet (still genuinely running) or the marker is missing/unreadable for any
 * other reason — the caller treats that as "no recovery needed".
 */
async function readExitCodeMarker(sessionDir: string): Promise<number | null> {
	try {
		const raw = await readFile(join(sessionDir, EXIT_CODE_MARKER_FILENAME), 'utf8')
		const parsed = Number.parseInt(raw, 10)
		return Number.isFinite(parsed) ? parsed : null
	} catch {
		return null
	}
}

export type ReconcileOnBootDeps = {
	env: AgentServerEnv
	storage: StorageProvider | null
	msb: MicrosandboxDeps
	sessionLogRouters: Map<string, (line: string) => void>
	sessionExitCodes: Map<string, number>
	fetchImpl?: typeof fetch
	/**
	 * Same tracker buildApp feeds — see AppDeps.stallTracker. Sessions
	 * reattached here are registered as `reattached`, which counts them as
	 * unobserved rather than healthy.
	 */
	stallTracker?: StallTracker
}

/**
 * Runs once on boot (see main()). Tells apps/dev which sandboxes this box
 * still has running — so sessions that are genuinely gone (a hard crash, or
 * simply the first restart after deploying the KillMode fix below) get marked
 * failed within seconds instead of sitting `running` until the 2-hour
 * watchdog fires — removes any sandbox apps/dev doesn't recognize as claimed
 * by a live session, and reattaches monitorSession for everything else so a
 * session that survived the restart still gets its workspace pushed to S3
 * and its completion reported once it finishes. Without this, that session's
 * /complete signal would land on this fresh process, which has no monitor
 * waiting for it, and the DB row would stall until the watchdog times it out
 * even though the work already finished.
 *
 * Also recovers a session's real exit code plus re-issues its stop from the
 * on-disk marker POST /sessions/:id/complete writes, in case this process was killed/restarted
 * before that handler's own deferred stopSandbox call ever fired.
 *
 * No-ops (with a log line) if AGENT_SERVER_ID or MASKIN_BASE_URL aren't
 * configured — a box that hasn't set AGENT_SERVER_ID yet still boots
 * normally, just without this pass.
 */
export async function reconcileOnBoot(deps: ReconcileOnBootDeps): Promise<void> {
	const { env } = deps
	if (!env.AGENT_SERVER_ID || !env.MASKIN_BASE_URL) {
		logger.info('reconcile-on-boot skipped', {
			reason: !env.AGENT_SERVER_ID ? 'AGENT_SERVER_ID not set' : 'MASKIN_BASE_URL not set',
		})
		return
	}
	const fetchFn = deps.fetchImpl ?? fetch

	let names: string[]
	try {
		names = await listSandboxNames(deps.msb)
	} catch (err) {
		logger.error('reconcile-on-boot: msb list failed, skipping this pass', { error: String(err) })
		return
	}
	// Workspace desktops have no session row either, and must NOT reach
	// /reconcile — apps/dev would call them orphans and remove them. They are
	// adopted separately in main(), before the listener starts.
	const claimableSandboxes = names.filter((name) => !name.startsWith(DESKTOP_PREFIX))

	let result: { marked_failed: string[]; orphan_sandboxes: string[] }
	try {
		const res = await fetchFn(`${env.MASKIN_BASE_URL}/api/internal/agent-servers/reconcile`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${env.AGENT_SERVER_SECRET}`,
			},
			body: JSON.stringify({
				agent_server_id: env.AGENT_SERVER_ID,
				sandboxes: claimableSandboxes,
			}),
			signal: AbortSignal.timeout(10_000),
		})
		if (!res.ok) {
			logger.error('reconcile-on-boot: reconcile call failed', { status: res.status })
			return
		}
		result = (await res.json()) as { marked_failed: string[]; orphan_sandboxes: string[] }
	} catch (err) {
		logger.error('reconcile-on-boot: reconcile call threw, skipping this pass', {
			error: String(err),
		})
		return
	}

	logger.info('reconcile-on-boot complete', {
		reportedSandboxes: claimableSandboxes.length,
		markedFailed: result.marked_failed.length,
		orphanCount: result.orphan_sandboxes.length,
	})

	const orphanSet = new Set(result.orphan_sandboxes)
	// Independent per-sandbox removals — run concurrently rather than one at a
	// time so a box with many orphans (e.g. after a hard crash) doesn't stretch
	// this pass out linearly. POST /sessions stays gated on this whole function
	// finishing (see AppDeps.readyState), so a slow sequential loop here would
	// directly extend how long new sessions get rejected after every restart.
	await Promise.all(
		result.orphan_sandboxes.map((name) =>
			removeSandbox(name, deps.msb).catch((err) => {
				logger.warn('reconcile-on-boot: failed to remove orphan sandbox', {
					name,
					error: String(err),
				})
			}),
		),
	)

	// Everything reported that ISN'T an orphan is, by the reconciler's own
	// logic, still claimed by a live (non-terminal) DB session row — reattach
	// its monitor so it gets a normal S3 push + completion report when it
	// eventually finishes. Sandbox name === sessionId for main sessions (see
	// buildMsbCreateArgs), so sessionDir is derivable without any extra state.
	for (const name of claimableSandboxes) {
		if (orphanSet.has(name)) continue
		const sessionDir = join(deps.env.AGENT_SESSION_ROOT, name)

		// If /complete already ran for this session before the restart, its
		// exit code marker survived on disk even though the in-memory
		// sessionExitCodes entry and the deferred stopSandbox timer (see POST
		// /sessions/:id/complete) did not. Recover both here so the session
		// doesn't wedge in "running" until SESSION_MAX_DURATION and doesn't
		// silently report exit code 0 for a run that actually failed.
		const recoveredExitCode = await readExitCodeMarker(sessionDir)
		if (recoveredExitCode !== null) {
			deps.sessionExitCodes.set(name, recoveredExitCode)
			await stopSandbox(name, deps.msb).catch((err) => {
				logger.warn('reconcile-on-boot: failed to re-issue stop for completed session', {
					sessionId: name,
					error: String(err),
				})
			})
		}

		// Reattached, NOT healthy. This process has no turn history for it, so it
		// is excluded from every stall arm and counted by
		// maskin_sessions_unobserved instead — a stall that was firing before a
		// restart must not read as resolved just because we forgot about it.
		deps.stallTracker?.trackSession(name, { interactive: false, reattached: true })

		void monitorSession(
			name,
			sessionDir,
			deps.storage,
			deps.msb,
			env.MASKIN_BASE_URL,
			env.AGENT_SERVER_SECRET,
			deps.sessionLogRouters,
			deps.sessionExitCodes,
		)
			.catch((err) => {
				logger.error('reconcile-on-boot: reattached monitorSession crashed', {
					sessionId: name,
					error: String(err),
				})
			})
			.finally(() => {
				deps.stallTracker?.endSession(name)
			})
	}
}

async function buildStorage(env: AgentServerEnv): Promise<StorageProvider | null> {
	if (!env.S3_ENDPOINT || !env.S3_BUCKET || !env.S3_ACCESS_KEY || !env.S3_SECRET_KEY) {
		logger.warn('S3 credentials not fully configured — session workspace persistence disabled')
		return null
	}
	const { S3StorageProvider } = await import('@maskin/storage')
	return new S3StorageProvider({
		endpoint: env.S3_ENDPOINT,
		bucket: env.S3_BUCKET,
		accessKeyId: env.S3_ACCESS_KEY,
		secretAccessKey: env.S3_SECRET_KEY,
		region: env.S3_REGION,
	})
}

async function main(): Promise<void> {
	const env = parseEnv()
	const storage = await buildStorage(env)
	const msb: MicrosandboxDeps = { msbBin: env.MSB_BIN }

	// Best-effort: a box that can't mint/authorize its relay keypair still boots;
	// exposing a port from a computer then fails (relay_failed) instead of the
	// whole server refusing to start over an optional capability.
	try {
		await ensureAgentServerSshKey(env.AGENT_SERVER_SSH_KEY_PATH, msb)
	} catch (err) {
		logger.error('failed to ensure agent-server ssh relay keypair', { error: String(err) })
	}

	let warmer: ImageWarmer | null = null
	if (env.WARM_POOL_IMAGE) {
		warmer = new ImageWarmer({
			image: env.WARM_POOL_IMAGE,
			hostPort: env.PORT,
			msb,
			refreshMs: env.WARM_POOL_REFRESH_MINUTES * 60_000,
		})
		try {
			await warmer.start()
		} catch (err) {
			// A warmer that can't start is degraded but not fatal — sessions still
			// fall back to the cold path. Surface and continue.
			logger.error('image warmer failed to start', { error: String(err) })
		}
	} else {
		logger.info('image warmer disabled', { reason: 'no_image' })
	}

	// Created here (rather than inside buildApp) so the boot-time reconcile
	// pass below can reattach monitorSession into the same maps the HTTP
	// handlers read from — see
	// AppDeps.sessionLogRouters/sessionExitCodes.
	const sessionLogRouters = new Map<string, (line: string) => void>()
	const sessionExitCodes = new Map<string, number>()
	const stallTracker = new StallTracker({ thresholdMs: env.AGENT_SERVER_STALL_THRESHOLD_MS })
	const drainState = { draining: false }
	// Starts false so POST /sessions 503s until reconcileOnBoot below finishes —
	// see AppDeps.readyState for why that gate has to be closed before any new
	// session can be created on this box.
	const readyState = { ready: false }
	const desktops = new WorkspaceDesktopRegistry({
		msb,
		image: env.DESKTOP_IMAGE,
		maxRunning: env.DESKTOP_MAX_RUNNING,
		stateFile: join(env.AGENT_SESSION_ROOT, '.workspace-desktops.json'),
		relay: {
			portStart: env.DESKTOP_RELAY_PORT_START,
			portEnd: env.DESKTOP_RELAY_PORT_END,
			blockSize: env.DESKTOP_RELAY_BLOCK_SIZE,
			sshKeyPath: env.AGENT_SERVER_SSH_KEY_PATH,
		},
		snapshots: env.DESKTOP_SNAPSHOTS
			? {
					dir: join(env.AGENT_SESSION_ROOT, '.workspace-desktop-snapshots'),
					idleSuspendMs: env.DESKTOP_IDLE_MINUTES * 60_000,
				}
			: undefined,
	})

	// Adopt desktops that survived a restart BEFORE the listener accepts
	// requests, so an early PUT can't race the adoption and try to re-create a
	// desktop that already exists. Deliberately not part of reconcileOnBoot: that
	// pass is skipped when AGENT_SERVER_ID/MASKIN_BASE_URL are unset, and
	// desktops must be adopted either way.
	try {
		await desktops.reconcile(await listSandboxNames(msb))
	} catch (err) {
		logger.error('workspace desktop adoption failed, continuing without it', {
			error: String(err),
		})
	}
	desktops.startIdleSweep()

	const app = buildApp({
		env,
		storage,
		msb,
		warmer,
		sessionLogRouters,
		sessionExitCodes,
		stallTracker,
		drainState,
		readyState,
		desktops,
	})

	// Resolved once, logged once, and handed to the metrics registry. Logging it
	// at boot means the "which commit" answer is also in Loki, so a box whose
	// scrape is broken is still identifiable from its journal.
	const buildInfo = resolveBuildInfo()
	logger.info('agent-server build', buildInfo)

	const server = serve({ fetch: app.fetch, port: env.PORT, hostname: '0.0.0.0' }, ({ port }) => {
		logger.info('agent-server listening', { port })
	})

	// Hono has no WebSocket support here, so desktop streams are spliced at the
	// raw http.Server level — see handleDesktopUpgrade.
	;(server as Server).on('upgrade', (req, socket, head) => {
		handleDesktopUpgrade(req, socket, head, { registry: desktops, secret: env.AGENT_SERVER_SECRET })
	})

	// Metrics listener — SEPARATE from the main one, and bound to LOOPBACK.
	// Both of those decisions, and the reason a bind failure here must never be
	// fatal, live in startMetricsServer / METRICS_HOSTNAME in lib/metrics.ts.
	// METRICS_PORT=0 disables it entirely (local dev, or a box with no
	// collector).
	const metricsServer = startMetricsServer({
		port: env.METRICS_PORT,
		buildInfo,
		stallTracker,
		serve,
		onError: (err) => Sentry.captureException(err),
	})

	// The HTTP listener above accepts connections immediately (health checks,
	// VM-facing endpoints for sessions that survived the restart, etc.), but
	// POST /sessions stays gated by `readyState` until this pass finishes —
	// `.finally` flips it whether reconcile succeeded, failed, or no-opped
	// (AGENT_SERVER_ID/MASKIN_BASE_URL unset), so a box is never stuck
	// rejecting sessions forever.
	void reconcileOnBoot({
		env,
		storage,
		msb,
		sessionLogRouters,
		sessionExitCodes,
		stallTracker,
	})
		.catch((err) => {
			logger.error('reconcile-on-boot failed unexpectedly', { error: String(err) })
		})
		.finally(() => {
			readyState.ready = true
			logger.info('agent-server ready to accept new sessions')
		})

	let shuttingDown = false
	const shutdown = async (signal: string): Promise<void> => {
		if (shuttingDown) return
		shuttingDown = true
		// Set before anything else so POST /sessions starts rejecting new work
		// the instant shutdown begins, not after the warmer/server teardown below.
		drainState.draining = true
		logger.info('agent-server shutting down', { signal })
		if (warmer) {
			await warmer.shutdown().catch((err) => {
				logger.error('image warmer shutdown failed', { error: String(err) })
			})
		}
		metricsServer?.close()
		server.close(() => process.exit(0))
		// Hard-stop after 10s if the server doesn't close cleanly (libkrun hangs
		// have shown up here in the past).
		setTimeout(() => process.exit(0), 10_000).unref()
	}
	process.on('SIGTERM', () => void shutdown('SIGTERM'))
	process.on('SIGINT', () => void shutdown('SIGINT'))
}

// Bundled entrypoint runs main; tests import buildApp directly without booting.
const isEntry =
	import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/dist/index.js')
if (isEntry) {
	main().catch((err) => {
		logger.error('agent-server startup failed', { error: String(err) })
		process.exit(1)
	})
}
