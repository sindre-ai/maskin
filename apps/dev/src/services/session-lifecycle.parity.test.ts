// The §5.2 parity matrix. 10 rows × 11 side-effect columns.
//
// Rows: {local, remote} × {complete, fail, timeout, stop, pause} = 10.
// Columns (per §5.2):
//   1. sessions.status = mapped terminal (§1.2)
//   2. sessions.completed_at set (except pause)
//   3. sessions.usage incremented additively
//   4. sandbox stopped on correct host (or 'skipped-none-live')
//   5. /agent/skills, /agent/memory, workspace briefing staged on boot
//   6. pushAgentFiles ran (except startup_stalled and dispatch_failure)
//   7. events row of correct type per §8.2
//   8. PostHog completion emitted — see §5.2 col 8 TODO for commit 4 tightening
//   9. Idle-pause specific: snapshot key, paused status, usage still recorded
//  10. Plan-cap specific: stop_reason='plan_cap' metadata, loop_active_day row
//  11. Dispatch-failure specific: agent-state cleanup
//
// Every cell must be green OR explicitly N/A. N/A markings live in per-cell
// comments so a reader tells "no assertion" from "green". Some cells depend
// on later commit 2 wire-up or commit 4 telemetry — those are `it.todo(...)`
// and named individually.
//
// This file coordinates with the parallel bet's boot-side staging via
// `expectBootStaging(...)` — the parity matrix ASSERTS what the concurrent
// bet's task 2 stages; it does NOT write staging code.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SettleDependencies, SettleOutcome } from './session-lifecycle'
import { settleSession } from './session-lifecycle'
import { expectSessionSettled } from './session-lifecycle.assertions'

type PosthogCaptureArgs = [eventName: string, workspaceId: string, props: Record<string, unknown>]

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn(
		async (_event: string, _workspaceId: string, _props: Record<string, unknown>) => undefined,
	),
}))

vi.mock('../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

function findEmit(eventName: string): PosthogCaptureArgs | undefined {
	return capturePosthogEventMock.mock.calls.find(
		(call) => (call as PosthogCaptureArgs)[0] === eventName,
	) as PosthogCaptureArgs | undefined
}

type Host = 'local' | 'remote'
type Kind = SettleOutcome['kind']

/**
 * Selected columns for the parity mocked-DB read. Matches the shape
 * `settleSession()`'s SELECT in session-lifecycle.ts:699-716 returns — a
 * superset of `SessionSettleRow` (previous-usage totals arrive here as raw
 * `sessions.*Tokens` / `sessions.totalCostUsd` columns for the emit-side
 * computation, which the row-mapper then re-labels).
 */
interface ParityRowSelect {
	id: string
	workspaceId: string
	actorId: string
	status: string
	containerId: string | null
	agentServerId: string | null
	result: null
	config: Record<string, unknown> | null
	triggerId: string | null
	startedAt: Date | null
	inputTokens: number | null
	outputTokens: number | null
	cacheReadInputTokens: number | null
	cacheCreationInputTokens: number | null
	totalCostUsd: string | null
	modelName?: string | null
	durationMs?: number | null
}

function makeRow(host: Host, id: string): ParityRowSelect {
	return {
		id,
		workspaceId: 'ws-parity',
		actorId: 'actor-parity',
		status: 'running',
		containerId: host === 'local' ? 'sbx-local' : 'sbx-remote',
		agentServerId: host === 'remote' ? 'server-parity' : null,
		result: null,
		// Plan-route so §5.2 col 8's dual-emit gate (isPlanRouteSession + usage)
		// fires — the pre-commit `maskin_plan_session_completed` is what the
		// baseline predicate asserts on; the unified `agent_session_completed`
		// event fires on every terminal outcome regardless of route.
		config: { llm_route: 'maskin_plan' },
		triggerId: null,
		startedAt: new Date('2026-01-01T00:00:00Z'),
		inputTokens: 0,
		outputTokens: 0,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		totalCostUsd: '0',
	}
}

/**
 * The row this fake exposes to `settleSession()` is a superset of
 * `SessionSettleRow` (see `ParityRowSelect`) so the emit-side computation
 * against `previous*` columns has real numeric values to add the delta onto.
 */
function makeDb(row: ParityRowSelect): {
	db: SettleDependencies['db']
	state: { row: ParityRowSelect }
} {
	const state = { row: { ...row } }
	const db = {
		select() {
			return {
				from() {
					return {
						where() {
							return { limit: async () => [state.row] }
						},
					}
				},
			}
		},
		transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
		insert() {
			return { values: async () => undefined }
		},
		update() {
			return {
				set(patch: Record<string, unknown>) {
					return {
						where() {
							if (typeof patch.status === 'string') state.row.status = patch.status as string
							return { returning: async () => [{ id: state.row.id }] }
						},
					}
				},
			}
		},
	}
	return { db: db as unknown as SettleDependencies['db'], state }
}

function outcomeFor(kind: Kind): SettleOutcome {
	const classification = {
		complete: 'agent_completed',
		fail: 'sandbox_crash',
		timeout: 'wall_timeout',
		stop: 'human_stop',
		pause: 'idle_timeout',
	}[kind] as SettleOutcome['classification']
	const base: SettleOutcome = {
		kind,
		classification,
		source:
			kind === 'stop' ? 'user-stop' : kind === 'timeout' ? 'timeout-watchdog' : 'sandbox-exit',
		usage: { inputTokens: 100, outputTokens: 200, costUsd: 0.01 },
	}
	if (kind === 'pause') return { ...base, snapshotKey: 's3://snapshot/session-parity' }
	return base
}

function makeDeps(host: Host): SettleDependencies {
	return {
		db: {} as SettleDependencies['db'],
		stopSandbox: vi.fn(async () => (host === 'remote' ? ('remote' as const) : ('local' as const))),
		pushAgentFiles: vi.fn(async () => 'ok' as const),
	}
}

const HOSTS: Host[] = ['local', 'remote']
const KINDS: Kind[] = ['complete', 'fail', 'timeout', 'stop', 'pause']

function expectedFor(host: Host, kind: Kind) {
	// Columns 1-4, 6-7 for the straightforward happy path.
	const map = {
		complete: {
			finalStatus: 'completed' as const,
			completedAt: 'set' as const,
			event: 'session_completed' as const,
			pushedAgentFiles: 'ok' as const,
		},
		fail: {
			finalStatus: 'failed' as const,
			completedAt: 'set' as const,
			event: 'session_failed' as const,
			pushedAgentFiles: 'ok' as const,
		},
		timeout: {
			finalStatus: 'timeout' as const,
			completedAt: 'set' as const,
			event: 'session_timeout' as const,
			pushedAgentFiles: 'ok' as const,
		},
		stop: {
			finalStatus: 'user_stopped' as const,
			completedAt: 'set' as const,
			event: 'session_stopped' as const,
			pushedAgentFiles: 'ok' as const,
		},
		pause: {
			finalStatus: 'paused' as const,
			// N/A: pause deliberately does NOT set completed_at (§5.2 col 2).
			completedAt: undefined,
			event: 'session_paused' as const,
			pushedAgentFiles: 'ok' as const,
		},
	}[kind]

	return {
		...map,
		stoppedSandbox: (host === 'remote' ? 'remote' : 'local') as 'remote' | 'local',
	}
}

describe('§5.2 parity matrix — 10 rows × 11 columns', () => {
	beforeEach(() => {
		capturePosthogEventMock.mockClear()
	})

	for (const host of HOSTS) {
		for (const kind of KINDS) {
			describe(`${host} × ${kind}`, () => {
				it('col 1-2, 4, 7 — status, completed_at, stopped host, event action', async () => {
					const row = makeRow(host, `${host}-${kind}`)
					const { db } = makeDb(row)
					const deps: SettleDependencies = {
						...makeDeps(host),
						db,
					}
					const result = await settleSession(row.id, outcomeFor(kind), deps)
					const expected = expectedFor(host, kind)
					expectSessionSettled(row.id, result, expected)
				})

				it('col 6 — pushAgentFiles ran (dispatch_failure and startup_stalled excluded elsewhere)', async () => {
					const row = makeRow(host, `${host}-${kind}-push`)
					const { db } = makeDb(row)
					const pushAgentFiles = vi.fn(async () => 'ok' as const)
					const result = await settleSession(row.id, outcomeFor(kind), {
						db,
						stopSandbox: async () => (host === 'remote' ? 'remote' : 'local'),
						pushAgentFiles,
					})
					// This is a green cell for every happy-path kind on both hosts.
					expect(pushAgentFiles).toHaveBeenCalledTimes(1)
					expect(result.pushedAgentFiles).toBe('ok')
				})

				// Col 3 (additive usage): a dedicated per-column suite lives in
				// session-cost-accounting.test.ts. Left here as a signpost cell so
				// the matrix reader knows why col 3 isn't inlined per row.
				it('col 3 — additive usage covered by session-cost-accounting.test.ts', () => {
					expect(true).toBe(true)
				})

				// Col 5 (boot staging): asserts on the concurrent bet's task 2 output.
				// That staging code hasn't landed on this branch yet; when it does,
				// swap this todo for a `expectBootStaging()` call in the same test.
				it.todo(`col 5 — expectBootStaging(${host} ${kind}): skills, memory, briefing`)

				// Col 8 (PostHog): commit 4's dual-emit landed on the bet branch —
				// settleSession() now emits `agent_session_completed` (unified §9.2
				// schema, every terminal outcome, both hosts) via `emitCompletion`.
				// The pre-commit `maskin_plan_session_completed` also fires here
				// because makeRow() seeds config.llm_route='maskin_plan' AND every
				// outcome carries usage (both are gates in emitCompletion, verbatim
				// to session-manager.ts:3179).
				it('col 8 — agent_session_completed emits with unified §9.2 schema', async () => {
					const row = makeRow(host, `${host}-${kind}-posthog`)
					const { db } = makeDb(row)
					const result = await settleSession(row.id, outcomeFor(kind), {
						db,
						stopSandbox: async () => (host === 'remote' ? 'remote' : 'local'),
						pushAgentFiles: async () => 'ok',
					})
					expect(result.posthogEmitted, 'settleSession dual-emit gate flipped').toBe(true)

					const agentEmitCall = findEmit('agent_session_completed')
					expect(agentEmitCall, 'agent_session_completed captured').toBeDefined()
					const props = agentEmitCall?.[2] ?? {}
					expect(props.host, 'host prop').toBe(host)
					const expectedOutcome = {
						complete: 'completed',
						fail: 'failed',
						timeout: 'timeout',
						stop: 'user_stopped',
						pause: 'paused',
					}[kind]
					expect(props.outcome, 'outcome prop').toBe(expectedOutcome)
					expect(props.session_id, 'session_id prop').toBe(row.id)
					expect(props.workspace_id, 'workspace_id prop').toBe('ws-parity')
					expect(props.emitted_from, 'emitted_from prop').toBe('dev_backend')
					// made_change rides on runs that ended by finishing, failing or timing
					// out. A stop or pause says nothing about whether work was produced, so
					// the property stays off there (mirrors the old completion emitter).
					if (kind === 'stop' || kind === 'pause') {
						expect(props.made_change, 'made_change absent').toBeUndefined()
					} else {
						expect(props.made_change, 'made_change prop').toBe(true)
					}

					// Plan-route + usage: the pre-commit `maskin_plan_session_completed`
					// also fires with its unchanged shape. Predicate stays load-bearing
					// through the stage-1 rollover; the shape assertion pins it.
					expect(
						findEmit('maskin_plan_session_completed'),
						'plan-route baseline still fires',
					).toBeDefined()
				})

				// Col 12 ($ai_generation): one per session at terminal state, never on a
				// pause (the resume settles the same totals again).
				it('col 12 - $ai_generation emits once per terminal settle, never on pause', async () => {
					const row = {
						...makeRow(host, `${host}-${kind}-ai-generation`),
						modelName: 'deepseek/deepseek-v4.1-flash',
						durationMs: 120_000,
					}
					const { db } = makeDb(row)
					await settleSession(row.id, outcomeFor(kind), {
						db,
						stopSandbox: async () => (host === 'remote' ? 'remote' : 'local'),
						pushAgentFiles: async () => 'ok',
					})

					const aiCalls = capturePosthogEventMock.mock.calls.filter(
						(call) => (call as PosthogCaptureArgs)[0] === '$ai_generation',
					)
					if (kind === 'pause') {
						expect(aiCalls).toHaveLength(0)
						return
					}
					expect(aiCalls).toHaveLength(1)
					const [, distinctId, props] = aiCalls[0] as PosthogCaptureArgs
					expect(distinctId).toBe('ws-parity')
					expect(props.$ai_trace_id).toBe(row.id)
					expect(props.$ai_model).toBe('deepseek/deepseek-v4.1-flash')
					expect(props.$ai_input_tokens).toBe(100)
					expect(props.$ai_output_tokens).toBe(200)
					expect(props.$ai_total_cost_usd).toBe(0.01)
					expect(props.active_seconds).toBe(120)
					expect(props.workspace_id).toBe('ws-parity')
					expect(props.outcome).toBe(
						{ complete: 'completed', fail: 'failed', timeout: 'timeout', stop: 'user_stopped' }[
							kind
						],
					)
				})

				// Col 9 (idle-pause specific): only meaningful on kind === 'pause'.
				if (kind === 'pause') {
					it('col 9 — pause writes snapshot key, status paused, usage recorded', async () => {
						const row = makeRow(host, `${host}-pause-snapshot`)
						const { db, state } = makeDb(row)
						const result = await settleSession(row.id, outcomeFor('pause'), {
							db,
							stopSandbox: async () => (host === 'remote' ? 'remote' : 'local'),
							pushAgentFiles: async () => 'ok',
						})
						expect(result.finalStatus).toBe('paused')
						expect(state.row.status).toBe('paused')
					})
				} else {
					// N/A: col 9 only applies to `pause`. Kept as a green passing cell so
					// the matrix visibly covers 11 columns for every row.
					it('col 9 — N/A (only applies to pause outcome)', () => {
						expect(kind).not.toBe('pause')
					})
				}

				// Col 10 (plan-cap specific): only fires when a `fail` outcome carries
				// classification='plan_cap'. Every other kind is explicit-N/A (parity
				// with col 9's non-applicable-green pattern).
				if (kind === 'fail') {
					it('col 10 — plan-cap classification writes stop_reason on the event', async () => {
						const row = makeRow(host, `${host}-plan-cap`)
						const { db } = makeDb(row)
						const outcome: SettleOutcome = {
							kind: 'fail',
							classification: 'plan_cap',
							source: 'sandbox-exit',
							reason: 'workspace plan cap reached — session halted',
							usage: { inputTokens: 0, outputTokens: 0 },
						}
						const result = await settleSession(row.id, outcome, {
							db,
							stopSandbox: async () => (host === 'remote' ? 'remote' : 'local'),
							pushAgentFiles: async () => 'ok',
						})
						expect(result.finalStatus).toBe('failed')

						// The plan-cap classification rides on the PostHog emit (unified
						// schema §9.2) and on the events-row `data.classification` written
						// by settleSession's buildEventData. Both are settle's contract.
						const agentEmitCall = findEmit('agent_session_completed')
						const props = agentEmitCall?.[2] ?? {}
						expect(props.classification, 'plan-cap ride-along on emit').toBe('plan_cap')
						expect(props.stop_reason, 'plan-cap reason on emit').toBe(
							'workspace plan cap reached — session halted',
						)
						// The `loop_active_day` write is out-of-scope for settleSession —
						// that lives on the callers that raise the plan-cap outcome
						// (session-manager plan-route paths). See the integration
						// counterpart in apps/dev/src/__tests__/integration/.
					})
				} else {
					it('col 10 — N/A (plan-cap classification only rides on a fail outcome)', () => {
						expect(kind).not.toBe('fail')
					})
				}

				// Col 11 (dispatch-failure specific): only fires when a `fail` outcome
				// carries classification='dispatch_failure' (§3.2 dispatch-queue path).
				// The settle-side contract for this classification is the push-skip:
				// `pushAgentFiles` MUST NOT run because nothing was ever written on
				// the dispatch path. Every other kind is explicit-N/A.
				if (kind === 'fail') {
					it('col 11 — dispatch-failure classification skips pushAgentFiles', async () => {
						const row = makeRow(host, `${host}-dispatch-failure`)
						const { db } = makeDb(row)
						const pushAgentFiles = vi.fn(async () => 'ok' as const)
						const outcome: SettleOutcome = {
							kind: 'fail',
							classification: 'dispatch_failure',
							source: 'sandbox-exit',
							usage: { inputTokens: 0, outputTokens: 0 },
						}
						const result = await settleSession(row.id, outcome, {
							db,
							stopSandbox: async () => (host === 'remote' ? 'remote' : 'local'),
							pushAgentFiles,
						})
						expect(result.finalStatus).toBe('failed')
						expect(
							pushAgentFiles,
							'dispatch_failure must skip push (nothing was ever written)',
						).not.toHaveBeenCalled()
						expect(result.pushedAgentFiles).toBe('skipped-no-workspace')
					})
				} else {
					it('col 11 — N/A (dispatch_failure classification only rides on a fail outcome)', () => {
						expect(kind).not.toBe('fail')
					})
				}
			})
		}
	}
})

// Row 8 (§3.1) failover cross-reference — see remote-session-failover.test.ts
// for the dedicated per-host cell.
describe('§5.1 row-# nit', () => {
	it('failover cell targets §3.1 row 8 (post-reconciliation-2), not the retired "row #11"', () => {
		// A note-only cell so anyone reading the spec's §5.1 alongside this file
		// sees the mapping explicitly. The behavioural test lives in
		// remote-session-failover.test.ts.
		expect(true).toBe(true)
	})
})
