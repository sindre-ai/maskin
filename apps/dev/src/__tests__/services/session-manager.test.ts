import { type MockInstance, vi } from 'vitest'

// Mock external dependencies
// startSession() checks that the agent is a member of the workspace. These tests script the mock DB's selects one by one, so
// the check is stubbed here; it is covered in lib/workspace-scope.test.ts and
// services/session-lifecycle-scope.test.ts.
vi.mock('../../lib/workspace-scope', () => ({
	assertInWorkspace: vi.fn().mockResolvedValue(undefined),
}))

// The first-run funnel steps read the sessions table on create and settle. These tests queue
// select results by position, so the steps are stubbed to keep the queues as written; their own
// queries are covered in lib/analytics/onboarding-funnel.test.ts.
// The made_change lookup reads three tables; these tests script the mock DB's selects one by
// one, so it is stubbed here and covered in its own test.
vi.mock('../../lib/session-made-change', () => ({
	sessionMadeChange: vi.fn().mockResolvedValue(false),
}))

vi.mock('../../lib/analytics/onboarding-funnel', () => ({
	trackFirstRunStarted: vi.fn().mockResolvedValue(undefined),
	trackFirstRunSettled: vi.fn().mockResolvedValue(undefined),
}))

// The YouTube retention sweep runs inside pruneSessionLogs and reads the sessions table in
// bounded slices. These tests script the mock DB's selects one by one, so the sweep is stubbed
// here to keep the queues as written; its own queries are covered against real Postgres in
// integration/youtube-session-logs-purge.test.ts.
vi.mock('../../lib/integrations/providers/youtube/purge', () => ({
	sweepYoutubeSessionLogs: vi.fn().mockResolvedValue(0),
}))

vi.mock('node:fs/promises', () => ({
	mkdtemp: vi.fn().mockResolvedValue('/tmp/anko-session-test'),
	mkdir: vi.fn().mockResolvedValue(undefined),
	chmod: vi.fn().mockResolvedValue(undefined),
	writeFile: vi.fn().mockResolvedValue(undefined),
	rm: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('node:child_process', () => ({
	exec: vi.fn((_cmd: string, cb: (err: Error | null) => void) => cb(null)),
	execFile: vi.fn(
		(
			_cmd: string,
			_args: string[],
			cb: (err: Error | null, stdout: string, stderr: string) => void,
		) => cb(null, '', ''),
	),
}))

const mockContainerManager = {
	ensureImage: vi.fn().mockResolvedValue(undefined),
	create: vi.fn().mockResolvedValue('container-id-123'),
	start: vi.fn().mockResolvedValue(undefined),
	stop: vi.fn().mockResolvedValue(undefined),
	remove: vi.fn().mockResolvedValue(undefined),
	pullImage: vi.fn().mockResolvedValue(undefined),
	exec: vi.fn().mockResolvedValue({ exitCode: 0, output: '' }),
	copyTo: vi.fn().mockResolvedValue(undefined),
	copyFrom: vi.fn().mockResolvedValue({}),
	inspect: vi.fn().mockResolvedValue({ running: false, exitCode: 0 }),
	logs: vi.fn().mockReturnValue({
		[Symbol.asyncIterator]: async function* () {},
	}),
	attachStdin: vi.fn().mockResolvedValue(undefined),
	detachStdin: vi.fn(),
	write: vi.fn().mockResolvedValue(undefined),
	getStdinStream: vi.fn(),
}

vi.mock('../../services/container-manager', () => ({
	ContainerManager: vi.fn().mockImplementation(() => mockContainerManager),
}))

vi.mock('../../lib/claude-oauth', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../lib/claude-oauth')>()
	return {
		...actual,
		getValidOAuthToken: vi.fn().mockResolvedValue(null),
	}
})

// Wraps the real resolver so every launch test keeps its behaviour; the
// credential-resolution timeout test swaps in a promise that never settles.
vi.mock('../../lib/llm-routing', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../lib/llm-routing')>()
	return { ...actual, resolveLlmRoute: vi.fn(actual.resolveLlmRoute) }
})

vi.mock('../../lib/crypto', () => ({
	decrypt: vi.fn().mockReturnValue('decrypted'),
}))

// A launch mints a session key (an insert) and revokes the session's older ones (an update), and
// every settle revokes again. These tests queue insert and update results by position, so the
// two helpers are stubbed to keep those queues as written; their own queries are covered in
// packages/auth and against real Postgres.
const { mockIssueApiKey, mockRevokeSessionKeys } = vi.hoisted(() => ({
	mockIssueApiKey: vi.fn(async (_db: unknown, _input: unknown) => ({
		key: 'ank_minted_session_key',
		keyHash: 'hash_of_minted_session_key',
	})),
	mockRevokeSessionKeys: vi.fn(async (_db: unknown, _sessionId: string, _except?: string) => []),
}))

vi.mock('@maskin/auth', async (importOriginal) => ({
	...(await importOriginal<typeof import('@maskin/auth')>()),
	issueApiKey: mockIssueApiKey,
	revokeSessionKeys: mockRevokeSessionKeys,
}))

// The launch reads the agent's integration access with a query of its own. These tests queue
// db.select() results by position, so the lookup is stubbed here and covered against real
// Postgres in integration/agent-access-launch.test.ts.
vi.mock('../../lib/integrations/agent-access', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/integrations/agent-access')>()),
	listAgentAccess: vi.fn(async () => []),
}))

// The launch also reads the agent's grants for the grants block. Same reason: it is a db.select()
// of its own, so it is stubbed here instead of taking a slot in the queued results.
vi.mock('@mandat/api', async (importOriginal) => ({
	...(await importOriginal<typeof import('@mandat/api')>()),
	loadCapabilityGrants: vi.fn(async () => []),
}))

// The launch also reads the agent's recent corrections, a query of its own that would take a queued
// select, so it is stubbed here as well.
vi.mock('../../lib/mandates/corrections', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/mandates/corrections')>()),
	loadCorrectionsBlock: vi.fn(async () => ''),
}))

vi.mock('../../lib/integrations/registry', () => ({
	getProvider: vi.fn().mockReturnValue(null),
}))

// The launch also reads the workspace's capability grants for the agent's grants block, with a
// query of its own that would take a queued select result. Covered against real Postgres in
// integration/grants-line-table.test.ts.
vi.mock('@mandat/api', async (importOriginal) => ({
	...(await importOriginal<typeof import('@mandat/api')>()),
	loadCapabilityGrants: vi.fn(async () => []),
}))

const { mockRecordToolServerOutcome } = vi.hoisted(() => ({
	mockRecordToolServerOutcome: vi.fn(),
}))
vi.mock('../../lib/integration-tool-health', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/integration-tool-health')>()),
	recordToolServerOutcome: mockRecordToolServerOutcome,
}))

const { mockGetValidToken, mockFetchInstallationOwnerLogin } = vi.hoisted(() => ({
	mockGetValidToken: vi.fn(),
	mockFetchInstallationOwnerLogin: vi.fn(),
}))

vi.mock('../../lib/integrations/oauth/token-manager', () => ({
	TokenManager: vi.fn().mockImplementation(() => ({
		getValidToken: mockGetValidToken,
	})),
}))

vi.mock('../../lib/integrations/providers/github/auth', () => ({
	fetchInstallationOwnerLogin: mockFetchInstallationOwnerLogin,
}))

vi.mock('../../services/chat-drives', () => ({
	buildChatDrivesBlock: vi.fn().mockResolvedValue(''),
	saveChatDrives: vi.fn().mockResolvedValue(undefined),
	buildRunDrivesBlock: vi.fn().mockResolvedValue(''),
	saveRunDrives: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../services/workspace-briefing', () => ({
	buildWorkspaceStartupBlock: vi.fn().mockReturnValue(''),
	loadSenderLine: vi.fn().mockResolvedValue(''),
}))

const { mockClassifyCreditExhaustion } = vi.hoisted(() => ({
	mockClassifyCreditExhaustion: vi.fn(),
}))

vi.mock('../../lib/credit-classifier', async (importOriginal) => ({
	classifyCreditExhaustion: mockClassifyCreditExhaustion,
	// Pure and unmocked: a non-zero exit nothing recognised gets this reason. Its own
	// rule is covered in lib/credit-classifier.test.ts.
	classifyUnclassifiedExit: (await importOriginal<typeof import('../../lib/credit-classifier')>())
		.classifyUnclassifiedExit,
	// Helper close-out only; covered in integration/helper-limit-retry.test.ts.
	classifyClaudeAuthFailureText: () => null,
	// Same call the real helper makes for an exit with no final result message,
	// so the assertions below keep reading the tail + option the classifier got.
	// The helper's own rule is covered in lib/credit-classifier.test.ts.
	classifySessionExit: (tail: string, exitCode: number) =>
		mockClassifyCreditExhaustion(tail, { includeAmbiguousSignals: exitCode !== 0 }),
	// The 401 close-out report is not under test here; its rule is covered in
	// lib/credit-classifier.test.ts.
	endsInClaudeAuthDeath: () => false,
	isClaudeAuthDeathText: () => false,
}))

const { mockTrackStartedWithPrompt } = vi.hoisted(() => ({
	mockTrackStartedWithPrompt: vi.fn().mockResolvedValue(undefined),
}))

const { mockTrackCompletedWithSkills } = vi.hoisted(() => ({
	mockTrackCompletedWithSkills: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../lib/analytics/agent-session-events', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/analytics/agent-session-events')>()),
	trackAgentSessionStartedWithPrompt: mockTrackStartedWithPrompt,
	trackAgentSessionCompletedWithSkills: mockTrackCompletedWithSkills,
}))

// The made_change lookup runs real selects on the session-completed path. Against the ordered
// selectQueue those reads would take the rows meant for the steps after them (the credit failover
// tests), so it is mocked here. The lookup itself is covered in integration/session-made-change.test.ts.
const { mockSessionMadeChange } = vi.hoisted(() => ({
	mockSessionMadeChange: vi.fn().mockResolvedValue(false),
}))

vi.mock('../../lib/session-made-change', () => ({
	sessionMadeChange: mockSessionMadeChange,
}))

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { StorageProvider } from '@maskin/storage'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import { listAgentAccess } from '../../lib/integrations/agent-access'
import { getProvider } from '../../lib/integrations/registry'
import {
	CREDENTIAL_RESOLUTION_TIMEOUT_MS,
	CredentialResolutionTimeoutError,
	resolveLlmRoute,
} from '../../lib/llm-routing'
import { logger } from '../../lib/logger'
import { AgentStorageManager } from '../../services/agent-storage'
import { buildChatDrivesBlock, saveChatDrives } from '../../services/chat-drives'
import { configureSessionLifecycle } from '../../services/session-lifecycle'
import { SessionManager, mergeLaunchRouteConfig } from '../../services/session-manager'
import { buildWorkspaceStartupBlock } from '../../services/workspace-briefing'
import { buildIntegration, buildSession } from '../factories'
import { createTestContext } from '../setup'

function createMockStorageProvider() {
	return {
		put: vi.fn().mockResolvedValue(undefined),
		get: vi.fn().mockResolvedValue(Buffer.from('snapshot data')),
		list: vi.fn().mockResolvedValue([]),
		listWithMetadata: vi.fn().mockResolvedValue([]),
		delete: vi.fn().mockResolvedValue(undefined),
		exists: vi.fn().mockResolvedValue(false),
		ensureBucket: vi.fn().mockResolvedValue(undefined),
	}
}

/**
 * Settings for a workspace that can actually launch a session.
 *
 * buildLaunchSpec refuses to launch a workspace with no LLM route at all — the
 * credential pre-flight — so a `settings: {}` fixture now means "this workspace
 * has nothing to run on", which is not what these launch tests are about. The
 * cheapest realistic route is a workspace-level Anthropic key: it resolves
 * without any extra DB read, so it doesn't perturb the ordered `selectQueue`
 * each test sets up. Workspaces with genuinely no route are covered against
 * real Postgres in integration/session-launch-preflight.test.ts.
 */
const LAUNCHABLE_WS_SETTINGS = { llm_keys: { anthropic: 'sk-ant-test-ws' } }

describe('SessionManager', () => {
	let manager: SessionManager
	let mockResults: Record<string, unknown>
	let calls: { inserts: unknown[]; updates: unknown[] }
	let storageProvider: ReturnType<typeof createMockStorageProvider>

	beforeEach(() => {
		vi.clearAllMocks()
		storageProvider = createMockStorageProvider()
		const ctx = createTestContext()
		mockResults = ctx.mockResults
		calls = ctx.calls
		manager = new SessionManager(ctx.db, storageProvider as StorageProvider)
		// SessionManager's self-spawn (claude-oauth failover retry) now routes
		// through startSession() — wire the lifecycle to the same mock deps.
		configureSessionLifecycle({ db: ctx.db, sessionManager: manager })
		// buildLaunchSpec resolves the workspace-skill manifest for the
		// dispatch payload — the shape used by apps/agent-server's host-side
		// stager (see agent-storage.ts `resolveWorkspaceSkillManifest`).
		// Mock to an empty manifest by default so tests that queue their own
		// select responses don't need to add a row for this internal DB read,
		// mirroring the same-file spy on `pullWorkspaceSkillsForAgent`.
		vi.spyOn(AgentStorageManager.prototype, 'resolveWorkspaceSkillManifest').mockResolvedValue([])
		// The integration skills lookup is one more DB read for an agent with integration access.
		// Empty by default for the same reason: queued select results are not for it.
		vi.spyOn(AgentStorageManager.prototype, 'existingSkillNames').mockResolvedValue(new Set())
		// Default: pretend GitHub is healthy so preflight in buildLaunchSpec does
		// not touch the real network. Individual tests override this for the
		// broken-identity path.
		//
		// GitHub App installation tokens (ghs_ prefix) 403 on /user for real —
		// that endpoint requires a user-context token. Mirror that here instead
		// of unconditionally allowing /user, so this default can't mask a
		// preflight regression that (re-)requires /user for installation tokens.
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string | URL, init?: RequestInit) => {
				const u = url.toString()
				if (u.startsWith('https://api.github.com/user')) {
					const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
					if (auth?.startsWith('Bearer ghs_'))
						return new Response('{"message":"Resource not accessible by integration"}', {
							status: 403,
							headers: { 'content-type': 'application/json' },
						})
					return new Response(JSON.stringify({ login: 'octocat' }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				}
				if (u.startsWith('https://api.github.com/repos/'))
					return new Response(JSON.stringify({ permissions: { push: true } }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				if (u.startsWith('https://api.github.com/installation/repositories'))
					return new Response(
						JSON.stringify({
							repositories: [{ full_name: 'octocat/hello', permissions: { push: true } }],
						}),
						{
							status: 200,
							headers: { 'content-type': 'application/json' },
						},
					)
				if (u.startsWith('https://slack.com/api/chat.postMessage'))
					return new Response(JSON.stringify({ ok: true }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				throw new Error(`unexpected fetch in SessionManager test: ${u}`)
			}),
		)
	})

	afterEach(async () => {
		await manager.stop()
	})

	describe('createSession()', () => {
		it('creates a session in pending state', async () => {
			const session = buildSession({ status: 'pending' })
			mockResults.insert = [session] // session insert
			// The second insert is for the event — use insertQueue
			mockResults.insertQueue = [[session], []]

			const result = await manager.createSession('ws-1', {
				actorId: 'actor-1',
				actionPrompt: 'Do the thing',
				createdBy: 'creator-1',
				initiatedFromObjectId: null,
				autoStart: false,
			})

			expect(result.id).toBe(session.id)
		})

		it('throws when session insert fails', async () => {
			mockResults.insert = [] // empty = no row returned

			await expect(
				manager.createSession('ws-1', {
					actorId: 'actor-1',
					actionPrompt: 'Do the thing',
					createdBy: 'creator-1',
					initiatedFromObjectId: null,
					autoStart: false,
				}),
			).rejects.toThrow('Failed to create session')
		})

		it('persists triggerSource + sourceCommentEventId onto session.config so trackAgentSessionStartedWithPrompt can read them at launch (always-a-responder wiring)', async () => {
			// End-to-end contract check for the fallback ladder: the comment
			// resolver passes triggerSource + sourceCommentEventId to createSession,
			// which must persist them onto session.config so startSession's
			// `trackAgentSessionStartedWithPrompt` picks them up on the reload
			// path. If the key shape drifts here, PostHog stops receiving
			// trigger_source / source_comment_event_id and the funnel can't
			// attribute launches to the fallback path.
			const session = buildSession({ status: 'pending' })
			mockResults.insertQueue = [[session], []]

			await manager.createSession('ws-1', {
				actorId: 'actor-1',
				actionPrompt: 'Reply to the comment',
				createdBy: 'creator-1',
				initiatedFromObjectId: null,
				autoStart: false,
				triggerSource: 'comment_fallback',
				sourceCommentEventId: 9001,
			})

			const sessionInsert = calls.inserts.find((row) => {
				if (typeof row !== 'object' || row === null || !('config' in row)) return false
				const cfg = (row as { config?: Record<string, unknown> }).config
				return cfg?.trigger_source === 'comment_fallback'
			}) as { config: { trigger_source: string; source_comment_event_id: number } } | undefined
			expect(sessionInsert?.config.trigger_source).toBe('comment_fallback')
			expect(sessionInsert?.config.source_comment_event_id).toBe(9001)
		})

		it('persists triggerType onto session.config.trigger_type so the launch emit can segment cron-vs-event (G2)', async () => {
			// G2: the trigger-runner passes the dispatching trigger's `type` to
			// createSession, which must persist it onto session.config so
			// startSession's `trackAgentSessionStartedWithPrompt` reads it back at
			// launch. If the key shape drifts here, PostHog stops receiving
			// trigger_type and the skill-load rate can no longer be split cron-vs-event.
			const session = buildSession({ status: 'pending' })
			mockResults.insertQueue = [[session], []]

			await manager.createSession('ws-1', {
				actorId: 'actor-1',
				actionPrompt: 'Run the cron job',
				createdBy: 'creator-1',
				initiatedFromObjectId: null,
				autoStart: false,
				triggerId: 'trig-1',
				triggerType: 'cron',
			})

			const sessionInsert = calls.inserts.find((row) => {
				if (typeof row !== 'object' || row === null || !('config' in row)) return false
				const cfg = (row as { config?: Record<string, unknown> }).config
				return cfg?.trigger_type === 'cron'
			}) as { config: { trigger_type: string } } | undefined
			expect(sessionInsert?.config.trigger_type).toBe('cron')
		})

		it('rejects pre-insert when the workspace is over its plan cap', async () => {
			// Workspace select returns a pro plan at cap; the cap query then
			// returns rows whose reported dollar cost sums to ≥ hard_cap_usd_cents.
			// The session insert mock is intentionally left configured so we can
			// prove the insert is never reached.
			mockResults.selectQueue = [
				[
					{
						id: 'ws-1',
						settings: {
							billing: { plan: 'pro', hard_cap_usd_cents: 100, period_start: 0 },
						},
					},
				],
				[{ totalCostUsd: '1.00', inputTokens: 0, outputTokens: 0 }],
			]
			const sessionRow = buildSession({ status: 'pending' })
			mockResults.insertQueue = [[sessionRow], []]

			await expect(
				manager.createSession('ws-1', {
					actorId: 'actor-1',
					actionPrompt: 'Do the thing',
					createdBy: 'creator-1',
					initiatedFromObjectId: null,
					autoStart: false,
				}),
			).rejects.toMatchObject({
				name: 'PlanCapExceededError',
				plan: 'pro',
				used: 100,
				cap: 100,
			})
			expect(calls.inserts).toHaveLength(0)
		})

		it('still enforces the cap when a non-entitled workspace holds an anthropic key', async () => {
			// Regression: the pre-flight treated any stored BYO credential as
			// cap-exempting, but resolveLlmRoute only reaches the BYO routes when
			// the workspace is enterprise-entitled. A workspace with enterpriseGranted
			// false therefore skipped the pre-flight, got a 201, and then died at
			// container start on the defense-in-depth cap check instead.
			mockResults.selectQueue = [
				[
					{
						id: 'ws-1',
						enterpriseGranted: false,
						billingOwnerId: null,
						settings: {
							billing: { plan: 'pro', hard_cap_usd_cents: 100, period_start: 0 },
							llm_keys: { anthropic: 'sk-ant-not-usable-here' },
						},
					},
				],
				[{ totalCostUsd: '1.00', inputTokens: 0, outputTokens: 0 }],
			]
			mockResults.insertQueue = [[buildSession({ status: 'pending' })], []]

			await expect(
				manager.createSession('ws-1', {
					actorId: 'actor-1',
					actionPrompt: 'Do the thing',
					createdBy: 'creator-1',
					initiatedFromObjectId: null,
					autoStart: false,
				}),
			).rejects.toMatchObject({ name: 'PlanCapExceededError', plan: 'pro' })
			expect(calls.inserts).toHaveLength(0)
		})

		it('skips the cap when an entitled workspace holds an anthropic key', async () => {
			// The mirror case: enterpriseGranted true means resolveLlmRoute really will
			// use the workspace key, so that usage never counts against the plan
			// cap and the session must be created even though usage is over it.
			const sessionRow = buildSession({ status: 'pending' })
			mockResults.selectQueue = [
				[
					{
						id: 'ws-1',
						enterpriseGranted: true,
						billingOwnerId: null,
						settings: {
							billing: { plan: 'pro', hard_cap_usd_cents: 100, period_start: 0 },
							llm_keys: { anthropic: 'sk-ant-usable' },
						},
					},
				],
			]
			mockResults.insertQueue = [[sessionRow], []]

			const result = await manager.createSession('ws-1', {
				actorId: 'actor-1',
				actionPrompt: 'Do the thing',
				createdBy: 'creator-1',
				initiatedFromObjectId: null,
				autoStart: false,
			})

			expect(result.id).toBe(sessionRow.id)
		})
	})

	describe('createSession() — interactive', () => {
		it('persists interactive=true when config.interactive is true', async () => {
			const session = buildSession({ status: 'pending', interactive: true })
			mockResults.insertQueue = [[session], []]

			const result = await manager.createSession('ws-1', {
				actorId: 'actor-1',
				actionPrompt: '',
				config: { interactive: true },
				createdBy: 'creator-1',
				initiatedFromObjectId: null,
				autoStart: false,
			})

			expect(result.interactive).toBe(true)
		})

		it('defaults interactive to false when config.interactive is missing', async () => {
			const session = buildSession({ status: 'pending', interactive: false })
			mockResults.insertQueue = [[session], []]

			const result = await manager.createSession('ws-1', {
				actorId: 'actor-1',
				actionPrompt: 'Do the thing',
				createdBy: 'creator-1',
				initiatedFromObjectId: null,
				autoStart: false,
			})

			expect(result.interactive).toBe(false)
		})

		it('persists conversationId from config.conversation.conversation_id', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: true,
				conversationId: 'conv-1',
			})
			mockResults.insertQueue = [[session], []]

			const result = await manager.createSession('ws-1', {
				actorId: 'actor-1',
				actionPrompt: '',
				config: { interactive: true, conversation: { conversation_id: 'conv-1' } },
				createdBy: 'creator-1',
				initiatedFromObjectId: null,
				autoStart: false,
			})

			expect(result.conversationId).toBe('conv-1')
		})

		it('leaves conversationId null when config.conversation is absent', async () => {
			const session = buildSession({ status: 'pending', conversationId: null })
			mockResults.insertQueue = [[session], []]

			const result = await manager.createSession('ws-1', {
				actorId: 'actor-1',
				actionPrompt: 'Do the thing',
				createdBy: 'creator-1',
				initiatedFromObjectId: null,
				autoStart: false,
			})

			expect(result.conversationId).toBeNull()
		})
	})

	describe('findActiveConversationSession()', () => {
		it('queries for a running interactive session matching (conversationId, actorId)', async () => {
			const session = buildSession({
				interactive: true,
				status: 'running',
				conversationId: 'conv-1',
			})
			mockResults.select = [session]

			const result = await manager.findActiveConversationSession('conv-1', session.actorId)

			expect(result?.id).toBe(session.id)
		})

		it('returns null when no matching session is found', async () => {
			mockResults.select = []

			const result = await manager.findActiveConversationSession('conv-1', 'actor-1')

			expect(result).toBeNull()
		})
	})

	describe('startSession() — interactive launch flow', () => {
		it('sets INTERACTIVE=1 and omits ACTION_PROMPT for interactive sessions', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: true,
				actionPrompt: '',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are Workspace Coach.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			// Select queue in startSession → hasCapacity → launchContainer order.
			mockResults.selectQueue = [
				[session], // startSession: load session
				[workspace], // hasCapacity: workspace lookup
				[{ count: 0 }], // hasCapacity: running count
				[agent], // launchContainer: agent lookup
				[workspace], // launchContainer: workspace lookup (llm keys)
				[], // launchContainer: integrations lookup
			]

			vi.mocked(buildWorkspaceStartupBlock).mockReturnValueOnce('STARTUP-BLOCK\n\n')

			await manager.startSession(session.id)

			expect(mockContainerManager.create).toHaveBeenCalledTimes(1)
			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
				interactive?: boolean
			}
			expect(createArgs.env.INTERACTIVE).toBe('1')
			expect(createArgs.env.ACTION_PROMPT).toBeUndefined()
			// A chat has no ACTION_PROMPT, so it gets the startup block in its system prompt.
			expect(buildWorkspaceStartupBlock).toHaveBeenLastCalledWith(
				expect.objectContaining({ interactive: true }),
			)
			expect(createArgs.env.SYSTEM_PROMPT).toMatch(/^STARTUP-BLOCK\n\n/)
			expect(createArgs.env.SYSTEM_PROMPT).toContain('You are Workspace Coach.')
			expect(createArgs.interactive).toBe(true)
			expect(mockContainerManager.attachStdin).toHaveBeenCalledWith(session.id, 'container-id-123')
			// actionPrompt is '' here — no seed turn should be sent once attached.
			expect(mockContainerManager.write).not.toHaveBeenCalled()
		})

		describe('what the agent drives', () => {
			const DRIVES = '## What you drive\n\nYou own these outcomes.\n\n'

			async function launchChat(overrides: Record<string, unknown>) {
				const session = buildSession({
					status: 'pending',
					interactive: true,
					actionPrompt: '',
					containerId: null,
					...overrides,
				})
				const agent = {
					id: session.actorId,
					type: 'agent',
					systemPrompt: 'You are Workspace Coach.',
					llmProvider: null,
					llmConfig: null,
					apiKey: 'ank_test_agent_key',
					tools: null,
				}
				const workspace = {
					id: session.workspaceId,
					enterpriseGranted: true,
					settings: LAUNCHABLE_WS_SETTINGS,
				}
				vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
					pulled: 0,
					skipped: 0,
					failures: [],
				})
				mockResults.selectQueue = [[session], [workspace], [{ count: 0 }], [agent], [workspace], []]
				vi.mocked(buildWorkspaceStartupBlock).mockReturnValueOnce('STARTUP-BLOCK\n\n')
				await manager.startSession(session.id)
				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}
				return { session, systemPrompt: createArgs.env.SYSTEM_PROMPT }
			}

			it('puts the block between the startup text and the agent prompt, and saves it on the session', async () => {
				vi.mocked(buildChatDrivesBlock).mockClear()
				vi.mocked(saveChatDrives).mockClear()
				vi.mocked(buildChatDrivesBlock).mockResolvedValueOnce(DRIVES)

				const { session, systemPrompt } = await launchChat({ conversationId: 'conv-1' })

				expect(systemPrompt).toMatch(/^STARTUP-BLOCK\n\n## What you drive/)
				expect(systemPrompt.indexOf('## What you drive')).toBeLessThan(
					systemPrompt.indexOf('You are Workspace Coach.'),
				)
				expect(buildChatDrivesBlock).toHaveBeenCalledWith(
					expect.anything(),
					{ workspaceId: session.workspaceId, actorId: session.actorId, conversationId: 'conv-1' },
					expect.any(String),
				)
				expect(saveChatDrives).toHaveBeenCalledWith(expect.anything(), session.id, DRIVES)
			})

			it('adds nothing and saves nothing for an agent that drives nothing', async () => {
				vi.mocked(buildChatDrivesBlock).mockClear()
				vi.mocked(saveChatDrives).mockClear()
				vi.mocked(buildChatDrivesBlock).mockResolvedValueOnce('')

				const { systemPrompt } = await launchChat({ conversationId: 'conv-1' })

				expect(systemPrompt).not.toContain('What you drive')
				expect(saveChatDrives).not.toHaveBeenCalled()
			})

			it('skips an interactive session that is not a chat', async () => {
				vi.mocked(buildChatDrivesBlock).mockClear()

				const { systemPrompt } = await launchChat({ conversationId: null })

				expect(buildChatDrivesBlock).not.toHaveBeenCalled()
				expect(systemPrompt).not.toContain('What you drive')
			})

			it('reuses the saved block on resume instead of rebuilding or overwriting it', async () => {
				vi.mocked(buildChatDrivesBlock).mockClear()
				vi.mocked(saveChatDrives).mockClear()

				const { systemPrompt } = await launchChat({
					conversationId: 'conv-1',
					config: { chat_drives: '## What you drive\n\nSaved earlier.\n\n' },
				})

				expect(systemPrompt).toContain('Saved earlier.')
				expect(buildChatDrivesBlock).not.toHaveBeenCalled()
				expect(saveChatDrives).not.toHaveBeenCalled()
			})

			it('launches without the block when building it fails', async () => {
				vi.mocked(buildChatDrivesBlock).mockClear()
				vi.mocked(buildChatDrivesBlock).mockRejectedValueOnce(new Error('db down'))

				const { systemPrompt } = await launchChat({ conversationId: 'conv-1' })

				expect(systemPrompt).toContain('You are Workspace Coach.')
				expect(systemPrompt).not.toContain('What you drive')
			})
		})

		it('inserts a session_started event once the session reaches running — without this, live-activity surfaces like the chat typing indicator never learn the session left pending', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: true,
				actionPrompt: '',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are Workspace Coach.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [
				[session], // startSession: load session
				[workspace], // hasCapacity: workspace lookup
				[{ count: 0 }], // hasCapacity: running count
				[agent], // launchContainer: agent lookup
				[workspace], // launchContainer: workspace lookup (llm keys)
				[], // launchContainer: integrations lookup
			]

			await manager.startSession(session.id)

			const startedEvent = calls.inserts.find(
				(v) => (v as { action?: string }).action === 'session_started',
			) as
				| { workspaceId: string; actorId: string; entityType: string; entityId: string }
				| undefined
			expect(startedEvent).toBeDefined()
			expect(startedEvent?.entityType).toBe('session')
			expect(startedEvent?.entityId).toBe(session.id)
			expect(startedEvent?.workspaceId).toBe(session.workspaceId)
			expect(startedEvent?.actorId).toBe(session.actorId)
		})

		it('sends session.actionPrompt as the first stdin turn once interactive stdin is attached', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: true,
				actionPrompt: 'Full conversation history goes here.',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are Workspace Coach.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [
				[session], // startSession: load session
				[workspace], // hasCapacity: workspace lookup
				[{ count: 0 }], // hasCapacity: running count
				[agent], // launchContainer: agent lookup
				[workspace], // launchContainer: workspace lookup (llm keys)
				[], // launchContainer: integrations lookup
				[session], // writeInput (seed turn): session lookup
			]

			await manager.startSession(session.id)

			expect(mockContainerManager.attachStdin).toHaveBeenCalledWith(session.id, 'container-id-123')
			expect(mockContainerManager.write).toHaveBeenCalledWith(session.id, {
				type: 'user',
				message: { role: 'user', content: 'Full conversation history goes here.' },
			})
		})

		it('tags the seed turn with config.conversation.message_id so the chat UI can anchor the first activity dropdown to the triggering message', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: true,
				actionPrompt: 'Full conversation history goes here.',
				containerId: null,
				config: { interactive: true, conversation: { conversation_id: 'conv-1', message_id: 555 } },
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are Workspace Coach.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [
				[session], // startSession: load session
				[workspace], // hasCapacity: workspace lookup
				[{ count: 0 }], // hasCapacity: running count
				[agent], // launchContainer: agent lookup
				[workspace], // launchContainer: workspace lookup (llm keys)
				[], // launchContainer: integrations lookup
				[session], // writeInput (seed turn): session lookup
			]

			await manager.startSession(session.id)

			const inserted = calls.inserts.find(
				(v) => typeof (v as { content?: unknown }).content === 'string',
			) as {
				content: string
			}
			expect(inserted).toBeDefined()
			expect(JSON.parse(inserted.content)).toMatchObject({ maskin_message_id: 555 })
		})

		it('sets ACTION_PROMPT and omits INTERACTIVE for non-interactive sessions', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				actionPrompt: 'Do the thing',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [[session], [workspace], [{ count: 0 }], [agent], [workspace], []]

			await manager.startSession(session.id)

			expect(mockContainerManager.create).toHaveBeenCalledTimes(1)
			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
				interactive?: boolean
			}
			// The goal block sits between the startup text and the prompt itself,
			// and is saved on the session so the later check can see what was shown.
			expect(createArgs.env.ACTION_PROMPT).toContain('## Your goal this run')
			expect(createArgs.env.ACTION_PROMPT?.endsWith('Do the thing')).toBe(true)
			expect(buildWorkspaceStartupBlock).toHaveBeenLastCalledWith(
				expect.objectContaining({ interactive: false }),
			)
			expect(createArgs.env.INTERACTIVE).toBeUndefined()
			expect(createArgs.interactive).toBe(false)
			expect(mockContainerManager.attachStdin).not.toHaveBeenCalled()
			// First launch: one jsonb-merge write of the block onto the session row.
			expect(
				calls.updates.some(
					(u) =>
						typeof u === 'object' &&
						u !== null &&
						'config' in u &&
						!('llm_route' in (u as { config: object }).config),
				),
			).toBe(true)
		})

		it('reuses the saved goal block on resume instead of rebuilding or overwriting it', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				actionPrompt: 'Do the thing',
				containerId: null,
				config: { run_goal: '## Your goal this run\n\nSaved earlier.\n\n---\n\n' },
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [[session], [workspace], [{ count: 0 }], [agent], [workspace], []]

			await manager.startSession(session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			expect(createArgs.env.ACTION_PROMPT).toContain('Saved earlier.')
			// No second merge write; the route write carries the saved text through.
			const configWrites = calls.updates.filter(
				(u) => typeof u === 'object' && u !== null && 'config' in u,
			) as { config: Record<string, unknown> }[]
			expect(configWrites).toHaveLength(1)
			expect(configWrites[0]?.config.run_goal).toContain('Saved earlier.')
		})

		it('launches an agent that has no stored apiKey on a key minted for the session', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				actionPrompt: 'Do the thing',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				name: 'Keyless Agent',
				type: 'agent',
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: null,
				apiKey: null,
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [[session], [workspace], [{ count: 0 }], [agent], [workspace], []]

			await manager.startSession(session.id)

			expect(mockIssueApiKey).toHaveBeenCalledTimes(1)
			expect(mockIssueApiKey).toHaveBeenCalledWith(expect.anything(), {
				actorId: agent.id,
				kind: 'session',
				sessionId: session.id,
			})
			// Older keys of this session go, the one just minted stays.
			expect(mockRevokeSessionKeys).toHaveBeenCalledWith(
				expect.anything(),
				session.id,
				'hash_of_minted_session_key',
			)
			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			expect(createArgs.env.MASKIN_API_KEY).toBe('ank_minted_session_key')
		})

		it('does not launch when the session key cannot be minted', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				actionPrompt: 'Do the thing',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				name: 'Keyless Agent',
				type: 'agent',
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: null,
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})
			mockIssueApiKey.mockRejectedValueOnce(new Error('api_keys insert failed'))

			mockResults.selectQueue = [
				[session], // startSession: load session
				[workspace], // hasCapacity: workspace lookup
				[{ count: 0 }], // hasCapacity: running count
				[agent], // launchContainer: agent lookup
				[workspace], // launchContainer: workspace lookup (llm keys)
			]

			await expect(manager.startSession(session.id)).rejects.toThrow(/api_keys insert failed/)
			expect(mockContainerManager.create).not.toHaveBeenCalled()
		})

		it('ignores user-provided INTERACTIVE env var in session config', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				actionPrompt: 'Do the thing',
				containerId: null,
				config: { env_vars: { INTERACTIVE: '1' } },
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [[session], [workspace], [{ count: 0 }], [agent], [workspace], []]

			await manager.startSession(session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			expect(createArgs.env.INTERACTIVE).toBeUndefined()
		})
	})

	describe('startSession() — agent identity preamble', () => {
		it('prepends the Maskin identity preamble to SYSTEM_PROMPT so the CLI provider is never named', async () => {
			const session = buildSession({ status: 'pending', containerId: null })
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are Workspace Coach.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [[session], [workspace], [{ count: 0 }], [agent], [workspace], []]

			await manager.startSession(session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			const systemPrompt = createArgs.env.SYSTEM_PROMPT
			expect(systemPrompt).toContain('You are a Maskin agent')
			expect(systemPrompt.indexOf('You are a Maskin agent')).toBe(0)
			// The agent's own persona still follows the preamble.
			expect(systemPrompt).toContain('You are Workspace Coach.')
		})

		it('keeps the identity preamble ahead of the conversation preamble', async () => {
			const session = buildSession({
				status: 'pending',
				containerId: null,
				config: { conversation: true },
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are Workspace Coach.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [[session], [workspace], [{ count: 0 }], [agent], [workspace], []]

			await manager.startSession(session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			const systemPrompt = createArgs.env.SYSTEM_PROMPT
			const identityAt = systemPrompt.indexOf('You are a Maskin agent')
			const conversationAt = systemPrompt.indexOf(
				'You are in a live, interactive chat conversation',
			)
			expect(identityAt).toBe(0)
			expect(conversationAt).toBeGreaterThan(identityAt)
		})

		it('tells a chat agent to post no progress notes, only its reply', async () => {
			const session = buildSession({
				status: 'pending',
				containerId: null,
				config: { conversation: true },
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are Workspace Coach.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [[session], [workspace], [{ count: 0 }], [agent], [workspace], []]

			await manager.startSession(session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			const systemPrompt = createArgs.env.SYSTEM_PROMPT
			expect(systemPrompt).toContain('Do not post progress notes while you work')
			expect(systemPrompt).toContain('<!--sources {"version":1')
			expect(systemPrompt).not.toContain('heads-up')
		})
	})

	describe('startSession() — LLM model routing (llmConfig.model)', () => {
		it('forwards agent llmConfig.model as ANTHROPIC_MODEL on the workspace api_key route', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				actionPrompt: 'Do the thing',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: { model: 'claude-sonnet-5-5' },
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: { llm_keys: { anthropic: 'sk-ant-ws' } },
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [
				[session], // startSession: load session
				[workspace], // hasCapacity: workspace lookup
				[{ count: 0 }], // hasCapacity: running count
				[agent], // launchContainer: agent lookup
				[workspace], // launchContainer: workspace lookup (llm keys)
				[workspace], // resolveLlmRoute -> resolveClaudeCredentialsWithFailover: workspace lookup
				// (no claude_oauth in settings, so OAuth resolution falls through to
				// the workspace anthropic api_key route)
				[], // launchContainer: integrations lookup
			]

			await manager.startSession(session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			expect(createArgs.env.ANTHROPIC_API_KEY).toBe('sk-ant-ws')
			expect(createArgs.env.ANTHROPIC_MODEL).toBe('claude-sonnet-5-5')
		})

		it('defaults ANTHROPIC_MODEL to Sonnet when the agent has no model preference', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				actionPrompt: 'Do the thing',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: { llm_keys: { anthropic: 'sk-ant-ws' } },
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [
				[session],
				[workspace],
				[{ count: 0 }],
				[agent],
				[workspace],
				[workspace],
				[],
			]

			await manager.startSession(session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			expect(createArgs.env.ANTHROPIC_API_KEY).toBe('sk-ant-ws')
			expect(createArgs.env.ANTHROPIC_MODEL).toBe('claude-sonnet-5-5')
		})

		it('forwards agent llmConfig.model as ANTHROPIC_MODEL on the Claude OAuth route', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				actionPrompt: 'Do the thing',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: { model: 'claude-sonnet-5-5' },
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const expiresAt = Date.now() + 60 * 60 * 1000
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: {
					llm_keys: { anthropic: 'sk-ant-ws' },
					claude_oauth: {
						encryptedAccessToken: 'oauth-access',
						encryptedRefreshToken: 'oauth-refresh',
						expiresAt,
						scopes: ['read'],
						subscriptionType: 'pro',
					},
				},
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [
				[session], // startSession: load session
				[workspace], // hasCapacity: workspace lookup
				[{ count: 0 }], // hasCapacity: running count
				[agent], // launchContainer: agent lookup
				[workspace], // launchContainer: workspace lookup (llm keys)
				[workspace], // resolveLlmRoute -> resolveClaudeCredentialsWithFailover: workspace lookup
				[], // launchContainer: integrations lookup
			]

			await manager.startSession(session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			expect(createArgs.env.CLAUDE_OAUTH_ACCESS_TOKEN).toBe('decrypted')
			expect(createArgs.env.ANTHROPIC_MODEL).toBe('claude-sonnet-5-5')
		})
	})
	describe('buildLaunchSpec()', () => {
		function buildTestAgent(actorId: string) {
			return {
				id: actorId,
				type: 'agent' as const,
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
		}

		function buildTestWorkspace(workspaceId: string) {
			return { id: workspaceId, enterpriseGranted: true, settings: LAUNCHABLE_WS_SETTINGS }
		}

		beforeEach(() => {
			vi.clearAllMocks()
		})

		it('injects MASKIN_TRIGGERING_EVENT_ID and stamps the triggering-event header when the session was dispatched from a comment', async () => {
			// Agent config carries a Maskin MCP entry so the header-stamper has
			// something to stamp — mirrors what session-manager gates on at
			// launch time.
			const agentToolsMcp = {
				maskin: {
					type: 'http',
					url: '${MASKIN_API_URL}/mcp',
					headers: {
						Authorization: 'Bearer ${MASKIN_API_KEY}',
						'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}',
					},
				},
			}
			const session = buildSession({
				status: 'pending',
				interactive: false,
				config: { source_comment_event_id: 7777 },
			})
			const agent = {
				...buildTestAgent(session.actorId),
				tools: { mcpServers: agentToolsMcp },
			}
			const workspace = buildTestWorkspace(session.workspaceId)

			mockResults.selectQueue = [[agent], [workspace], []]

			const spec = await manager.buildLaunchSpec(
				session as unknown as Parameters<typeof manager.buildLaunchSpec>[0],
			)

			expect(spec.env.MASKIN_TRIGGERING_EVENT_ID).toBe('7777')
			const stamped = JSON.parse(spec.env.AGENT_MCP_JSON as string)
			expect(stamped.mcpServers.maskin.headers['X-Maskin-Triggering-Event-Id']).toBe(
				'${MASKIN_TRIGGERING_EVENT_ID}',
			)
		})

		it('leaves MASKIN_TRIGGERING_EVENT_ID and the triggering header out on a non-comment-dispatched session', async () => {
			const agentToolsMcp = {
				maskin: {
					type: 'http',
					url: '${MASKIN_API_URL}/mcp',
					headers: {
						Authorization: 'Bearer ${MASKIN_API_KEY}',
						'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}',
					},
				},
			}
			const session = buildSession({
				status: 'pending',
				interactive: false,
				config: {},
			})
			const agent = {
				...buildTestAgent(session.actorId),
				tools: { mcpServers: agentToolsMcp },
			}
			const workspace = buildTestWorkspace(session.workspaceId)

			mockResults.selectQueue = [[agent], [workspace], []]

			const spec = await manager.buildLaunchSpec(
				session as unknown as Parameters<typeof manager.buildLaunchSpec>[0],
			)

			expect(spec.env).not.toHaveProperty('MASKIN_TRIGGERING_EVENT_ID')
			const stamped = JSON.parse(spec.env.AGENT_MCP_JSON as string)
			expect(stamped.mcpServers.maskin.headers).not.toHaveProperty('X-Maskin-Triggering-Event-Id')
		})

		it('puts WORK_ITEM_ID in the container env when the session carries an attempt, and leaves it out otherwise', async () => {
			const withItem = buildSession({
				status: 'pending',
				interactive: false,
				config: {},
				workItemId: '11111111-1111-4111-8111-111111111111',
			})
			mockResults.selectQueue = [
				[buildTestAgent(withItem.actorId)],
				[buildTestWorkspace(withItem.workspaceId)],
				[],
			]
			const specWith = await manager.buildLaunchSpec(
				withItem as unknown as Parameters<typeof manager.buildLaunchSpec>[0],
			)
			expect(specWith.env.WORK_ITEM_ID).toBe('11111111-1111-4111-8111-111111111111')

			const without = buildSession({ status: 'pending', interactive: false, config: {} })
			mockResults.selectQueue = [
				[buildTestAgent(without.actorId)],
				[buildTestWorkspace(without.workspaceId)],
				[],
			]
			const specWithout = await manager.buildLaunchSpec(
				without as unknown as Parameters<typeof manager.buildLaunchSpec>[0],
			)
			expect(specWithout.env).not.toHaveProperty('WORK_ITEM_ID')
		})
	})

	describe('buildLaunchSpec() — hidden saved keys', () => {
		// Fake values only, built at runtime so no token-shaped literal sits in the repo.
		const KEY_NAME = 'KEYCHAIN_BYO_APIKEY_FAKE'
		const NO_SITES_NAME = 'KEYCHAIN_BYO_APIKEY_NOSITES'
		const REAL = `fake-real-${'k'.repeat(24)}`
		const REAL_NO_SITES = `fake-nosites-${'n'.repeat(24)}`
		const agentToolsMcp = {
			vendor: {
				type: 'http',
				url: 'https://mcp.vendor.example.com/mcp',
				headers: { Authorization: `Bearer \${${KEY_NAME}}` },
			},
		}

		function stubKeychain() {
			vi.spyOn(
				manager as unknown as { buildKeychainEnv: (...a: unknown[]) => Promise<unknown> },
				'buildKeychainEnv',
			).mockImplementation(async (_session, meta) => {
				const m = meta as Map<string, unknown>
				m.set(KEY_NAME, {
					provider: 'custom',
					config: { allowed_sites: ['api.vendor.example.com'] },
				})
				m.set(NO_SITES_NAME, { provider: 'custom', config: {} })
				return { [KEY_NAME]: REAL, [NO_SITES_NAME]: REAL_NO_SITES }
			})
		}

		async function launch(existing?: ReturnType<typeof buildSession>) {
			const session =
				existing ?? buildSession({ status: 'pending', interactive: false, config: {} })
			mockResults.selectQueue = [
				[
					{
						id: session.actorId,
						type: 'agent' as const,
						systemPrompt: 'You are a helpful AI agent.',
						llmProvider: null,
						llmConfig: null,
						apiKey: 'ank_test_agent_key',
						tools: { mcpServers: agentToolsMcp },
					},
				],
				[
					{
						id: session.workspaceId,
						enterpriseGranted: true,
						settings: LAUNCHABLE_WS_SETTINGS,
					},
				],
				[],
			]
			return {
				session,
				spec: await manager.buildLaunchSpec(
					session as unknown as Parameters<typeof manager.buildLaunchSpec>[0],
				),
			}
		}

		afterEach(() => {
			// biome-ignore lint/performance/noDelete: assigning undefined coerces to the string "undefined" in Node.js
			delete process.env.FF_WORKSPACE_FEATURES
			_resetFeatureFlagConfig()
		})

		it('with the switch off, a launch is exactly as before: real keys in the env, no secrets', async () => {
			_resetFeatureFlagConfig()
			stubKeychain()
			const { spec } = await launch()
			expect(spec.secrets).toEqual([])
			expect(spec.env[KEY_NAME]).toBe(REAL)
			expect(spec.env[NO_SITES_NAME]).toBe(REAL_NO_SITES)
			// The tool server still names the key by its variable, which envsubst fills in the box.
			expect(spec.env.AGENT_MCP_JSON).toContain(`\${${KEY_NAME}}`)
		})

		it('with the switch on, a key with sites is a secret and no real value is left in the env', async () => {
			stubKeychain()
			_resetFeatureFlagConfig()
			const { session, spec: off } = await launch()
			// The switch is per workspace: turn it on for this session's workspace and launch again.
			process.env.FF_WORKSPACE_FEATURES = `${session.workspaceId}:hidden-saved-keys`
			_resetFeatureFlagConfig()
			const { spec: on } = await launch(session)
			expect(off.secrets).toEqual([])
			expect(on.secrets).toEqual([
				{ name: KEY_NAME, value: REAL, hosts: ['api.vendor.example.com'] },
			])
			expect(on.env).not.toHaveProperty(KEY_NAME)
			// Not in any env value either, the tool server config included.
			expect(JSON.stringify(on.env)).not.toContain(REAL)
			// A key with no sites keeps working as before.
			expect(on.env[NO_SITES_NAME]).toBe(REAL_NO_SITES)
			// The tool server config is unchanged: envsubst puts the stand-in in the file.
			expect(on.env.AGENT_MCP_JSON).toBe(off.env.AGENT_MCP_JSON)
		})

		it('with the switch on and an https Maskin address, the session key is a secret for that host only', async () => {
			stubKeychain()
			vi.stubEnv('MASKIN_BACKEND_URL', 'https://api.maskin.example.com')
			_resetFeatureFlagConfig()
			const { session, spec: off } = await launch()
			const realKey = off.env.MASKIN_API_KEY
			expect(realKey).toBeTruthy()
			process.env.FF_WORKSPACE_FEATURES = `${session.workspaceId}:hidden-saved-keys`
			_resetFeatureFlagConfig()
			const { spec: on } = await launch(session)
			try {
				const maskin = on.secrets?.find((x) => x.name === 'MASKIN_API_KEY')
				expect(maskin?.hosts).toEqual(['api.maskin.example.com'])
				expect(on.env).not.toHaveProperty('MASKIN_API_KEY')
				// The tool server config still names it by variable: envsubst writes the stand-in.
				expect(on.env.AGENT_MCP_JSON).toBe(off.env.AGENT_MCP_JSON)
				expect(JSON.stringify(on.env)).not.toContain(maskin?.value as string)
			} finally {
				vi.unstubAllEnvs()
			}
		})

		it('with the switch on and a plain-http Maskin address, the session key stays as it is today', async () => {
			stubKeychain()
			vi.stubEnv('MASKIN_BACKEND_URL', 'http://host.docker.internal:3000')
			_resetFeatureFlagConfig()
			const { session } = await launch()
			process.env.FF_WORKSPACE_FEATURES = `${session.workspaceId}:hidden-saved-keys`
			_resetFeatureFlagConfig()
			try {
				const { spec: on } = await launch(session)
				expect(on.env.MASKIN_API_KEY).toBeTruthy()
				expect(on.secrets?.map((x) => x.name)).not.toContain('MASKIN_API_KEY')
			} finally {
				vi.unstubAllEnvs()
			}
		})
	})

	describe('buildLaunchSpec() — actor tools.envFrom (AGENT_SECRET_ only)', () => {
		const FAKE_SECRET = 'fake-secret-value-for-test'
		const FAKE_DB_URL = 'postgres://fake-db-url-for-test'

		function launchWith(tools: unknown) {
			const session = buildSession({ status: 'pending', interactive: false, config: {} })
			const agent = {
				id: session.actorId,
				type: 'agent' as const,
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}
			mockResults.selectQueue = [[agent], [workspace], []]
			return manager.buildLaunchSpec(
				session as unknown as Parameters<typeof manager.buildLaunchSpec>[0],
			)
		}

		beforeEach(() => {
			vi.clearAllMocks()
			vi.stubEnv('AGENT_SECRET_X', FAKE_SECRET)
			vi.stubEnv('DATABASE_URL', FAKE_DB_URL)
			vi.stubEnv('AGENT_SECRET_UNSET', undefined as unknown as string)
		})

		afterEach(() => {
			vi.unstubAllEnvs()
		})

		it('copies a listed AGENT_SECRET_ name into the session env and leaves the header as a reference', async () => {
			const spec = await launchWith({
				envFrom: ['AGENT_SECRET_X'],
				mcpServers: {
					coolify: {
						type: 'http',
						url: 'https://example.test/mcp',
						headers: { Authorization: 'Bearer ${AGENT_SECRET_X}' },
					},
				},
			})

			expect(spec.env.AGENT_SECRET_X).toBe(FAKE_SECRET)
			// Expansion happens later, in-container (envsubst); the launch env keeps the reference.
			expect(spec.env.AGENT_MCP_JSON).toContain('${AGENT_SECRET_X}')
			expect(spec.env.AGENT_MCP_JSON).not.toContain(FAKE_SECRET)
		})

		it('never copies a listed name without the AGENT_SECRET_ prefix', async () => {
			const spec = await launchWith({ envFrom: ['DATABASE_URL', 'AGENT_SECRET_X'] })

			expect(spec.env).not.toHaveProperty('DATABASE_URL')
			expect(Object.values(spec.env)).not.toContain(FAKE_DB_URL)
			expect(spec.env.AGENT_SECRET_X).toBe(FAKE_SECRET)
		})

		it('skips an unset name with a log line naming it, never a value', async () => {
			const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
			const spec = await launchWith({ envFrom: ['AGENT_SECRET_UNSET', 'AGENT_SECRET_X'] })

			expect(spec.env).not.toHaveProperty('AGENT_SECRET_UNSET')
			const warnCalls = warnSpy.mock.calls
			const unsetCall = warnCalls.find(([msg]) => String(msg).includes('unset'))
			expect(unsetCall?.[1]).toMatchObject({ names: ['AGENT_SECRET_UNSET'] })
			expect(JSON.stringify(warnCalls)).not.toContain(FAKE_SECRET)
			warnSpy.mockRestore()
		})

		it('adds no AGENT_SECRET_ vars for an actor without envFrom', async () => {
			const spec = await launchWith(null)

			expect(Object.keys(spec.env).filter((k) => k.startsWith('AGENT_SECRET_'))).toEqual([])
		})
	})

	describe('buildLaunchSpec() — credential resolution timeout', () => {
		afterEach(() => {
			vi.useRealTimers()
		})

		it('rejects with the credential-resolution timeout when resolveLlmRoute never resolves, at the guard time', async () => {
			vi.useFakeTimers()
			const session = buildSession({ status: 'pending', interactive: false, config: {} })
			mockResults.selectQueue = [
				[
					{
						id: session.actorId,
						type: 'agent',
						systemPrompt: 'You are a helpful AI agent.',
						llmProvider: null,
						llmConfig: null,
						apiKey: 'ank_test_agent_key',
						tools: null,
					},
				], // buildLaunchSpec: agent lookup
				[
					{
						id: session.workspaceId,
						enterpriseGranted: false,
						settings: LAUNCHABLE_WS_SETTINGS,
					},
				], // buildLaunchSpec: workspace lookup
			]
			vi.mocked(resolveLlmRoute).mockImplementationOnce(() => new Promise(() => {}))

			const outcome = manager
				.buildLaunchSpec(session as unknown as Parameters<typeof manager.buildLaunchSpec>[0])
				.then(
					() => null,
					(err: unknown) => err,
				)
			let settled = false
			void outcome.then(() => {
				settled = true
			})

			await vi.advanceTimersByTimeAsync(CREDENTIAL_RESOLUTION_TIMEOUT_MS - 1)
			expect(settled).toBe(false)
			await vi.advanceTimersByTimeAsync(1)

			const err = await outcome
			expect(err).toBeInstanceOf(CredentialResolutionTimeoutError)
			expect((err as CredentialResolutionTimeoutError).toFailureReason().human_message).toMatch(
				/looking up the LLM credentials/i,
			)
		})
	})

	describe('buildLaunchSpec() — persists model_name + llm_route on maskin_plan dispatch', () => {
		// Foundational task for the session-cost accounting bet: every maskin_plan
		// session must land with `sessions.model_name` non-null (the OpenRouter
		// model that actually ran) and `sessions.config.llm_route = 'maskin_plan'`
		// so the follow-on local cost resolver has the fields it needs. Every other
		// route stamps `model_name` too (the model is a record, not a guess), while
		// Claude Code's own `total_cost_usd` stays the cost ground truth there.

		const savedEnv: Record<string, string | undefined> = {}
		const trackedEnvKeys = [
			'MASKIN_FALLBACK_OPENROUTER_KEY',
			'MASKIN_FALLBACK_BASE_URL',
			'MASKIN_FALLBACK_MODEL',
			'MASKIN_FALLBACK_SMALL_MODEL',
		] as const

		beforeEach(() => {
			vi.clearAllMocks()
			for (const key of trackedEnvKeys) {
				savedEnv[key] = process.env[key]
			}
			process.env.MASKIN_FALLBACK_OPENROUTER_KEY = 'sk-or-test'
			process.env.MASKIN_FALLBACK_BASE_URL = 'https://openrouter.ai/api'
			process.env.MASKIN_FALLBACK_MODEL = 'deepseek/deepseek-v4-flash'
		})
		afterEach(() => {
			for (const key of trackedEnvKeys) {
				if (savedEnv[key] === undefined) {
					delete process.env[key]
				} else {
					process.env[key] = savedEnv[key]
				}
			}
		})

		function testAgent(actorId: string) {
			return {
				id: actorId,
				type: 'agent' as const,
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
		}

		it('writes model_name = MASKIN_FALLBACK_MODEL and config.llm_route = "maskin_plan" for a pro-plan workspace with no BYO credentials', async () => {
			const session = buildSession({ status: 'pending', interactive: false, config: {} })
			const agent = testAgent(session.actorId)
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: false,
				billingOwnerId: null,
				settings: { billing: { plan: 'pro', hard_cap_usd_cents: 1000, period_start: 0 } },
			}

			mockResults.selectQueue = [
				[agent], // buildLaunchSpec: agent lookup
				[workspace], // buildLaunchSpec: workspace lookup
				[], // resolveLlmRoute -> checkPlanCap -> getWorkspacePlanUsdCentsUsage
				[], // buildLaunchSpec: integrations lookup (GitHub auto-inject)
			]

			await manager.buildLaunchSpec(
				session as unknown as Parameters<typeof manager.buildLaunchSpec>[0],
			)

			const routeUpdate = calls.updates.find(
				(u): u is { config?: { llm_route?: string }; modelName?: string } =>
					typeof u === 'object' &&
					u !== null &&
					'modelName' in u &&
					(u as { modelName?: unknown }).modelName === 'deepseek/deepseek-v4-flash',
			)
			expect(routeUpdate).toBeDefined()
			expect(routeUpdate?.modelName).toBe('deepseek/deepseek-v4-flash')
			expect(routeUpdate?.config?.llm_route).toBe('maskin_plan')
		})

		it('stamps model_name and model source on a non-maskin_plan route too', async () => {
			// A workspace-anthropic-key path resolves to LLM_ROUTE_API_KEY, not
			// maskin_plan. The model that will run is recorded on the session all the
			// same; its cost stays priced by Claude Code's `total_cost_usd`.
			const session = buildSession({ status: 'pending', interactive: false, config: {} })
			const agent = testAgent(session.actorId)
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				billingOwnerId: null,
				settings: { llm_keys: { anthropic: 'sk-ant-test-ws' } },
			}

			mockResults.selectQueue = [
				[agent], // buildLaunchSpec: agent lookup
				[workspace], // buildLaunchSpec: workspace lookup
				[workspace], // resolveLlmRoute -> resolveClaudeCredentialsWithFailover: workspace lookup
				[], // buildLaunchSpec: integrations lookup
			]

			await manager.buildLaunchSpec(
				session as unknown as Parameters<typeof manager.buildLaunchSpec>[0],
			)

			const routeUpdate = calls.updates.find(
				(
					u,
				): u is {
					config?: { llm_route?: string; llm_model_source?: string }
					modelName?: string
				} =>
					typeof u === 'object' &&
					u !== null &&
					'config' in u &&
					typeof (u as { config?: { llm_route?: unknown } }).config?.llm_route === 'string',
			)
			expect(routeUpdate?.config?.llm_route).toBe('workspace_api_key')
			// The agent names no model, so the tier default ran.
			expect(routeUpdate?.modelName).toBe('claude-sonnet-5-5')
			expect(routeUpdate?.config?.llm_model_source).toBe('tier')
		})

		it("stamps the trigger's model and source on a session's first launch", async () => {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				config: { requested_model: { model: 'claude-haiku-4-5-20251001', source: 'trigger' } },
			})
			const agent = testAgent(session.actorId)
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				billingOwnerId: null,
				settings: { llm_keys: { anthropic: 'sk-ant-test-ws' } },
			}
			mockResults.selectQueue = [[agent], [workspace], [workspace], []]

			await manager.buildLaunchSpec(
				session as unknown as Parameters<typeof manager.buildLaunchSpec>[0],
			)

			const routeUpdate = calls.updates.find(
				(u): u is { config?: { llm_model_source?: string }; modelName?: string } =>
					typeof u === 'object' &&
					u !== null &&
					'config' in u &&
					typeof (u as { config?: { llm_route?: unknown } }).config?.llm_route === 'string',
			)
			expect(routeUpdate?.modelName).toBe('claude-haiku-4-5-20251001')
			expect(routeUpdate?.config?.llm_model_source).toBe('trigger')
		})

		it('keeps a resumed session on its first model, whatever the trigger asks for now', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				config: {
					llm_route: 'maskin_plan',
					llm_model_source: 'trigger',
					requested_model: { model: 'claude-opus-5-5', source: 'trigger' },
				},
				modelName: 'deepseek/deepseek-v4-flash',
			})
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: false,
				billingOwnerId: null,
				settings: { billing: { plan: 'pro', hard_cap_usd_cents: 1000, period_start: 0 } },
			}
			mockResults.selectQueue = [[testAgent(session.actorId)], [workspace], [], []]

			const spec = await manager.buildLaunchSpec(
				session as unknown as Parameters<typeof manager.buildLaunchSpec>[0],
			)

			expect(spec.env.ANTHROPIC_MODEL).toBe('deepseek/deepseek-v4-flash[1m]')
		})

		it('keeps a resumed session on the model it started on, whatever the agent says now', async () => {
			// First launch stamped the funded default; the agent has since been set to
			// another funded-route model. The resume must not switch.
			const session = buildSession({
				status: 'pending',
				interactive: false,
				config: { llm_route: 'maskin_plan', llm_model_source: 'tier' },
				modelName: 'deepseek/deepseek-v4-flash',
			})
			const agent = {
				...testAgent(session.actorId),
				llmConfig: { model: 'claude-sonnet-5-5' },
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: false,
				billingOwnerId: null,
				settings: { billing: { plan: 'pro', hard_cap_usd_cents: 1000, period_start: 0 } },
			}

			mockResults.selectQueue = [[agent], [workspace], [], []]

			const spec = await manager.buildLaunchSpec(
				session as unknown as Parameters<typeof manager.buildLaunchSpec>[0],
			)

			expect(spec.env.ANTHROPIC_MODEL).toBe('deepseek/deepseek-v4-flash[1m]')
			for (const u of calls.updates) {
				if (typeof u === 'object' && u !== null && 'modelName' in u) {
					expect((u as { modelName?: unknown }).modelName).toBeUndefined()
				}
			}
		})
	})

	describe('session-start event — first-call size, once per launch', () => {
		type Internals = {
			holdLaunchStartEvent(sessionId: string, props: Record<string, unknown>): void
			observeFirstCallSize(sessionId: string, chunk: string): void
			clearActiveSession(sessionId: string): Promise<void>
			loadSessionRouteAndModel(
				sessionId: string,
			): Promise<{ route: string; modelName: string | null }>
		}

		const launchedAt = new Date('2026-11-19T10:00:00Z')
		const props = {
			workspaceId: 'ws-1',
			sessionId: 'sess-first-call',
			agentId: 'agent-1',
			agentName: 'Developer',
			systemPrompt: 'prompt',
			launchedAt,
		}
		const initLine = `${JSON.stringify({ type: 'system', subtype: 'init', tools: ['a', 'b', 'c'] })}\n`
		const assistantLine = `${JSON.stringify({
			type: 'assistant',
			message: {
				id: 'm1',
				usage: {
					input_tokens: 4,
					cache_creation_input_tokens: 1_000,
					cache_read_input_tokens: 58_000,
				},
			},
		})}\n`
		const resultLine = (cost: number) =>
			`${JSON.stringify({
				type: 'result',
				subtype: 'success',
				result: 'ok',
				total_cost_usd: cost,
				usage: { input_tokens: 4, output_tokens: 9 },
			})}\n`

		let internals: Internals

		beforeEach(() => {
			internals = manager as unknown as Internals
			vi.spyOn(internals, 'loadSessionRouteAndModel').mockResolvedValue({
				route: 'claude_oauth',
				modelName: null,
			})
		})

		it('sends one event at the first result, with the first-call size and the launch time', async () => {
			internals.holdLaunchStartEvent('sess-first-call', props)
			internals.observeFirstCallSize('sess-first-call', initLine + assistantLine)
			expect(mockTrackStartedWithPrompt).not.toHaveBeenCalled()

			internals.observeFirstCallSize('sess-first-call', resultLine(0.14))
			await vi.waitFor(() => expect(mockTrackStartedWithPrompt).toHaveBeenCalledTimes(1))
			expect(mockTrackStartedWithPrompt).toHaveBeenCalledWith({
				...props,
				firstCall: {
					toolCount: 3,
					firstCallInputTokens: 59_004,
					firstTurnCostUsd: 0.14,
					cacheHit: true,
				},
				startPrompt: null,
			})

			// Later turns and the teardown add nothing.
			internals.observeFirstCallSize('sess-first-call', resultLine(0.3))
			await internals.clearActiveSession('sess-first-call')
			expect(mockTrackStartedWithPrompt).toHaveBeenCalledTimes(1)
		})

		it('passes the start prompt size line from the launch output into the event', async () => {
			const sizeLine =
				'[system] start prompt size: persona_bytes=900 total_bytes=25000 learnings_bytes=20291 learnings_capped=true\n'
			internals.holdLaunchStartEvent('sess-first-call', props)
			internals.observeFirstCallSize(
				'sess-first-call',
				sizeLine + initLine + assistantLine + resultLine(0.14),
			)
			await vi.waitFor(() => expect(mockTrackStartedWithPrompt).toHaveBeenCalledTimes(1))
			expect(mockTrackStartedWithPrompt).toHaveBeenCalledWith(
				expect.objectContaining({
					startPrompt: {
						personaBytes: 900,
						totalBytes: 25_000,
						learningsBytes: 20_291,
						learningsCapped: true,
					},
				}),
			)
		})

		it('leaves the first-turn cost empty on maskin_plan with no priced model, never the CLI figure', async () => {
			vi.spyOn(internals, 'loadSessionRouteAndModel').mockResolvedValue({
				route: 'maskin_plan',
				modelName: null,
			})
			internals.holdLaunchStartEvent('sess-first-call', props)
			internals.observeFirstCallSize('sess-first-call', initLine + assistantLine + resultLine(0.14))
			await vi.waitFor(() => expect(mockTrackStartedWithPrompt).toHaveBeenCalledTimes(1))
			expect(mockTrackStartedWithPrompt).toHaveBeenCalledWith({
				...props,
				firstCall: {
					toolCount: 3,
					firstCallInputTokens: 59_004,
					firstTurnCostUsd: null,
					cacheHit: true,
				},
				startPrompt: null,
			})
		})

		it('leaves the first-turn cost empty on a custom endpoint with no recorded model', async () => {
			vi.spyOn(internals, 'loadSessionRouteAndModel').mockResolvedValue({
				route: 'workspace_custom',
				modelName: null,
			})
			internals.holdLaunchStartEvent('sess-first-call', props)
			internals.observeFirstCallSize('sess-first-call', initLine + assistantLine + resultLine(1.91))
			await vi.waitFor(() => expect(mockTrackStartedWithPrompt).toHaveBeenCalledTimes(1))
			expect(mockTrackStartedWithPrompt).toHaveBeenCalledWith(
				expect.objectContaining({ firstCall: expect.objectContaining({ firstTurnCostUsd: null }) }),
			)
		})

		it('sends the event once at teardown, without first-call fields, when no turn ran', async () => {
			internals.holdLaunchStartEvent('sess-first-call', props)
			internals.observeFirstCallSize('sess-first-call', initLine)

			await internals.clearActiveSession('sess-first-call')
			await internals.clearActiveSession('sess-first-call')

			expect(mockTrackStartedWithPrompt).toHaveBeenCalledTimes(1)
			expect(mockTrackStartedWithPrompt).toHaveBeenCalledWith({ ...props, startPrompt: null })
		})

		it('sends a launch that was never torn down before it holds the next one', () => {
			internals.holdLaunchStartEvent('sess-first-call', props)
			internals.holdLaunchStartEvent('sess-first-call', { ...props, launchedAt: new Date() })

			expect(mockTrackStartedWithPrompt).toHaveBeenCalledTimes(1)
			expect(mockTrackStartedWithPrompt).toHaveBeenCalledWith({ ...props, startPrompt: null })
		})
	})

	describe('MCP health report — per-session record and cap timer', () => {
		type Internals = {
			emitUnhealthyMcpWarningIfAny(sessionId: string, chunk: string): Promise<void>
			clearActiveSession(sessionId: string): Promise<void>
			mcpHealth: Map<string, { timer?: NodeJS.Timeout; resolved: boolean }>
			mcpExpected: Map<
				string,
				{ workspaceId: string; names: string[]; integrationByServer: Map<string, string> }
			>
		}

		const initChunk = (servers: Array<{ name: string; status: string }>) =>
			`${JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: servers })}\n`
		const toolUseChunk = (toolName: string) =>
			`${JSON.stringify({
				type: 'assistant',
				message: { content: [{ type: 'tool_use', id: 'toolu_1', name: toolName, input: {} }] },
			})}\n`

		let internals: Internals
		let logSpy: MockInstance<(sessionId: string, content: string) => Promise<void>>

		beforeEach(() => {
			internals = manager as unknown as Internals
			logSpy = vi.spyOn(manager, 'insertSystemLog').mockResolvedValue(undefined)
		})

		afterEach(() => {
			vi.useRealTimers()
		})

		it('clears the cap timer on teardown and emits nothing afterwards', async () => {
			vi.useFakeTimers()
			const sessionId = 'sess-mcp-teardown'
			await internals.emitUnhealthyMcpWarningIfAny(
				sessionId,
				initChunk([{ name: 'playwright', status: 'pending' }]),
			)
			expect(logSpy).toHaveBeenCalledTimes(1)
			expect(internals.mcpHealth.get(sessionId)?.timer).toBeDefined()
			expect(vi.getTimerCount()).toBe(1)

			await internals.clearActiveSession(sessionId)
			expect(internals.mcpHealth.has(sessionId)).toBe(false)
			expect(vi.getTimerCount()).toBe(0)

			await vi.advanceTimersByTimeAsync(300_000)
			expect(logSpy).toHaveBeenCalledTimes(1)
		})

		it('labels a server slow-unknown exactly once when nothing resolves it by the cap', async () => {
			vi.useFakeTimers()
			const sessionId = 'sess-mcp-cap'
			await internals.emitUnhealthyMcpWarningIfAny(
				sessionId,
				initChunk([{ name: 'playwright', status: 'pending' }]),
			)
			await vi.advanceTimersByTimeAsync(119_000)
			expect(logSpy).toHaveBeenCalledTimes(1)

			await vi.advanceTimersByTimeAsync(1_000)
			expect(logSpy).toHaveBeenCalledTimes(2)
			expect(logSpy.mock.calls[1]?.[1]).toContain('did not finish starting')
			expect(logSpy.mock.calls[1]?.[1]).toContain('not a confirmed failure')

			// A chunk after the cap neither re-opens the record nor emits again.
			await internals.emitUnhealthyMcpWarningIfAny(sessionId, toolUseChunk('mcp__playwright__x'))
			await vi.advanceTimersByTimeAsync(300_000)
			expect(logSpy).toHaveBeenCalledTimes(2)
		})

		it('emits the correction exactly once when a pending server shows tool use', async () => {
			vi.useFakeTimers()
			const sessionId = 'sess-mcp-correction'
			await internals.emitUnhealthyMcpWarningIfAny(
				sessionId,
				initChunk([{ name: 'playwright', status: 'pending' }]),
			)
			await internals.emitUnhealthyMcpWarningIfAny(
				sessionId,
				toolUseChunk('mcp__playwright__browser_navigate'),
			)
			await internals.emitUnhealthyMcpWarningIfAny(
				sessionId,
				toolUseChunk('mcp__playwright__browser_click'),
			)
			// A replayed init line cannot flip it back to pending.
			await internals.emitUnhealthyMcpWarningIfAny(
				sessionId,
				initChunk([{ name: 'playwright', status: 'pending' }]),
			)

			expect(logSpy).toHaveBeenCalledTimes(2)
			expect(logSpy.mock.calls[0]?.[1]).toContain('still starting')
			expect(logSpy.mock.calls[1]?.[1]).toContain('connected after starting')
			// Settled: the cap timer is gone and never fires a third line.
			expect(vi.getTimerCount()).toBe(0)
			await vi.advanceTimersByTimeAsync(300_000)
			expect(logSpy).toHaveBeenCalledTimes(2)
		})

		describe('a configured server the runtime never listed', () => {
			const workspaceId = 'ws-mcp-absent'
			const integrationId = 'int-calendar'

			beforeEach(() => {
				mockRecordToolServerOutcome.mockReset()
				mockRecordToolServerOutcome.mockResolvedValue(undefined)
			})

			function expect_(sessionId: string) {
				internals.mcpExpected.set(sessionId, {
					workspaceId,
					names: ['maskin', 'integration-google-calendar'],
					integrationByServer: new Map([['integration-google-calendar', integrationId]]),
				})
			}

			it('logs it as not started and stores the failure on its integration', async () => {
				const sessionId = 'sess-mcp-absent'
				expect_(sessionId)
				await internals.emitUnhealthyMcpWarningIfAny(
					sessionId,
					initChunk([{ name: 'maskin', status: 'connected' }]),
				)

				expect(logSpy).toHaveBeenCalledTimes(1)
				expect(logSpy.mock.calls[0]?.[1]).toBe(
					'MCP server did not start: integration-google-calendar. It was configured but the runtime never listed it, so its tools are unavailable in this session.',
				)
				expect(mockRecordToolServerOutcome).toHaveBeenCalledTimes(1)
				expect(mockRecordToolServerOutcome).toHaveBeenCalledWith(
					expect.anything(),
					{ integrationId, workspaceId },
					{ name: 'integration-google-calendar', state: 'absent' },
				)
			})

			it('stores a server the runtime listed as failed', async () => {
				const sessionId = 'sess-mcp-failed'
				expect_(sessionId)
				await internals.emitUnhealthyMcpWarningIfAny(
					sessionId,
					initChunk([
						{ name: 'maskin', status: 'connected' },
						{ name: 'integration-google-calendar', status: 'failed' },
					]),
				)

				expect(logSpy).toHaveBeenCalledTimes(1)
				expect(logSpy.mock.calls[0]?.[1]).toContain('did not connect: integration-google-calendar')
				expect(mockRecordToolServerOutcome).toHaveBeenCalledWith(
					expect.anything(),
					{ integrationId, workspaceId },
					{ name: 'integration-google-calendar', state: 'failed' },
				)
			})

			it('clears the stored failure when everything connected, and logs nothing', async () => {
				const sessionId = 'sess-mcp-clear'
				expect_(sessionId)
				await internals.emitUnhealthyMcpWarningIfAny(
					sessionId,
					initChunk([
						{ name: 'maskin', status: 'connected' },
						{ name: 'integration-google-calendar', status: 'connected' },
					]),
				)

				expect(logSpy).not.toHaveBeenCalled()
				expect(mockRecordToolServerOutcome).toHaveBeenCalledWith(
					expect.anything(),
					{ integrationId, workspaceId },
					{ name: 'integration-google-calendar', state: 'connected' },
				)
			})

			it('clears it when a pending server later shows tool use, and not before', async () => {
				vi.useFakeTimers()
				const sessionId = 'sess-mcp-pending-clear'
				expect_(sessionId)
				await internals.emitUnhealthyMcpWarningIfAny(
					sessionId,
					initChunk([
						{ name: 'maskin', status: 'connected' },
						{ name: 'integration-google-calendar', status: 'pending' },
					]),
				)
				expect(mockRecordToolServerOutcome).not.toHaveBeenCalled()

				await internals.emitUnhealthyMcpWarningIfAny(
					sessionId,
					toolUseChunk('mcp__integration-google-calendar__list_events'),
				)
				expect(mockRecordToolServerOutcome).toHaveBeenCalledTimes(1)
				expect(mockRecordToolServerOutcome).toHaveBeenCalledWith(
					expect.anything(),
					{ integrationId, workspaceId },
					{ name: 'integration-google-calendar', state: 'connected' },
				)
			})

			it('does not store a result for a server that has no integration', async () => {
				const sessionId = 'sess-mcp-no-integration'
				internals.mcpExpected.set(sessionId, {
					workspaceId,
					names: ['maskin', 'playwright'],
					integrationByServer: new Map(),
				})
				await internals.emitUnhealthyMcpWarningIfAny(
					sessionId,
					initChunk([{ name: 'maskin', status: 'connected' }]),
				)

				expect(logSpy).toHaveBeenCalledTimes(1)
				expect(logSpy.mock.calls[0]?.[1]).toContain('did not start: playwright')
				expect(mockRecordToolServerOutcome).not.toHaveBeenCalled()
			})

			it('keeps logging when storing the result fails', async () => {
				const sessionId = 'sess-mcp-store-fails'
				expect_(sessionId)
				mockRecordToolServerOutcome.mockRejectedValue(new Error('db down'))
				await internals.emitUnhealthyMcpWarningIfAny(
					sessionId,
					initChunk([{ name: 'maskin', status: 'connected' }]),
				)

				expect(logSpy).toHaveBeenCalledTimes(1)
			})

			it('forgets the configuration on teardown', async () => {
				const sessionId = 'sess-mcp-expected-teardown'
				expect_(sessionId)
				await internals.clearActiveSession(sessionId)
				expect(internals.mcpExpected.has(sessionId)).toBe(false)
			})
		})

		it('keeps the straddle buffer after emitting so a split line later in the window still parses', async () => {
			vi.useFakeTimers()
			const sessionId = 'sess-mcp-straddle'
			await internals.emitUnhealthyMcpWarningIfAny(
				sessionId,
				initChunk([{ name: 'playwright', status: 'pending' }]),
			)
			const line = toolUseChunk('mcp__playwright__browser_navigate')
			const cut = Math.floor(line.length / 2)
			await internals.emitUnhealthyMcpWarningIfAny(sessionId, line.slice(0, cut))
			expect(logSpy).toHaveBeenCalledTimes(1)
			await internals.emitUnhealthyMcpWarningIfAny(sessionId, line.slice(cut))
			expect(logSpy).toHaveBeenCalledTimes(2)
			expect(logSpy.mock.calls[1]?.[1]).toContain('connected after starting')
		})
	})

	describe('startSession() — GitHub installations', () => {
		const githubProviderConfig = {
			config: {
				name: 'github',
				mcp: {
					command: 'npx',
					args: ['-y', '@modelcontextprotocol/server-github'],
					envKey: 'GITHUB_TOKEN',
				},
			},
		}

		function setupLaunchMocks(opts: {
			session: ReturnType<typeof buildSession>
			workspace: { id: string; settings: Record<string, unknown> }
			agent: Record<string, unknown>
			integrationRows: ReturnType<typeof buildIntegration>[]
		}) {
			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})
			mockResults.selectQueue = [
				[opts.session], // startSession: load session
				[opts.workspace], // hasCapacity: workspace lookup
				[{ count: 0 }], // hasCapacity: running count
				[opts.agent], // launchContainer: agent lookup
				[opts.workspace], // launchContainer: workspace lookup (llm keys)
				[opts.workspace], // resolveLlmRoute -> resolveClaudeCredentialsWithFailover: workspace lookup
				opts.integrationRows, // launchContainer: integrations lookup
			]
		}

		function buildLaunchFixtures(integrationRows: ReturnType<typeof buildIntegration>[]) {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				actionPrompt: 'Do the thing',
				containerId: null,
			})
			return {
				session,
				workspace: {
					id: session.workspaceId,
					enterpriseGranted: true,
					settings: LAUNCHABLE_WS_SETTINGS,
				},
				agent: {
					id: session.actorId,
					type: 'agent',
					systemPrompt: 'You are a helpful AI agent.',
					llmProvider: null,
					llmConfig: null,
					apiKey: 'ank_test_agent_key',
					tools: null,
				},
				integrationRows,
			}
		}

		it('produces per-owner env vars and auto-injects MCP server entries for two GitHub installations', async () => {
			const wsId = randomUUID()
			const integrationA = buildIntegration({
				workspaceId: wsId,
				provider: 'github',
				externalId: 'install-aaa',
				config: { owner_login: 'sindre-ai' },
			})
			const integrationB = buildIntegration({
				workspaceId: wsId,
				provider: 'github',
				externalId: 'install-bbb',
				config: { owner_login: 'vaerksted-ai' },
			})
			const fixtures = buildLaunchFixtures([integrationA, integrationB])
			fixtures.session.workspaceId = wsId
			fixtures.workspace.id = wsId

			vi.mocked(getProvider).mockReturnValue(githubProviderConfig as never)
			mockGetValidToken
				.mockResolvedValueOnce('ghs_token_sindre_ai')
				.mockResolvedValueOnce('ghs_token_vaerksted_ai')

			setupLaunchMocks(fixtures)
			await manager.startSession(fixtures.session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}

			expect(createArgs.env.GITHUB_TOKEN_SINDRE_AI).toBe('ghs_token_sindre_ai')
			expect(createArgs.env.GITHUB_TOKEN_VAERKSTED_AI).toBe('ghs_token_vaerksted_ai')
			// bare GITHUB_TOKEN is aliased from the first installation
			expect(createArgs.env.GITHUB_TOKEN).toBe('ghs_token_sindre_ai')
			// GITHUB_INTEGRATION_ID tells agent-run.sh this session has GitHub, so it
			// wires the credential helper; it's also aliased from the first installation
			expect(createArgs.env.GITHUB_INTEGRATION_ID).toBe(integrationA.id)
			// the helper no longer reads this; an image built before that change still does
			expect(JSON.parse(createArgs.env.GITHUB_INTEGRATION_IDS as string)).toEqual({
				'sindre-ai': integrationA.id,
				'vaerksted-ai': integrationB.id,
			})
			// each installation gets its own auto-injected MCP server entry
			const mcpKeys = createArgs.env.MCP_SERVERS_JSON
				? Object.keys(
						(
							JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
								mcpServers: Record<string, unknown>
							}
						).mcpServers,
					)
				: []
			expect(mcpKeys.filter((k) => k.startsWith('github-'))).toHaveLength(2)
			expect(mcpKeys).toContain('github-sindre-ai')
			expect(mcpKeys).toContain('github-vaerksted-ai')
		})

		it('keeps every GitHub token out of the container when the proxy is on', async () => {
			const previousProxySetting = process.env.MASKIN_GITHUB_PROXY
			process.env.MASKIN_GITHUB_PROXY = '1'
			try {
				const wsId = randomUUID()
				const integrationA = buildIntegration({
					workspaceId: wsId,
					provider: 'github',
					externalId: 'install-aaa',
					config: { owner_login: 'sindre-ai' },
				})
				const integrationB = buildIntegration({
					workspaceId: wsId,
					provider: 'github',
					externalId: 'install-bbb',
					config: { owner_login: 'vaerksted-ai' },
				})
				const fixtures = buildLaunchFixtures([integrationA, integrationB])
				fixtures.session.workspaceId = wsId
				fixtures.workspace.id = wsId

				vi.mocked(getProvider).mockReturnValue(githubProviderConfig as never)
				mockGetValidToken
					.mockResolvedValueOnce('ghs_token_sindre_ai')
					.mockResolvedValueOnce('ghs_token_vaerksted_ai')

				setupLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)

				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}

				expect(createArgs.env.GITHUB_TOKEN).toBeUndefined()
				expect(createArgs.env.GITHUB_TOKEN_SINDRE_AI).toBeUndefined()
				expect(createArgs.env.GITHUB_TOKEN_VAERKSTED_AI).toBeUndefined()
				// No helper wiring, because the helper is what the proxy replaces.
				expect(createArgs.env.GITHUB_INTEGRATION_ID).toBeUndefined()
				expect(createArgs.env.MASKIN_GITHUB_PROXY_INSTALLS).toBe(
					'sindre-ai=47110 vaerksted-ai=47111',
				)

				const servers = (
					JSON.parse(createArgs.env.MCP_SERVERS_JSON as string) as {
						mcpServers: Record<string, { env?: Record<string, string> }>
					}
				).mcpServers
				expect(servers['github-sindre-ai']?.env).toEqual({
					GITHUB_HOST: 'http://127.0.0.1:47110',
					GITHUB_PERSONAL_ACCESS_TOKEN: 'maskin-github-proxy',
				})
				expect(servers['github-vaerksted-ai']?.env).toEqual({
					GITHUB_HOST: 'http://127.0.0.1:47111',
					GITHUB_PERSONAL_ACCESS_TOKEN: 'maskin-github-proxy',
				})
			} finally {
				process.env.MASKIN_GITHUB_PROXY = previousProxySetting ?? ''
			}
		})

		describe('auto-injected github-<owner> entries', () => {
			const officialSpec = {
				command: 'github-mcp-server',
				args: ['stdio', '--toolsets', 'context,repos,git,issues,pull_requests,actions,users'],
			}

			it('emits the shared official spec with the entry name and token env unchanged', async () => {
				const wsId = randomUUID()
				const fixtures = buildLaunchFixtures([
					buildIntegration({
						workspaceId: wsId,
						provider: 'github',
						externalId: 'install-aaa',
						config: { owner_login: 'Sindre-AI' },
					}),
				])
				fixtures.session.workspaceId = wsId
				fixtures.workspace.id = wsId
				vi.mocked(getProvider).mockReturnValue(githubProviderConfig as never)
				mockGetValidToken.mockResolvedValueOnce('ghs_token_sindre_ai')
				setupLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)
				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}
				const parsed = JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
					mcpServers: Record<string, unknown>
				}
				const entries = Object.entries(parsed.mcpServers).filter(([k]) => k.startsWith('github-'))
				expect(entries.map(([k]) => k)).toEqual(['github-sindre-ai'])
				expect(entries[0]?.[1]).toEqual({
					type: 'stdio',
					...officialSpec,
					env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghs_token_sindre_ai' },
				})
			})

			describe('MASKIN_GITHUB_MCP_REFRESH host switch', () => {
				const supervisedArgs = [
					'-c',
					'if [ -f /github-mcp-supervisor.cjs ]; then exec node /github-mcp-supervisor.cjs "$@"; fi; exec github-mcp-server "$@"',
					'github-mcp-server',
					...officialSpec.args,
				]

				afterEach(() => {
					vi.unstubAllEnvs()
				})

				async function launchTwoInstalls() {
					const wsId = randomUUID()
					const integrationA = buildIntegration({
						workspaceId: wsId,
						provider: 'github',
						externalId: 'install-aaa',
						config: { owner_login: 'sindre-ai' },
					})
					const integrationB = buildIntegration({
						workspaceId: wsId,
						provider: 'github',
						externalId: 'install-bbb',
						config: { owner_login: 'vaerksted-ai' },
					})
					const fixtures = buildLaunchFixtures([integrationA, integrationB])
					fixtures.session.workspaceId = wsId
					fixtures.workspace.id = wsId
					vi.mocked(getProvider).mockReturnValue(githubProviderConfig as never)
					mockGetValidToken
						.mockResolvedValueOnce('ghs_token_sindre_ai')
						.mockResolvedValueOnce('ghs_token_vaerksted_ai')
					setupLaunchMocks(fixtures)
					await manager.startSession(fixtures.session.id)
					const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
						env: Record<string, string>
					}
					const parsed = JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
						mcpServers: Record<string, unknown>
					}
					return { integrationA, integrationB, servers: parsed.mcpServers, fixtures }
				}

				it.each([
					['unset', undefined],
					['empty', ''],
					['"0"', '0'],
					['"false"', 'false'],
				])('keeps the entries byte-identical to today when the switch is %s', async (_, value) => {
					vi.stubEnv('MASKIN_GITHUB_MCP_REFRESH', value as unknown as string)
					const { servers } = await launchTwoInstalls()
					expect(JSON.stringify(servers['github-sindre-ai'])).toBe(
						JSON.stringify({
							type: 'stdio',
							command: officialSpec.command,
							args: officialSpec.args,
							env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghs_token_sindre_ai' },
						}),
					)
					expect(JSON.stringify(servers['github-vaerksted-ai'])).toBe(
						JSON.stringify({
							type: 'stdio',
							command: officialSpec.command,
							args: officialSpec.args,
							env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghs_token_vaerksted_ai' },
						}),
					)
				})

				it("runs each install's entry through the guarded supervisor with its own integration id", async () => {
					vi.stubEnv('MASKIN_GITHUB_MCP_REFRESH', '1')
					const { integrationA, integrationB, servers } = await launchTwoInstalls()
					expect(servers['github-sindre-ai']).toEqual({
						type: 'stdio',
						command: 'sh',
						args: supervisedArgs,
						env: {
							GITHUB_PERSONAL_ACCESS_TOKEN: 'ghs_token_sindre_ai',
							GITHUB_MCP_INTEGRATION_ID: integrationA.id,
							MASKIN_API_URL: '${MASKIN_API_URL}',
							MASKIN_API_KEY: '${MASKIN_API_KEY}',
							MASKIN_WORKSPACE_ID: '${MASKIN_WORKSPACE_ID}',
							MASKIN_SESSION_ID: '${SESSION_ID}',
						},
					})
					expect(servers['github-vaerksted-ai']).toEqual({
						type: 'stdio',
						command: 'sh',
						args: supervisedArgs,
						env: {
							GITHUB_PERSONAL_ACCESS_TOKEN: 'ghs_token_vaerksted_ai',
							GITHUB_MCP_INTEGRATION_ID: integrationB.id,
							MASKIN_API_URL: '${MASKIN_API_URL}',
							MASKIN_API_KEY: '${MASKIN_API_KEY}',
							MASKIN_WORKSPACE_ID: '${MASKIN_WORKSPACE_ID}',
							MASKIN_SESSION_ID: '${SESSION_ID}',
						},
					})
					// The agent's own key stays out of the session's MCP config.
					const serialized = JSON.stringify(servers)
					expect(serialized).not.toContain('ank_test_agent_key')
				})

				it('registers both installs with the log classifier unchanged when the switch is on', async () => {
					vi.stubEnv('MASKIN_GITHUB_MCP_REFRESH', '1')
					const { sessionGithubLogClassifier } = await import(
						'../../lib/integrations/providers/github/log-classifier'
					)
					const register = vi.spyOn(sessionGithubLogClassifier, 'registerSession')
					try {
						const { integrationA, integrationB, fixtures } = await launchTwoInstalls()
						// mcp__github-<owner>__ tool names resolve through ownerLoginLower, so the
						// mapping to each install is the same as with the switch off.
						expect(register).toHaveBeenCalledWith(fixtures.session.id, [
							expect.objectContaining({
								ownerLoginLower: 'sindre-ai',
								installationId: integrationA.externalId,
							}),
							expect.objectContaining({
								ownerLoginLower: 'vaerksted-ai',
								installationId: integrationB.externalId,
							}),
						])
					} finally {
						register.mockRestore()
					}
				})
			})
		})

		it('sets GITHUB_REPO alongside GITHUB_INTEGRATION_ID when a scoped bet carries metadata.repo', async () => {
			// End-to-end wiring for T8: the credential helper forwards `?repo=` only
			// when GITHUB_REPO is populated, so buildLaunchSpec must resolve and set
			// it in the same block that sets GITHUB_INTEGRATION_ID.
			const wsId = randomUUID()
			const integration = buildIntegration({
				workspaceId: wsId,
				provider: 'github',
				externalId: 'install-aaa',
				config: { owner_login: 'sindre-ai' },
			})
			const fixtures = buildLaunchFixtures([integration])
			fixtures.session.workspaceId = wsId
			fixtures.workspace.id = wsId

			const scopedBet = {
				id: randomUUID(),
				type: 'bet',
				metadata: { repo: 'sindre-ai/maskin' },
			}

			vi.mocked(getProvider).mockReturnValue(githubProviderConfig as never)
			mockGetValidToken.mockResolvedValueOnce('ghs_token_sindre_ai')

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})
			mockResults.selectQueue = [
				[fixtures.session],
				[fixtures.workspace],
				[{ count: 0 }],
				[fixtures.agent],
				[fixtures.workspace],
				[fixtures.workspace],
				fixtures.integrationRows,
				// buildExtensionMcpServers: no extensions in this workspace
				[],
				// buildKeychainEnv: no bring-your-own keys in this workspace
				[],
				// resolveGithubRepoSlug: activeSessionId lookup returns the bet directly
				[scopedBet],
				// resolveGithubRepoSlug: bet.metadata lookup by id
				[scopedBet],
			]
			await manager.startSession(fixtures.session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			expect(createArgs.env.GITHUB_INTEGRATION_ID).toBe(integration.id)
			expect(createArgs.env.GITHUB_REPO).toBe('sindre-ai/maskin')
		})

		it('leaves GITHUB_REPO unset when no scoped object or sandbox default resolves', async () => {
			const wsId = randomUUID()
			const integration = buildIntegration({
				workspaceId: wsId,
				provider: 'github',
				externalId: 'install-aaa',
				config: { owner_login: 'sindre-ai' },
			})
			const fixtures = buildLaunchFixtures([integration])
			fixtures.session.workspaceId = wsId
			fixtures.workspace.id = wsId

			vi.mocked(getProvider).mockReturnValue(githubProviderConfig as never)
			mockGetValidToken.mockResolvedValueOnce('ghs_token_sindre_ai')

			// Ensure no accidental sandbox default from the host environment leaks in.
			const originalEnv = process.env.GITHUB_REPO
			// biome-ignore lint/performance/noDelete: assigning undefined coerces to the string "undefined" in Node.js
			delete process.env.GITHUB_REPO
			try {
				setupLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)

				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}
				expect(createArgs.env.GITHUB_INTEGRATION_ID).toBe(integration.id)
				expect(createArgs.env.GITHUB_REPO).toBeUndefined()
			} finally {
				if (originalEnv === undefined) {
					// biome-ignore lint/performance/noDelete: assigning undefined coerces to the string "undefined" in Node.js
					delete process.env.GITHUB_REPO
				} else {
					process.env.GITHUB_REPO = originalEnv
				}
			}
		})

		it('lazily backfills owner_login and persists it when the row is missing it', async () => {
			const integration = buildIntegration({
				provider: 'github',
				externalId: 'install-needs-backfill',
				config: {},
			})
			const fixtures = buildLaunchFixtures([integration])

			vi.mocked(getProvider).mockReturnValue(githubProviderConfig as never)
			mockGetValidToken.mockResolvedValueOnce('ghs_token_acme')
			mockFetchInstallationOwnerLogin.mockResolvedValueOnce('acme-org')

			setupLaunchMocks(fixtures)
			await manager.startSession(fixtures.session.id)

			expect(mockFetchInstallationOwnerLogin).toHaveBeenCalledWith('install-needs-backfill')

			// Skip the session row's own `config` writes (buildLaunchSpec persists
			// the resolved llm_route and the run goal there) — the update under
			// test is the integration row's.
			const updateCall = calls.updates.find(
				(u): u is { config: { owner_login?: string } } =>
					typeof u === 'object' &&
					u !== null &&
					'config' in u &&
					'owner_login' in ((u as { config: Record<string, unknown> }).config ?? {}),
			) as { config: { owner_login?: string } } | undefined
			expect(updateCall?.config.owner_login).toBe('acme-org')

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			expect(createArgs.env.GITHUB_TOKEN_ACME_ORG).toBe('ghs_token_acme')
			expect(createArgs.env.GITHUB_TOKEN).toBe('ghs_token_acme')
			const mcpKeys = createArgs.env.MCP_SERVERS_JSON
				? Object.keys(
						(
							JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
								mcpServers: Record<string, unknown>
							}
						).mcpServers,
					)
				: []
			expect(mcpKeys.filter((k) => k.startsWith('github-'))).toHaveLength(1)
			expect(mcpKeys).toContain('github-acme-org')
		})

		it('skips the integration when owner_login backfill fails (does not kill the session)', async () => {
			const integration = buildIntegration({
				provider: 'github',
				externalId: 'install-broken',
				config: {},
			})
			const fixtures = buildLaunchFixtures([integration])

			vi.mocked(getProvider).mockReturnValue(githubProviderConfig as never)
			mockGetValidToken.mockResolvedValueOnce('ghs_token_unused')
			mockFetchInstallationOwnerLogin.mockRejectedValueOnce(new Error('GitHub 404'))

			setupLaunchMocks(fixtures)
			await manager.startSession(fixtures.session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			const githubKeys = Object.keys(createArgs.env).filter((k) => k.startsWith('GITHUB_TOKEN_'))
			expect(githubKeys).toEqual([])
			// Only the Maskin MCP server, which every session gets: no GitHub entry.
			expect(
				Object.keys(JSON.parse(createArgs.env.MCP_SERVERS_JSON ?? '{}').mcpServers ?? {}),
			).toEqual(['maskin'])
			expect(createArgs.env.GITHUB_INTEGRATION_ID).toBeUndefined()
		})

		describe('Slack auto-inject + xoxb- guard', () => {
			const slackProviderConfig = {
				config: {
					name: 'slack',
					mcp: {
						envKey: 'SLACK_BOT_TOKEN',
						autoInject: true,
						server: {
							type: 'http' as const,
							url: '${MASKIN_API_URL}/api/integrations/slack/mcp',
							headers: {
								Authorization: 'Bearer ${MASKIN_API_KEY}',
								'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}',
							},
						},
					},
				},
			}

			it('auto-injects the Slack MCP server but not SLACK_BOT_TOKEN when the agent config does not reference it', async () => {
				const integration = buildIntegration({ provider: 'slack', externalId: 'T-abc' })
				const fixtures = buildLaunchFixtures([integration])

				vi.mocked(getProvider).mockReturnValue(slackProviderConfig as never)
				mockGetValidToken.mockResolvedValueOnce('xoxb-real-bot-token')

				setupLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)

				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}

				// The server authenticates on MASKIN_API_KEY, so the container has no use for
				// the bot token unless the agent's own tools config asks for it.
				expect(createArgs.env.SLACK_BOT_TOKEN).toBeUndefined()
				expect(createArgs.env.MCP_SERVERS_JSON).toBeDefined()
				const parsed = JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
					mcpServers: Record<string, { type: string; url: string }>
				}
				expect(parsed.mcpServers['integration-slack']).toEqual({
					type: 'http',
					url: '${MASKIN_API_URL}/api/integrations/slack/mcp',
					headers: {
						Authorization: 'Bearer ${MASKIN_API_KEY}',
						'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}',
						'X-Maskin-Session-Id': '${SESSION_ID}',
					},
				})
			})

			it('refuses to inject when the stored Slack token is not a bot (xoxb-) token — guards against posting as a user', async () => {
				const integration = buildIntegration({ provider: 'slack', externalId: 'T-abc' })
				const fixtures = buildLaunchFixtures([integration])

				vi.mocked(getProvider).mockReturnValue(slackProviderConfig as never)
				// The stored credential is a user token — wrong scopes, do not inject
				mockGetValidToken.mockResolvedValueOnce('xoxp-user-token')

				setupLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)

				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}

				expect(createArgs.env.SLACK_BOT_TOKEN).toBeUndefined()
				const mcpKeys = createArgs.env.MCP_SERVERS_JSON
					? Object.keys(
							(
								JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
									mcpServers: Record<string, unknown>
								}
							).mcpServers,
						)
					: []
				expect(mcpKeys).not.toContain('integration-slack')
			})
		})

		describe('linkedin-unipile auto-inject — envKey-independent server', () => {
			// The linkedin-unipile provider's stored credential blob is `{ account_id }`
			// with no accessToken; tokenManager.getValidToken throws `has no access
			// token` on that shape. Because its auto-injected HTTP MCP server
			// authenticates on `${MASKIN_API_KEY}` and never references
			// `${LINKEDIN_UNIPILE_TOKEN}`, session-manager must still inject the
			// server without a resolved per-provider token. P3-F fix.
			const linkedinProviderConfig = {
				config: {
					name: 'linkedin-unipile',
					mcp: {
						envKey: 'LINKEDIN_UNIPILE_TOKEN',
						autoInject: true,
						server: {
							type: 'http' as const,
							url: '${MASKIN_API_URL}/api/integrations/linkedin-unipile/mcp',
							headers: {
								Authorization: 'Bearer ${MASKIN_API_KEY}',
								'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}',
							},
						},
					},
				},
			}

			it('auto-injects the linkedin-unipile MCP server even when getValidToken throws (no accessToken in credentials)', async () => {
				const integration = buildIntegration({
					provider: 'linkedin-unipile',
					externalId: 'unipile-acc-123',
				})
				const fixtures = buildLaunchFixtures([integration])

				vi.mocked(getProvider).mockReturnValue(linkedinProviderConfig as never)
				// token-manager.ts L89 throws exactly this when credentials.accessToken
				// is missing on a non-customAuth, non-api_key provider.
				mockGetValidToken.mockRejectedValueOnce(
					new Error(`Integration ${integration.id} has no access token`),
				)

				setupLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)

				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}

				// No per-provider token env var set — none exists to inject
				expect(createArgs.env.LINKEDIN_UNIPILE_TOKEN).toBeUndefined()

				// But the auto-injected MCP server IS present, because its Authorization
				// header uses ${MASKIN_API_KEY} not ${LINKEDIN_UNIPILE_TOKEN}
				expect(createArgs.env.MCP_SERVERS_JSON).toBeDefined()
				const parsed = JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
					mcpServers: Record<string, { type: string; url: string; headers: Record<string, string> }>
				}
				expect(parsed.mcpServers['integration-linkedin-unipile']).toEqual({
					type: 'http',
					url: '${MASKIN_API_URL}/api/integrations/linkedin-unipile/mcp',
					headers: {
						Authorization: 'Bearer ${MASKIN_API_KEY}',
						'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}',
						'X-Maskin-Session-Id': '${SESSION_ID}',
					},
				})
			})

			it('resolves the token when the server spec DOES reference the envKey (e.g. PostHog Bearer ${POSTHOG_TOKEN}) and skips on failure', async () => {
				// Regression guard: a provider whose server template consumes envKey
				// still needs the token — a failure to resolve must skip the server.
				const posthogProviderConfig = {
					config: {
						name: 'posthog',
						mcp: {
							envKey: 'POSTHOG_TOKEN',
							autoInject: true,
							server: {
								type: 'http' as const,
								url: 'https://mcp.posthog.com/mcp',
								headers: { Authorization: 'Bearer ${POSTHOG_TOKEN}' },
							},
						},
					},
				}
				const integration = buildIntegration({ provider: 'posthog' })
				const fixtures = buildLaunchFixtures([integration])

				vi.mocked(getProvider).mockReturnValue(posthogProviderConfig as never)
				mockGetValidToken.mockRejectedValueOnce(new Error('boom'))

				setupLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)

				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}

				expect(createArgs.env.POSTHOG_TOKEN).toBeUndefined()
				const mcpKeys = createArgs.env.MCP_SERVERS_JSON
					? Object.keys(
							(
								JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
									mcpServers: Record<string, unknown>
								}
							).mcpServers,
						)
					: []
				expect(mcpKeys).not.toContain('integration-posthog')
			})
		})

		describe('expose_to_agent_sessions switch (Resend-shaped auto-inject provider)', () => {
			const resendProviderConfig = {
				config: {
					name: 'resend',
					mcp: {
						envKey: 'RESEND_API_KEY',
						autoInject: true,
						server: {
							type: 'http' as const,
							url: 'https://mcp.resend.com/mcp',
							headers: { Authorization: 'Bearer ${RESEND_API_KEY}' },
						},
					},
				},
			}

			const mcpKeysOf = (env: Record<string, string>) =>
				env.MCP_SERVERS_JSON
					? Object.keys((JSON.parse(env.MCP_SERVERS_JSON) as { mcpServers: object }).mcpServers)
					: []

			it('injects neither RESEND_API_KEY nor the Resend MCP server when the switch is false', async () => {
				const integration = buildIntegration({
					provider: 'resend',
					config: { expose_to_agent_sessions: false },
				})
				const fixtures = buildLaunchFixtures([integration])

				vi.mocked(getProvider).mockReturnValue(resendProviderConfig as never)
				mockGetValidToken.mockResolvedValue('re_live_key')

				setupLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)

				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}
				expect(createArgs.env.RESEND_API_KEY).toBeUndefined()
				expect(mcpKeysOf(createArgs.env)).not.toContain('integration-resend')
				// The credential is never even read for the session
				expect(mockGetValidToken).not.toHaveBeenCalled()
			})

			it.each([
				['absent', {}],
				['true', { expose_to_agent_sessions: true }],
			])(
				'still attaches Resend through the gateway, token withheld, when the switch is %s',
				async (_label, config) => {
					const integration = buildIntegration({ provider: 'resend', config })
					const fixtures = buildLaunchFixtures([integration])

					vi.mocked(getProvider).mockReturnValue(resendProviderConfig as never)
					mockGetValidToken.mockResolvedValueOnce('re_live_key')

					setupLaunchMocks(fixtures)
					await manager.startSession(fixtures.session.id)

					const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
						env: Record<string, string>
					}
					// Resend goes through the gateway: the key stays on the server.
					expect(createArgs.env.RESEND_API_KEY).toBeUndefined()
					expect(JSON.stringify(createArgs.env)).not.toContain('re_live_key')
					expect(mcpKeysOf(createArgs.env)).toContain('integration-resend')
					expect(createArgs.env.MCP_SERVERS_JSON).toContain('/api/integrations/resend/gateway')
				},
			)
		})

		describe('several accounts of one gateway provider (Gmail)', () => {
			const gmailProviderConfig = {
				config: {
					name: 'gmail',
					mcp: {
						envKey: 'GMAIL_TOKEN',
						server: {
							type: 'http' as const,
							url: 'https://gmailmcp.googleapis.com/mcp/v1',
							headers: { Authorization: 'Bearer ${GMAIL_TOKEN}' },
						},
					},
				},
			}

			type Access = 'none' | 'read' | 'read_write'

			async function launchWithTwoAccounts(accessFirst: Access, accessSecond: Access) {
				const first = buildIntegration({
					provider: 'gmail',
					externalId: 'sebastian@meshfirm.com',
					createdAt: new Date('2026-01-01'),
				})
				const second = buildIntegration({
					provider: 'gmail',
					externalId: 'krumhausen@gmail.com',
					createdAt: new Date('2026-02-01'),
				})
				const fixtures = buildLaunchFixtures([first, second])
				vi.mocked(getProvider).mockReturnValue(gmailProviderConfig as never)
				mockGetValidToken.mockResolvedValue('ya29.gmail-token')
				const row = (integration: typeof first, access: Access) => ({
					integrationId: integration.id,
					provider: 'gmail',
					providerMode: 'registered',
					displayName: null,
					access,
					source: 'grant',
					chatCount: 0,
					defaultAgentAccess: 'none',
					status: 'active',
					createdBy: randomUUID(),
					exposed: true,
					gated: false,
					accountLabel: integration.externalId,
				})
				// Read twice by a launch: to stage the integration skills, then for the launch itself.
				vi.mocked(listAgentAccess).mockResolvedValue([
					row(first, accessFirst),
					row(second, accessSecond),
				] as never)

				setupLaunchMocks(fixtures)
				try {
					await manager.startSession(fixtures.session.id)
				} finally {
					vi.mocked(listAgentAccess).mockResolvedValue([])
				}

				const env = (
					mockContainerManager.create.mock.calls[0]?.[0] as { env: Record<string, string> }
				).env
				const servers = env.MCP_SERVERS_JSON
					? (
							JSON.parse(env.MCP_SERVERS_JSON) as {
								mcpServers: Record<string, { url?: string }>
							}
						).mcpServers
					: {}
				return { first, second, env, servers }
			}

			const gmailKeys = (servers: Record<string, unknown>) =>
				Object.keys(servers).filter((key) => key.startsWith('integration-gmail'))

			it('gives an agent with access to both accounts one server per account, named by address', async () => {
				const { first, second, servers } = await launchWithTwoAccounts('read', 'read')

				expect(gmailKeys(servers).sort()).toEqual([
					'integration-gmail-krumhausen-gmail-com',
					'integration-gmail-sebastian-meshfirm-com',
				])
				expect(servers['integration-gmail-sebastian-meshfirm-com']?.url).toBe(
					`\${MASKIN_API_URL}/api/integrations/gmail/gateway/${first.id}`,
				)
				expect(servers['integration-gmail-krumhausen-gmail-com']?.url).toBe(
					`\${MASKIN_API_URL}/api/integrations/gmail/gateway/${second.id}`,
				)
			})

			it('keeps the old key and the plain address for an agent that only has the first account', async () => {
				const { servers, env } = await launchWithTwoAccounts('read', 'none')

				expect(gmailKeys(servers)).toEqual(['integration-gmail'])
				expect(servers['integration-gmail']?.url).toBe(
					'${MASKIN_API_URL}/api/integrations/gmail/gateway',
				)
				// The token stays on the server.
				expect(JSON.stringify(env)).not.toContain('ya29.gmail-token')
			})

			it('keeps the old key but points it at the account the agent has, when that is not the first', async () => {
				const { second, servers } = await launchWithTwoAccounts('none', 'read_write')

				expect(gmailKeys(servers)).toEqual(['integration-gmail'])
				expect(servers['integration-gmail']?.url).toBe(
					`\${MASKIN_API_URL}/api/integrations/gmail/gateway/${second.id}`,
				)
			})

			it('attaches no Gmail server to an agent with no access to either account', async () => {
				const { servers } = await launchWithTwoAccounts('none', 'none')

				expect(gmailKeys(servers)).toEqual([])
			})
		})

		describe('integration tokens only reach agents that use them', () => {
			// Google Meet: autoInject false. Slack: autoInject true, server signs in
			// with MASKIN_API_KEY. PostHog: autoInject true, server signs in with the
			// integration token itself.
			const googleMeetProviderConfig = {
				config: {
					name: 'google-meet',
					mcp: {
						envKey: 'GOOGLE_MEET_TOKEN',
						autoInject: false,
						server: {
							type: 'http' as const,
							url: '${MASKIN_API_URL}/api/integrations/google-meet/mcp',
							headers: {
								Authorization: 'Bearer ${MASKIN_API_KEY}',
								'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}',
							},
						},
					},
				},
			}
			const slackProviderConfig = {
				config: {
					name: 'slack',
					mcp: {
						envKey: 'SLACK_BOT_TOKEN',
						autoInject: true,
						server: {
							type: 'http' as const,
							url: '${MASKIN_API_URL}/api/integrations/slack/mcp',
							headers: { Authorization: 'Bearer ${MASKIN_API_KEY}' },
						},
					},
				},
			}
			const posthogProviderConfig = {
				config: {
					name: 'posthog',
					mcp: {
						envKey: 'POSTHOG_TOKEN',
						autoInject: true,
						server: {
							type: 'http' as const,
							url: 'https://mcp.posthog.com/mcp',
							headers: { Authorization: 'Bearer ${POSTHOG_TOKEN}' },
						},
					},
				},
			}

			const mcpKeysOf = (env: Record<string, string>) =>
				env.MCP_SERVERS_JSON
					? Object.keys((JSON.parse(env.MCP_SERVERS_JSON) as { mcpServers: object }).mcpServers)
					: []

			async function launchEnv(opts: {
				provider: string
				providerConfig: unknown
				token: string
				agentTools?: Record<string, unknown> | null
				sessionMcps?: Array<Record<string, unknown>>
			}) {
				const integration = buildIntegration({ provider: opts.provider })
				const fixtures = buildLaunchFixtures([integration])
				fixtures.agent.tools = opts.agentTools ?? null
				if (opts.sessionMcps) {
					fixtures.session.config = {
						...(fixtures.session.config as Record<string, unknown>),
						mcps: opts.sessionMcps,
					}
				}
				vi.mocked(getProvider).mockReturnValue(opts.providerConfig as never)
				mockGetValidToken.mockResolvedValueOnce(opts.token)

				setupLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)

				return (mockContainerManager.create.mock.calls[0]?.[0] as { env: Record<string, string> })
					.env
			}

			it('attaches a granted integration without the agent referencing it, but gives it no token it does not use', async () => {
				const env = await launchEnv({
					provider: 'google-meet',
					providerConfig: googleMeetProviderConfig,
					token: 'meet-token-value',
					agentTools: {
						mcpServers: {
							maskin: {
								type: 'http',
								url: '${MASKIN_API_URL}/mcp',
								headers: { Authorization: '${MASKIN_API_KEY}' },
							},
						},
					},
				})
				expect(env.GOOGLE_MEET_TOKEN).toBeUndefined()
				// Granted by default (read), so the server is attached for the agent.
				expect(mcpKeysOf(env)).toContain('integration-google-meet')
			})

			it('gives an agent whose own tools config references the token that token', async () => {
				const env = await launchEnv({
					provider: 'google-meet',
					providerConfig: googleMeetProviderConfig,
					token: 'meet-token-value',
					agentTools: {
						mcpServers: {
							'google-meet': {
								type: 'http',
								url: 'https://meet.example.test/mcp',
								headers: { Authorization: 'Bearer ${GOOGLE_MEET_TOKEN}' },
							},
						},
					},
				})
				expect(env.GOOGLE_MEET_TOKEN).toBe('meet-token-value')
			})

			it('reads a reference in a stdio server env block and ignores malformed entries', async () => {
				const env = await launchEnv({
					provider: 'google-meet',
					providerConfig: googleMeetProviderConfig,
					token: 'meet-token-value',
					agentTools: {
						mcpServers: {
							broken: null,
							bare: {},
							stdio: {
								command: 'npx',
								env: { MEET_ACCESS_TOKEN: '${GOOGLE_MEET_TOKEN}' },
							},
						},
					},
				})
				expect(env.GOOGLE_MEET_TOKEN).toBe('meet-token-value')
			})

			it('gives a session whose own MCP list references the token that token', async () => {
				const env = await launchEnv({
					provider: 'google-meet',
					providerConfig: googleMeetProviderConfig,
					token: 'meet-token-value',
					sessionMcps: [
						{
							type: 'http',
							url: 'https://meet.example.test/mcp',
							headers: { Authorization: 'Bearer ${GOOGLE_MEET_TOKEN}' },
						},
					],
				})
				expect(env.GOOGLE_MEET_TOKEN).toBe('meet-token-value')
			})

			it('keeps the auto-injected server for every agent but leaves the token out when the server signs in without it (Slack)', async () => {
				const env = await launchEnv({
					provider: 'slack',
					providerConfig: slackProviderConfig,
					token: 'xoxb-real-bot-token',
				})
				expect(env.SLACK_BOT_TOKEN).toBeUndefined()
				expect(mcpKeysOf(env)).toContain('integration-slack')
			})

			it('still gives the token to an agent that references it on an auto-inject provider (Slack)', async () => {
				const env = await launchEnv({
					provider: 'slack',
					providerConfig: slackProviderConfig,
					token: 'xoxb-real-bot-token',
					agentTools: {
						mcpServers: {
							slack: {
								type: 'stdio',
								command: 'npx',
								args: ['-y', '@modelcontextprotocol/server-slack'],
								env: { SLACK_BOT_TOKEN: '${SLACK_BOT_TOKEN}' },
							},
						},
					},
				})
				expect(env.SLACK_BOT_TOKEN).toBe('xoxb-real-bot-token')
				expect(mcpKeysOf(env)).toContain('integration-slack')
			})

			it('serves an auto-injected hosted server through the gateway and keeps its token out of the container (PostHog)', async () => {
				const env = await launchEnv({
					provider: 'posthog',
					providerConfig: posthogProviderConfig,
					token: 'phx_token_value',
				})
				// The agent signs in to Maskin; the provider token stays on the server.
				expect(env.POSTHOG_TOKEN).toBeUndefined()
				expect(JSON.stringify(env)).not.toContain('phx_token_value')
				expect(mcpKeysOf(env)).toContain('integration-posthog')
				expect(env.MCP_SERVERS_JSON).toContain('/api/integrations/posthog/gateway')
			})

			it('does not put the token in the container for an unreferencing agent but still uses it for the preflight Slack alert', async () => {
				const slackIntegration = buildIntegration({ provider: 'slack', externalId: 'T-alert' })
				const fixtures = buildLaunchFixtures([slackIntegration])
				fixtures.agent.tools = {
					mcpServers: {
						github: {
							type: 'stdio',
							command: 'npx',
							args: ['-y', '@modelcontextprotocol/server-github'],
							env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_broken' },
						},
					},
				}
				vi.mocked(getProvider).mockReturnValue(slackProviderConfig as never)
				mockGetValidToken.mockResolvedValueOnce('xoxb-alert-bot-token')

				const slackAuth: string[] = []
				vi.stubGlobal(
					'fetch',
					vi.fn(async (url: string | URL, init?: RequestInit) => {
						const u = url.toString()
						if (u === 'https://api.github.com/user') return new Response('bad', { status: 401 })
						if (u === 'https://slack.com/api/chat.postMessage') {
							slackAuth.push(String((init?.headers as Record<string, string>)?.Authorization))
							return new Response(JSON.stringify({ ok: true }), {
								status: 200,
								headers: { 'content-type': 'application/json' },
							})
						}
						throw new Error(`unexpected fetch: ${u}`)
					}),
				)

				setupLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)

				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}
				expect(createArgs.env.SLACK_BOT_TOKEN).toBeUndefined()
				expect(slackAuth).toEqual(['Bearer xoxb-alert-bot-token'])
			})
		})

		it('passes AGENT_MCP_JSON and GITHUB_TOKEN_* together so envsubst can resolve the token reference', async () => {
			const integration = buildIntegration({
				provider: 'github',
				externalId: 'install-aaa',
				config: { owner_login: 'sindre-ai' },
			})
			const fixtures = buildLaunchFixtures([integration])
			// Agent has opted into the GitHub MCP server for this org
			fixtures.agent.tools = {
				mcpServers: {
					'github-sindre-ai': {
						type: 'stdio',
						command: 'npx',
						args: ['-y', '@modelcontextprotocol/server-github'],
						env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN_SINDRE_AI}' },
					},
				},
			}

			vi.mocked(getProvider).mockReturnValue(githubProviderConfig as never)
			mockGetValidToken.mockResolvedValueOnce('ghs_real_token')

			setupLaunchMocks(fixtures)
			await manager.startSession(fixtures.session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}

			// Token env var is present for envsubst to substitute into the MCP config
			expect(createArgs.env.GITHUB_TOKEN_SINDRE_AI).toBe('ghs_real_token')

			// AGENT_MCP_JSON carries the MCP config with the placeholder intact —
			// the container entrypoint runs envsubst to resolve it at startup
			expect(createArgs.env.AGENT_MCP_JSON).toBeDefined()
			const agentMcp = JSON.parse(createArgs.env.AGENT_MCP_JSON) as {
				mcpServers: Record<string, { env: Record<string, string> }>
			}
			expect(agentMcp.mcpServers['github-sindre-ai']).toBeDefined()
			expect(agentMcp.mcpServers['github-sindre-ai'].env.GITHUB_PERSONAL_ACCESS_TOKEN).toBe(
				'${GITHUB_TOKEN_SINDRE_AI}',
			)
		})
	})

	describe('startSession() — GitHub preflight', () => {
		const githubProviderConfig = {
			config: {
				name: 'github',
				mcp: {
					command: 'npx',
					args: ['-y', '@modelcontextprotocol/server-github'],
					envKey: 'GITHUB_TOKEN',
				},
			},
		}
		const slackProviderConfig = {
			config: {
				name: 'slack',
				mcp: {
					envKey: 'SLACK_BOT_TOKEN',
				},
			},
		}

		function launchFixtures(opts: {
			integrationRows: ReturnType<typeof buildIntegration>[]
			agentTools?: Record<string, unknown> | null
		}) {
			const session = buildSession({
				status: 'pending',
				interactive: false,
				actionPrompt: 'Do the thing',
				containerId: null,
			})
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}
			const agent = {
				id: session.actorId,
				type: 'agent' as const,
				systemPrompt: 'You are a helpful AI agent.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: opts.agentTools ?? null,
			}
			return { session, workspace, agent, integrationRows: opts.integrationRows }
		}

		function loadLaunchMocks(fixtures: ReturnType<typeof launchFixtures>) {
			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})
			mockResults.selectQueue = [
				[fixtures.session],
				[fixtures.workspace],
				[{ count: 0 }],
				[fixtures.agent],
				[fixtures.workspace],
				[fixtures.workspace],
				fixtures.integrationRows,
			]
		}

		function jsonRes(body: unknown, status = 200): Response {
			return new Response(JSON.stringify(body), {
				status,
				headers: { 'content-type': 'application/json' },
			})
		}

		it('drops a broken github identity from AGENT_MCP_JSON and posts one Slack alert to C075JBZ65RT', async () => {
			const slackIntegration = buildIntegration({ provider: 'slack', externalId: 'T-preflight' })
			const fixtures = launchFixtures({
				integrationRows: [slackIntegration],
				agentTools: {
					mcpServers: {
						github: {
							type: 'stdio',
							command: 'npx',
							args: ['-y', '@modelcontextprotocol/server-github'],
							env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_ok' },
						},
						github_approver: {
							type: 'stdio',
							command: 'npx',
							args: ['-y', '@modelcontextprotocol/server-github'],
							env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_broken' },
						},
					},
				},
			})

			vi.mocked(getProvider).mockReturnValue(slackProviderConfig as never)
			mockGetValidToken.mockResolvedValueOnce('xoxb-preflight-bot-token')

			const fetchCalls: Array<{ url: string; body?: unknown }> = []
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string | URL, init?: RequestInit) => {
					const u = url.toString()
					fetchCalls.push({
						url: u,
						body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
					})
					if (u === 'https://api.github.com/user') {
						// Route the /user probe by Authorization header — the approver
						// token gets a 401, the primary succeeds.
						const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
						if (auth === 'Bearer ghp_broken')
							return new Response('bad creds ghp_broken', { status: 401 })
						return jsonRes({ login: 'octocat' })
					}
					if (u.startsWith('https://api.github.com/repos/'))
						return jsonRes({ permissions: { push: true } })
					if (u === 'https://slack.com/api/chat.postMessage') return jsonRes({ ok: true })
					throw new Error(`unexpected fetch: ${u}`)
				}),
			)

			loadLaunchMocks(fixtures)
			await manager.startSession(fixtures.session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			const agentMcp = JSON.parse(createArgs.env.AGENT_MCP_JSON) as {
				mcpServers: Record<string, unknown>
			}
			// Broken identity gated: agent literally cannot call mcp__github_approver__*
			expect(Object.keys(agentMcp.mcpServers)).toContain('github')
			expect(Object.keys(agentMcp.mcpServers)).not.toContain('github_approver')

			const slackPosts = fetchCalls.filter(
				(c) => c.url === 'https://slack.com/api/chat.postMessage',
			)
			expect(slackPosts).toHaveLength(1)
			const slackBody = slackPosts[0]?.body as { channel: string; text: string }
			expect(slackBody.channel).toBe('C075JBZ65RT')
			expect(slackBody.text).toContain('github_approver')
			expect(slackBody.text).toContain('401-unauth')
			expect(slackBody.text).not.toContain('ghp_broken')
		})

		it('missing token short-circuits to missing-token and never hits the anonymous rate-limit bucket', async () => {
			const slackIntegration = buildIntegration({ provider: 'slack', externalId: 'T-missing' })
			const fixtures = launchFixtures({
				integrationRows: [slackIntegration],
				agentTools: {
					mcpServers: {
						github_approver: {
							type: 'stdio',
							command: 'npx',
							args: ['-y', '@modelcontextprotocol/server-github'],
							env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN_APPROVER}' },
						},
					},
				},
			})

			vi.mocked(getProvider).mockReturnValue(slackProviderConfig as never)
			mockGetValidToken.mockResolvedValueOnce('xoxb-bot-token')

			const fetchCalls: string[] = []
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string | URL, init?: RequestInit) => {
					const u = url.toString()
					fetchCalls.push(u)
					if (u === 'https://slack.com/api/chat.postMessage')
						return jsonRes({ ok: true, body: init?.body })
					throw new Error(`missing-token path must not hit ${u}`)
				}),
			)

			loadLaunchMocks(fixtures)
			await manager.startSession(fixtures.session.id)

			expect(fetchCalls).not.toContain('https://api.github.com/user')
			expect(fetchCalls).toContain('https://slack.com/api/chat.postMessage')

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			const agentMcp = JSON.parse(createArgs.env.AGENT_MCP_JSON) as {
				mcpServers: Record<string, unknown>
			}
			expect(agentMcp.mcpServers).toEqual({})
		})

		it('leaves the MCP config untouched and posts no Slack alert when every identity is healthy', async () => {
			const wsId = randomUUID()
			const integration = buildIntegration({
				workspaceId: wsId,
				provider: 'github',
				externalId: 'install-healthy',
				config: { owner_login: 'sindre-ai' },
			})
			const fixtures = launchFixtures({ integrationRows: [integration] })
			fixtures.session.workspaceId = wsId
			fixtures.workspace.id = wsId

			vi.mocked(getProvider).mockReturnValue(githubProviderConfig as never)
			mockGetValidToken.mockResolvedValueOnce('ghs_healthy_token')

			// Rely on the outer describe's default fetch stub (healthy + no Slack call
			// expected because nothing failed).
			loadLaunchMocks(fixtures)
			await manager.startSession(fixtures.session.id)

			const fetchMock = vi.mocked(fetch)
			const calledUrls = fetchMock.mock.calls.map((args) => args[0]?.toString() ?? '')
			expect(calledUrls).not.toContain('https://slack.com/api/chat.postMessage')

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			const mcp = JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
				mcpServers: Record<string, unknown>
			}
			expect(mcp.mcpServers['github-sindre-ai']).toBeDefined()
		})

		it('probes the session’s resolved target repo directly instead of /installation/repositories once GITHUB_REPO is known', async () => {
			const wsId = randomUUID()
			const integration = buildIntegration({
				workspaceId: wsId,
				provider: 'github',
				externalId: 'install-healthy',
				config: { owner_login: 'sindre-ai' },
			})
			const fixtures = launchFixtures({ integrationRows: [integration] })
			fixtures.session.workspaceId = wsId
			fixtures.workspace.id = wsId

			vi.mocked(getProvider).mockReturnValue(githubProviderConfig as never)
			mockGetValidToken.mockResolvedValueOnce('ghs_healthy_token')

			const originalEnv = process.env.GITHUB_REPO
			process.env.GITHUB_REPO = 'sindre-ai/maskin'
			try {
				loadLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)

				const fetchMock = vi.mocked(fetch)
				const calledUrls = fetchMock.mock.calls.map((args) => args[0]?.toString() ?? '')
				expect(calledUrls).toContain('https://api.github.com/repos/sindre-ai/maskin/git/blobs')
				expect(calledUrls).not.toContain(
					'https://api.github.com/installation/repositories?per_page=1',
				)

				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}
				const mcp = JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
					mcpServers: Record<string, unknown>
				}
				expect(mcp.mcpServers['github-sindre-ai']).toBeDefined()
			} finally {
				if (originalEnv === undefined) {
					// biome-ignore lint/performance/noDelete: assigning undefined coerces to the string "undefined" in Node.js
					delete process.env.GITHUB_REPO
				} else {
					process.env.GITHUB_REPO = originalEnv
				}
			}
		})

		it('attributes a write-scope failure to the correct installation when two orgs are connected', async () => {
			const wsId = randomUUID()
			const healthyIntegration = buildIntegration({
				workspaceId: wsId,
				provider: 'github',
				externalId: 'install-healthy-org',
				config: { owner_login: 'sindre-ai' },
			})
			const brokenIntegration = buildIntegration({
				workspaceId: wsId,
				provider: 'github',
				externalId: 'install-broken-org',
				config: { owner_login: 'vaerksted-ai' },
			})
			const slackIntegration = buildIntegration({
				workspaceId: wsId,
				provider: 'slack',
				externalId: 'T-multi-install',
			})
			const fixtures = launchFixtures({
				integrationRows: [healthyIntegration, brokenIntegration, slackIntegration],
			})
			fixtures.session.workspaceId = wsId
			fixtures.workspace.id = wsId

			vi.mocked(getProvider).mockImplementation(
				(provider: string) =>
					(provider === 'slack' ? slackProviderConfig : githubProviderConfig) as never,
			)
			mockGetValidToken
				.mockResolvedValueOnce('ghs_token_sindre_ai')
				.mockResolvedValueOnce('ghs_token_vaerksted_ai')
				.mockResolvedValueOnce('xoxb-multi-install-bot')

			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string | URL, init?: RequestInit) => {
					const u = url.toString()
					const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
					if (u === 'https://api.github.com/installation/repositories?per_page=1') {
						if (auth === 'Bearer ghs_token_vaerksted_ai')
							return jsonRes({ repositories: [{ full_name: 'vaerksted-ai/x' }] })
						return jsonRes({ repositories: [{ full_name: 'sindre-ai/maskin' }] })
					}
					if (u === 'https://api.github.com/repos/sindre-ai/maskin/git/blobs')
						return jsonRes({ sha: 'abc123' }, 201)
					if (u === 'https://api.github.com/repos/vaerksted-ai/x/git/blobs')
						return new Response('Resource not accessible by integration', { status: 403 })
					if (u === 'https://slack.com/api/chat.postMessage') return jsonRes({ ok: true })
					throw new Error(`unexpected fetch: ${u}`)
				}),
			)

			loadLaunchMocks(fixtures)
			await manager.startSession(fixtures.session.id)

			const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
				env: Record<string, string>
			}
			const mcp = JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
				mcpServers: Record<string, unknown>
			}
			// The failing org's identity is gated; the healthy org's identity is untouched.
			expect(mcp.mcpServers['github-sindre-ai']).toBeDefined()
			expect(mcp.mcpServers['github-vaerksted-ai']).toBeUndefined()

			const fetchMock = vi.mocked(fetch)
			const slackPost = fetchMock.mock.calls.find(
				(args) => args[0]?.toString() === 'https://slack.com/api/chat.postMessage',
			)
			const slackBody = JSON.parse((slackPost?.[1]?.body as string) ?? '{}') as { text: string }
			// Names the broken org's installation, not the healthy org's.
			expect(slackBody.text).toContain(brokenIntegration.externalId)
			expect(slackBody.text).not.toContain(healthyIntegration.externalId)
			expect(slackBody.text).toContain('github-vaerksted-ai')
		})

		it('still probes both owners and gates the failing one when the entries run through the supervisor', async () => {
			vi.stubEnv('MASKIN_GITHUB_MCP_REFRESH', '1')
			try {
				const wsId = randomUUID()
				const healthyIntegration = buildIntegration({
					workspaceId: wsId,
					provider: 'github',
					externalId: 'install-healthy-org',
					config: { owner_login: 'sindre-ai' },
				})
				const brokenIntegration = buildIntegration({
					workspaceId: wsId,
					provider: 'github',
					externalId: 'install-broken-org',
					config: { owner_login: 'vaerksted-ai' },
				})
				const slackIntegration = buildIntegration({
					workspaceId: wsId,
					provider: 'slack',
					externalId: 'T-supervised',
				})
				const fixtures = launchFixtures({
					integrationRows: [healthyIntegration, brokenIntegration, slackIntegration],
				})
				fixtures.session.workspaceId = wsId
				fixtures.workspace.id = wsId

				vi.mocked(getProvider).mockImplementation(
					(provider: string) =>
						(provider === 'slack' ? slackProviderConfig : githubProviderConfig) as never,
				)
				mockGetValidToken
					.mockResolvedValueOnce('ghs_token_sindre_ai')
					.mockResolvedValueOnce('ghs_token_vaerksted_ai')
					.mockResolvedValueOnce('xoxb-supervised-bot')

				const probedTokens = new Set<string>()
				vi.stubGlobal(
					'fetch',
					vi.fn(async (url: string | URL, init?: RequestInit) => {
						const u = url.toString()
						const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
						if (u === 'https://api.github.com/installation/repositories?per_page=1') {
							if (auth) probedTokens.add(auth)
							if (auth === 'Bearer ghs_token_vaerksted_ai')
								return jsonRes({ repositories: [{ full_name: 'vaerksted-ai/x' }] })
							return jsonRes({ repositories: [{ full_name: 'sindre-ai/maskin' }] })
						}
						if (u === 'https://api.github.com/repos/sindre-ai/maskin/git/blobs')
							return jsonRes({ sha: 'abc123' }, 201)
						if (u === 'https://api.github.com/repos/vaerksted-ai/x/git/blobs')
							return new Response('Resource not accessible by integration', { status: 403 })
						if (u === 'https://slack.com/api/chat.postMessage') return jsonRes({ ok: true })
						throw new Error(`unexpected fetch: ${u}`)
					}),
				)

				loadLaunchMocks(fixtures)
				await manager.startSession(fixtures.session.id)

				// Preflight read the launch token from both supervised entries.
				expect(probedTokens).toEqual(
					new Set(['Bearer ghs_token_sindre_ai', 'Bearer ghs_token_vaerksted_ai']),
				)
				const createArgs = mockContainerManager.create.mock.calls[0]?.[0] as {
					env: Record<string, string>
				}
				const mcp = JSON.parse(createArgs.env.MCP_SERVERS_JSON) as {
					mcpServers: Record<string, { command?: string; env?: Record<string, string> }>
				}
				expect(mcp.mcpServers['github-sindre-ai']?.command).toBe('sh')
				expect(mcp.mcpServers['github-sindre-ai']?.env?.GITHUB_MCP_INTEGRATION_ID).toBe(
					healthyIntegration.id,
				)
				expect(mcp.mcpServers['github-vaerksted-ai']).toBeUndefined()

				const fetchMock = vi.mocked(fetch)
				const slackPost = fetchMock.mock.calls.find(
					(args) => args[0]?.toString() === 'https://slack.com/api/chat.postMessage',
				)
				const slackBody = JSON.parse((slackPost?.[1]?.body as string) ?? '{}') as { text: string }
				// installationIdByMcpName still names the broken org's installation.
				expect(slackBody.text).toContain(brokenIntegration.externalId)
				expect(slackBody.text).not.toContain(healthyIntegration.externalId)
				expect(slackBody.text).toContain('github-vaerksted-ai')
			} finally {
				vi.unstubAllEnvs()
			}
		})
	})

	describe('stopSession()', () => {
		it('stops the container', async () => {
			const session = buildSession({
				status: 'running',
				containerId: 'container-abc',
			})
			mockResults.select = [session]

			await manager.stopSession(session.id)

			expect(mockContainerManager.stop).toHaveBeenCalledWith('container-abc')
		})

		it('detaches stdin before stopping the container', async () => {
			const session = buildSession({
				status: 'running',
				containerId: 'container-abc',
				interactive: true,
			})
			mockResults.select = [session]

			await manager.stopSession(session.id)

			expect(mockContainerManager.detachStdin).toHaveBeenCalledWith(session.id)
		})

		it('throws when session not found', async () => {
			mockResults.select = []

			await expect(manager.stopSession('nonexistent')).rejects.toThrow(
				'not found or has no container',
			)
		})

		it('throws when session has no container', async () => {
			const session = buildSession({ containerId: null })
			mockResults.select = [session]

			await expect(manager.stopSession(session.id)).rejects.toThrow('not found or has no container')
		})

		it('routes to the agent-server and marks the session user_stopped when agentServerId is set', async () => {
			const session = buildSession({
				status: 'running',
				agentServerId: 'agent-server-1',
				containerId: 'sandbox-name',
			})
			const server = {
				id: 'agent-server-1',
				url: 'https://agent-finland.maskin.test:3001',
				secret: 'x'.repeat(32),
			}
			// 1st select: stopSession's own session lookup. 2nd: the agent_servers
			// row lookup. 3rd: markRemoteSessionComplete's stdout read (empty).
			// Every later select (its open-row check, settleSession's own SELECT, the
			// re-read after settling) falls through to the static default below, the
			// still-running row.
			mockResults.selectQueue = [[session], [server], []]
			mockResults.select = [session]
			// 1st update: the CAS inside settleSession — its .returning() must yield
			// a row for the flip to land and the event to be written.
			mockResults.updateQueue = [[{ id: session.id }]]

			const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
				new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				}),
			)

			try {
				await manager.stopSession(session.id)

				expect(fetchSpy).toHaveBeenCalledWith(
					`${server.url}/sessions/${session.id}/stop`,
					expect.objectContaining({
						method: 'POST',
						headers: expect.objectContaining({ Authorization: `Bearer ${server.secret}` }),
					}),
				)
				// agent-server answers 400 when reason or source is missing, so the
				// stop body must carry both.
				const stopInit = fetchSpy.mock.calls[0]?.[1] as RequestInit
				expect(JSON.parse(String(stopInit.body))).toEqual({ reason: 'stop', source: 'user-stop' })
				// Local Docker must never be touched for a remotely-dispatched session.
				expect(mockContainerManager.stop).not.toHaveBeenCalled()

				// A user stop is stored as user_stopped, not failed.
				const statusUpdate = calls.updates.find(
					(u) => (u as Record<string, unknown>).status === 'user_stopped',
				) as Record<string, unknown> | undefined
				expect(statusUpdate).toBeDefined()
				expect(calls.updates.some((u) => (u as Record<string, unknown>).status === 'failed')).toBe(
					false,
				)
			} finally {
				fetchSpy.mockRestore()
			}
		})

		it('throws when the session references a missing agent server', async () => {
			const session = buildSession({ status: 'running', agentServerId: 'ghost-server' })
			mockResults.selectQueue = [[session], []]

			await expect(manager.stopSession(session.id)).rejects.toThrow(
				'Agent server ghost-server not found',
			)
		})

		it('sanitizes an AgentServerHttpError from the remote stop call — no internal URL or response body leaks to the caller', async () => {
			const session = buildSession({
				status: 'running',
				agentServerId: 'agent-server-1',
				containerId: 'sandbox-name',
			})
			const server = {
				id: 'agent-server-1',
				url: 'https://agent-finland.maskin.test:3001',
				secret: 'x'.repeat(32),
			}
			mockResults.selectQueue = [[session], [server]]

			const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
				new Response('internal stack trace: secrets.db line 42', {
					status: 500,
				}),
			)

			try {
				const err = await manager.stopSession(session.id).catch((e) => e)
				expect(err).toBeInstanceOf(Error)
				const message = (err as Error).message
				expect(message).toBe(`Failed to stop session ${session.id}: agent-server returned HTTP 500`)
				expect(message).not.toContain(server.url)
				expect(message).not.toContain('secrets.db')
			} finally {
				fetchSpy.mockRestore()
			}
		})

		it('sanitizes an AgentServerAuthError from the remote stop call', async () => {
			const session = buildSession({
				status: 'running',
				agentServerId: 'agent-server-1',
				containerId: 'sandbox-name',
			})
			const server = {
				id: 'agent-server-1',
				url: 'https://agent-finland.maskin.test:3001',
				secret: 'x'.repeat(32),
			}
			mockResults.selectQueue = [[session], [server]]

			const fetchSpy = vi
				.spyOn(globalThis, 'fetch')
				.mockResolvedValue(new Response('', { status: 401 }))

			try {
				await expect(manager.stopSession(session.id)).rejects.toThrow(
					`Failed to stop session ${session.id}: agent-server rejected bearer token`,
				)
			} finally {
				fetchSpy.mockRestore()
			}
		})

		it('sanitizes a raw network/fetch error from the remote stop call — no internal host leaks to the caller', async () => {
			const session = buildSession({
				status: 'running',
				agentServerId: 'agent-server-1',
				containerId: 'sandbox-name',
			})
			const server = {
				id: 'agent-server-1',
				url: 'https://agent-finland.maskin.test:3001',
				secret: 'x'.repeat(32),
			}
			mockResults.selectQueue = [[session], [server]]

			const fetchSpy = vi
				.spyOn(globalThis, 'fetch')
				.mockRejectedValue(new TypeError('fetch failed: connect ECONNREFUSED 10.2.0.5:3001'))

			try {
				const err = await manager.stopSession(session.id).catch((e) => e)
				expect(err).toBeInstanceOf(Error)
				const message = (err as Error).message
				expect(message).toBe(`Failed to stop session ${session.id}: agent-server request failed`)
				expect(message).not.toContain('10.2.0.5')
				expect(message).not.toContain(server.url)
			} finally {
				fetchSpy.mockRestore()
			}
		})
	})

	describe('markRemoteSessionComplete()', () => {
		// Mock-DB choreography for these tests. Select order inside the method:
		// 1) the stdout read, 2) the resume-marker and result-row reads of
		// sumSegmentResultUsage, 3) (only when usage parses) the route/model lookup,
		// 4) the open-row check, then settleSession's own SELECT, the re-read after
		// settling and hasOtherActiveSessions. Tests queue the first and leave the
		// rest to the static `mockResults.select` default, a still-running row.
		// Updates: (only when usage parses) the usage columns, then the CAS inside
		// settleSession, whose .returning() must yield a row for the flip to land.
		const settleFlips = (session: { id: string }) => [{ id: session.id }]

		it('no-ops without writing an event when the session is already terminal', async () => {
			// 1st select: the stdout read (empty). 2nd and 3rd: the usage sum (empty). 4th: the
			// open-row check finds a terminal status. 5th: the lookup that enriches the dropped-signal log.
			mockResults.selectQueue = [[], [], [], [{ status: 'completed' }], [{ status: 'completed' }]]
			const initialInsertCount = calls.inserts.length

			await manager.markRemoteSessionComplete('some-session-id', 1)

			expect(calls.inserts.length).toBe(initialInsertCount)
		})

		// Regression coverage for docs/runbooks/agent-session-failures-2026-08-11.md,
		// Issue 3's suggested fix: the no-op used to be completely silent (no log at
		// any level), which is exactly why the null-vs-1 exit code mismatch for
		// session 4d1f3c8b required host log spelunking to diagnose instead of being
		// visible from app logs alone.
		it('logs a warning with the dropped exit code and current session state when the session is already terminal', async () => {
			const session = buildSession({ status: 'completed', result: { exit_code: 0 } })
			mockResults.selectQueue = [[], [], [], [], [{ status: 'completed' }], [session]]
			const warnSpy = vi.spyOn(logger, 'warn')

			await manager.markRemoteSessionComplete(session.id, 1)

			expect(warnSpy).toHaveBeenCalledWith(
				'Completion signal dropped — session already terminal or not found',
				expect.objectContaining({
					sessionId: session.id,
					droppedExitCode: 1,
					droppedStoppedByUser: false,
					currentStatus: 'completed',
					currentResult: { exit_code: 0 },
				}),
			)
		})

		it('still reaches a terminal state when the stdout read for usage and classification throws', async () => {
			// The stdout read (shared by usage parsing and credit classification) is
			// best-effort: it runs before settling, and stopSession() calls this
			// method after the remote sandbox is already dead. A throw escaping here
			// would surface as a spurious "stop failed" 400 for a stop that actually
			// succeeded.
			const session = buildSession({ status: 'running' })
			mockResults.select = [session]
			mockResults.updateQueue = [settleFlips(session)]
			// 1st select: the stdout read, which throws.
			mockResults.selectErrorQueue = [new Error('connection reset')]

			await expect(manager.markRemoteSessionComplete(session.id, 137)).resolves.toBe(true)

			const eventInsert = calls.inserts.find(
				(v) => (v as Record<string, unknown>).action === 'session_failed',
			)
			expect(eventInsert).toBeDefined()
		})

		it('inserts exactly one session_failed event (nonzero exit code)', async () => {
			const session = buildSession({ status: 'running' })
			mockResults.selectQueue = [[]]
			mockResults.select = [session]
			mockResults.updateQueue = [settleFlips(session)]

			await manager.markRemoteSessionComplete(session.id, 137)

			const eventInserts = calls.inserts.filter(
				(v) => (v as Record<string, unknown>).action === 'session_failed',
			)
			expect(eventInserts).toHaveLength(1)
		})

		it('retries on a thrown DB error and succeeds once a retry clears', async () => {
			const session = buildSession({ status: 'running' })
			// A non-empty select result means "yes, other active sessions exist", so
			// the actors-table update branch is skipped and doesn't consume an extra
			// update() call.
			mockResults.select = [session]
			mockResults.selectQueue = [[]]
			// The first 3 calls (the stdout read and the usage sum's two reads) are fine;
			// the open-row check throws on the 1st and 2nd attempts, and the 3rd (final, within CAS_UPDATE_RETRIES)
			// goes through.
			mockResults.selectErrorQueue = [
				undefined,
				undefined,
				undefined,
				new Error('connection reset'),
				new Error('connection reset'),
			]
			mockResults.updateQueue = [settleFlips(session)]

			await manager.markRemoteSessionComplete(session.id, 137)

			const eventInsert = calls.inserts.find(
				(v) => (v as Record<string, unknown>).action === 'session_failed',
			)
			expect(eventInsert).toBeDefined()
		})

		it('gives up and no-ops after exhausting retries when the fallback lookup also finds no session', async () => {
			mockResults.selectQueue = [[]]
			mockResults.selectErrorQueue = [
				undefined,
				undefined,
				undefined,
				new Error('connection reset'),
				new Error('connection reset'),
				new Error('connection reset'),
			]
			// The fallback lookup after the retries are exhausted finds nothing
			// (unconfigured select defaults to []) — nothing left to clean up.
			// This is a legitimate terminal outcome (not a DB failure a caller
			// could usefully retry), so it still resolves `true`.
			const initialInsertCount = calls.inserts.length

			await expect(manager.markRemoteSessionComplete('some-session-id', 137)).resolves.toBe(true)

			expect(calls.inserts.length).toBe(initialInsertCount)
		})

		// Regression coverage: the route handler for POST
		// /sessions/:id/complete (apps/dev/src/routes/agent-server-reconcile.ts)
		// used to report `{ ok: true }` unconditionally, even when this method
		// gave up without ever confirming the row's state — silently defeating
		// the agent-server's own retry-on-failure logic. `false` is reserved
		// for exactly this "we have no idea what happened" case, distinct from
		// every other early-return above (already terminal / not found /
		// resolved by a concurrent call), which are legitimate no-ops and
		// still resolve `true`.
		it('gives up and returns false when the fallback lookup after the retries also throws', async () => {
			mockResults.selectQueue = [[]]
			mockResults.selectErrorQueue = [
				undefined, // stdout chunks
				undefined, // usage watermark
				undefined, // resume marker
				undefined, // result rows
				new Error('connection reset'),
				new Error('connection reset'),
				new Error('connection reset'),
				new Error('connection reset'),
			]
			const initialInsertCount = calls.inserts.length

			await expect(manager.markRemoteSessionComplete('some-session-id', 137)).resolves.toBe(false)

			expect(calls.inserts.length).toBe(initialInsertCount)
		})

		it('returns false, so the caller retries, when settling keeps failing and the session is still open', async () => {
			const session = buildSession({ status: 'running' })
			mockResults.selectQueue = [[]]
			mockResults.select = [session]
			// The CAS inside settleSession throws on every attempt.
			mockResults.updateErrorQueue = [
				new Error('connection reset'),
				new Error('connection reset'),
				new Error('connection reset'),
			]
			const initialInsertCount = calls.inserts.length

			await expect(manager.markRemoteSessionComplete(session.id, 137)).resolves.toBe(false)

			expect(calls.inserts.length).toBe(initialInsertCount)
		})

		it('writes the parsed usage onto the row before settling it', async () => {
			const session = buildSession({ status: 'running' })
			const resultLogRow = {
				content: JSON.stringify({
					type: 'result',
					total_cost_usd: 0.1234,
					duration_ms: 5000,
					usage: {
						input_tokens: 100,
						output_tokens: 200,
						cache_creation_input_tokens: 10,
						cache_read_input_tokens: 20,
					},
				}),
			}
			mockResults.selectQueue = [[resultLogRow], [], [resultLogRow]]
			mockResults.select = [session]
			// 1st update: the usage columns. 2nd: the CAS inside settleSession.
			mockResults.updateQueue = [[], settleFlips(session)]

			await manager.markRemoteSessionComplete(session.id, 0)

			// calls.updates captures every .update().set() in call order, across
			// every table touched — filter for the sessions-shaped usage payload
			// (identified by totalCostUsd).
			const usageUpdate = calls.updates.find(
				(v): v is Record<string, unknown> =>
					typeof v === 'object' && v !== null && 'totalCostUsd' in v,
			) as Record<string, unknown>
			// Usage is added onto the stored totals, so each field is a SQL
			// expression carrying the segment's value rather than the bare value.
			const addedValue = (field: unknown) => (field as { queryChunks: unknown[] }).queryChunks
			expect(addedValue(usageUpdate.totalCostUsd)).toContain(0.1234)
			expect(addedValue(usageUpdate.inputTokens)).toContain(100)
			expect(addedValue(usageUpdate.outputTokens)).toContain(200)
			expect(addedValue(usageUpdate.cacheCreationInputTokens)).toContain(10)
			expect(addedValue(usageUpdate.cacheReadInputTokens)).toContain(20)
			expect(addedValue(usageUpdate.durationMs)).toContain(5000)
		})

		it('no-ops when a concurrent call already resolved the session', async () => {
			mockResults.selectQueue = [[]]
			mockResults.select = [{ status: 'failed' }]
			const initialInsertCount = calls.inserts.length

			await manager.markRemoteSessionComplete('some-session-id', 137)

			expect(calls.inserts.length).toBe(initialInsertCount)
		})

		it('settles an explicit stop as user_stopped with one session_stopped event and no session_failed', async () => {
			const session = buildSession({ status: 'running' })
			mockResults.selectQueue = [[]]
			mockResults.select = [session]
			mockResults.updateQueue = [settleFlips(session)]

			await manager.markRemoteSessionComplete(session.id, null, { stoppedByUser: true })

			expect(
				calls.updates.some((u) => (u as Record<string, unknown>).status === 'user_stopped'),
			).toBe(true)
			expect(calls.updates.some((u) => (u as Record<string, unknown>).status === 'failed')).toBe(
				false,
			)
			const actions = calls.inserts.map((v) => (v as Record<string, unknown>).action)
			expect(actions.filter((a) => a === 'session_stopped')).toHaveLength(1)
			expect(actions).not.toContain('session_failed')
		})

		it('treats an agent-server report that lands while the stop is in flight as a stop', async () => {
			const session = buildSession({ status: 'running' })
			mockResults.selectQueue = [[]]
			mockResults.select = [session]
			mockResults.updateQueue = [settleFlips(session)]
			// stopSession records the request before it calls the agent-server.
			;(manager as unknown as { stopRequested: Set<string> }).stopRequested.add(session.id)

			await manager.markRemoteSessionComplete(session.id, 137)

			expect(
				calls.updates.some((u) => (u as Record<string, unknown>).status === 'user_stopped'),
			).toBe(true)
			const actions = calls.inserts.map((v) => (v as Record<string, unknown>).action)
			expect(actions.filter((a) => a === 'session_stopped')).toHaveLength(1)
			expect(actions).not.toContain('session_failed')
		})

		it('back-fills the exit code onto a stopped session without writing a second event', async () => {
			const stopped = buildSession({ status: 'user_stopped', result: { exit_code: null } })
			// 1st select: the stdout read (empty). Every later select returns the
			// stopped row: the open-row check, then the lookup before the back-fill.
			mockResults.selectQueue = [[]]
			mockResults.select = [stopped]
			const initialInsertCount = calls.inserts.length

			await manager.markRemoteSessionComplete(stopped.id, 137)

			expect(calls.inserts.length).toBe(initialInsertCount)
			const backfill = calls.updates.find(
				(u) =>
					typeof u === 'object' &&
					u !== null &&
					'result' in (u as Record<string, unknown>) &&
					!('status' in (u as Record<string, unknown>)),
			)
			expect(backfill).toBeDefined()
		})
	})

	describe('pauseSession()', () => {
		it('snapshots and pauses a running session', async () => {
			const session = buildSession({
				status: 'running',
				containerId: 'container-xyz',
			})
			mockResults.select = [session]
			mockResults.insert = [] // for system log
			mockContainerManager.inspect.mockResolvedValueOnce({ running: true, exitCode: null })

			await manager.pauseSession(session.id)

			// Snapshot is streamed via dockerode's getArchive — no in-container
			// `tar -czf` exec, no double-wrapping. Stored at `.tar` (uncompressed).
			expect(mockContainerManager.exec).not.toHaveBeenCalled()
			expect(mockContainerManager.copyFrom).toHaveBeenCalledWith('container-xyz', '/agent/')
			expect(mockContainerManager.stop).toHaveBeenCalledWith('container-xyz')
			expect(mockContainerManager.remove).toHaveBeenCalledWith('container-xyz')
			expect(storageProvider.put).toHaveBeenCalledWith(
				`snapshots/${session.id}.tar`,
				expect.anything(),
			)
		})

		it('throws when session not running', async () => {
			const session = buildSession({ status: 'paused', containerId: 'c1' })
			mockResults.select = [session]

			await expect(manager.pauseSession(session.id)).rejects.toThrow('not in running state')
		})

		it('reverts status on failure', async () => {
			const session = buildSession({
				status: 'running',
				containerId: 'container-fail',
			})
			mockResults.select = [session]
			mockContainerManager.inspect.mockResolvedValueOnce({ running: true, exitCode: null })
			mockContainerManager.copyFrom.mockRejectedValueOnce(new Error('copy failed'))

			await expect(manager.pauseSession(session.id)).rejects.toThrow('copy failed')
			// Status should be reverted to running (via the catch block's db.update call)
		})

		it('clears currentActivity to null on successful pause', async () => {
			const session = buildSession({
				status: 'running',
				containerId: 'container-abc',
				currentActivity: 'Searching codebase',
			})
			mockResults.select = [session]
			mockResults.insert = []
			mockContainerManager.inspect.mockResolvedValueOnce({ running: true, exitCode: null })

			await manager.pauseSession(session.id)

			const pauseUpdate = calls.updates.find(
				(u) => (u as Record<string, unknown>).status === 'paused',
			)
			expect(pauseUpdate).toMatchObject({ currentActivity: null })
		})

		it('marks session failed when container is already gone (no snapshot attempt)', async () => {
			const session = buildSession({
				status: 'running',
				containerId: 'container-zombie',
			})
			mockResults.select = [session]
			// inspect default mock returns { running: false } — container is dead

			await manager.pauseSession(session.id)

			// Must not attempt snapshot work on a dead container
			expect(mockContainerManager.copyFrom).not.toHaveBeenCalled()
			expect(mockContainerManager.stop).not.toHaveBeenCalled()
			expect(storageProvider.put).not.toHaveBeenCalled()
			// Should resolve (not throw) so the auto-pause loop doesn't keep retrying
		})

		it('stops a remote sandbox with reason pause and puts the row back to running if the agent-server refuses', async () => {
			const session = buildSession({
				status: 'running',
				containerId: 'remote-sandbox',
				agentServerId: 'agent-server-1',
			})
			const server = {
				id: 'agent-server-1',
				url: 'https://agent-finland.maskin.test:3001',
				secret: 'x'.repeat(32),
			}
			// 1st select: the session. 2nd: the agent_servers row. 1st update: the claim
			// (running to snapshotting), whose .returning() must yield a row.
			mockResults.selectQueue = [[session], [server]]
			mockResults.updateQueue = [[{ id: session.id }]]
			const fetchSpy = vi
				.spyOn(globalThis, 'fetch')
				.mockResolvedValue(new Response('boom', { status: 500 }))

			try {
				await expect(manager.pauseSession(session.id)).rejects.toThrow(
					'agent-server returned HTTP 500',
				)

				// The stop body carries reason pause; the agent-server rejects it without one.
				expect(fetchSpy).toHaveBeenCalledTimes(1)
				const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
				expect(url).toBe(`${server.url}/sessions/${session.id}/stop`)
				expect(JSON.parse(String(init.body))).toEqual({ reason: 'pause', source: 'user-stop' })

				// An archive from an earlier pause is cleared first, so a later check for the
				// archive can only be satisfied by this pause's upload.
				expect(storageProvider.delete).toHaveBeenCalledWith(
					`session-workspaces/${session.id}.tar.gz`,
				)

				// The sandbox was not stopped, so the row goes back to running.
				expect(calls.updates).toMatchObject([{ status: 'snapshotting' }, { status: 'running' }])

				// Local Docker knows nothing of a remote sandbox and must not be touched.
				expect(mockContainerManager.inspect).not.toHaveBeenCalled()
				expect(mockContainerManager.copyFrom).not.toHaveBeenCalled()
				expect(mockContainerManager.stop).not.toHaveBeenCalled()
			} finally {
				fetchSpy.mockRestore()
			}
		})

		it('does not stop a remote sandbox when another request already claimed the pause', async () => {
			const session = buildSession({
				status: 'running',
				containerId: 'remote-sandbox',
				agentServerId: 'agent-server-1',
			})
			const server = {
				id: 'agent-server-1',
				url: 'https://agent-finland.maskin.test:3001',
				secret: 'x'.repeat(32),
			}
			mockResults.selectQueue = [[session], [server]]
			// The claim matches no row: the status is no longer running.
			mockResults.updateQueue = [[]]
			const fetchSpy = vi.spyOn(globalThis, 'fetch')

			try {
				await expect(manager.pauseSession(session.id)).rejects.toThrow('not in running state')
				expect(fetchSpy).not.toHaveBeenCalled()
				expect(storageProvider.delete).not.toHaveBeenCalled()
			} finally {
				fetchSpy.mockRestore()
			}
		})

		it('marks session failed when container vanishes mid-pause', async () => {
			const session = buildSession({
				status: 'running',
				containerId: 'container-vanish',
			})
			mockResults.select = [session]
			mockContainerManager.inspect.mockResolvedValueOnce({ running: true, exitCode: null })
			// dockerode-style 409 thrown after we started snapshotting
			mockContainerManager.copyFrom.mockRejectedValueOnce(
				Object.assign(new Error('(HTTP code 409) container is not running'), {
					statusCode: 409,
				}),
			)

			await manager.pauseSession(session.id)
			// Resolves cleanly — caught and routed to terminal-failed
		})
	})

	describe('writeInput()', () => {
		it('persists the user input as a stdout session_logs row and emits a log event', async () => {
			const session = buildSession({ interactive: true, status: 'running' })
			const log = {
				id: 42,
				sessionId: session.id,
				stream: 'stdout',
				content: '{"type":"user","message":{"role":"user","content":"hello"}}',
				createdAt: new Date(),
			}
			mockResults.insert = [log]

			const events: unknown[] = []
			manager.on('log', (e) => events.push(e))

			await manager.writeInput(session.id, {
				type: 'user',
				message: { role: 'user', content: 'hello' },
			})

			expect(mockContainerManager.write).toHaveBeenCalledWith(session.id, {
				type: 'user',
				message: { role: 'user', content: 'hello' },
			})
			expect(events).toEqual([
				{
					sessionId: session.id,
					logId: 42,
					stream: 'stdout',
					data: '{"type":"user","message":{"role":"user","content":"hello"}}',
				},
			])
		})

		it('emits a turn-started event once the user turn is written', async () => {
			const session = buildSession({ interactive: true, status: 'running' })
			mockResults.insert = [{ id: 7, sessionId: session.id, stream: 'stdout', content: '{}' }]
			const turns: unknown[] = []
			manager.on('turn', (e) => turns.push(e))

			await manager.writeInput(session.id, {
				type: 'user',
				message: { role: 'user', content: 'hello' },
			})

			expect(turns).toEqual([{ sessionId: session.id, phase: 'started' }])
		})

		// AC-T2: the persisted `session_logs` envelope tacks a
		// `maskin_attachments` field onto the JSON we write to stdin so
		// reload-from-history (via /logs replay) can render attached file
		// cards on the user turn. The CLI stdin write must NOT see the extra
		// field — keeping it Maskin-only protects against a future CLI
		// version rejecting unknown keys.
		it('persists maskin_attachments in the log envelope but keeps stdin clean', async () => {
			const session = buildSession({ interactive: true, status: 'running' })
			mockResults.insert = [{ id: 99, ...session, stream: 'stdout', content: '' }]

			const attachments = [
				{ kind: 'file', id: 'file-abc', name: 'photo.png', mime_type: 'image/png', size_bytes: 4 },
				{ kind: 'object', id: 'obj-1' },
			]
			await manager.writeInput(
				session.id,
				{ type: 'user', message: { role: 'user', content: 'look' } },
				attachments,
			)

			// 1. The CLI stdin payload must NOT carry maskin_attachments — keeping
			//    it Maskin-only protects against a future CLI version rejecting
			//    unknown keys.
			expect(mockContainerManager.write).toHaveBeenCalledWith(session.id, {
				type: 'user',
				message: { role: 'user', content: 'look' },
			})
			const wirePayload = (mockContainerManager.write.mock.calls[0] as unknown[])[1]
			expect(wirePayload).not.toHaveProperty('maskin_attachments')

			// 2. The session_logs row DOES carry it so reload can re-render the
			//    user bubble — including any image cards — without a second
			//    POST to /files.
			expect(calls.inserts.length).toBeGreaterThanOrEqual(1)
			const inserted = calls.inserts.at(-1) as { content: string; stream: string }
			expect(inserted.stream).toBe('stdout')
			expect(JSON.parse(inserted.content)).toEqual({
				type: 'user',
				message: { role: 'user', content: 'look' },
				maskin_attachments: attachments,
			})
		})

		// The chat UI segments one long-running interactive session's
		// accumulated logs back into per-message activity dropdowns using this
		// tag — without it, every turn of a conversation gets mixed into a
		// single dropdown with no way to tell which steps belong to which reply.
		it('persists conversationMessageId as maskin_message_id in the log envelope but keeps stdin clean', async () => {
			const session = buildSession({ interactive: true, status: 'running' })
			mockResults.insert = [{ id: 100, ...session, stream: 'stdout', content: '' }]

			await manager.writeInput(
				session.id,
				{ type: 'user', message: { role: 'user', content: 'hi again' } },
				undefined,
				1234,
			)

			expect(mockContainerManager.write).toHaveBeenCalledWith(session.id, {
				type: 'user',
				message: { role: 'user', content: 'hi again' },
			})
			const wirePayload = (mockContainerManager.write.mock.calls[0] as unknown[])[1]
			expect(wirePayload).not.toHaveProperty('maskin_message_id')

			const inserted = calls.inserts.at(-1) as { content: string; stream: string }
			expect(JSON.parse(inserted.content)).toEqual({
				type: 'user',
				message: { role: 'user', content: 'hi again' },
				maskin_message_id: 1234,
			})
		})

		it('does not record a log row when the stdin write fails', async () => {
			const session = buildSession({ interactive: true, status: 'running' })
			mockContainerManager.write.mockRejectedValueOnce(new Error('stream closed'))

			const events: unknown[] = []
			manager.on('log', (e) => events.push(e))

			await expect(
				manager.writeInput(session.id, {
					type: 'user',
					message: { role: 'user', content: 'hi' },
				}),
			).rejects.toThrow('stream closed')

			expect(events).toEqual([])
		})
	})

	describe('setSessionModel()', () => {
		it('writes a set_model control request to a local container and persists nothing', async () => {
			const session = buildSession({ interactive: true, status: 'running', agentServerId: null })
			mockResults.select = [session]

			const events: unknown[] = []
			manager.on('log', (e) => events.push(e))

			await manager.setSessionModel(session.id, 'deepseek/deepseek-v4-flash')

			expect(mockContainerManager.write).toHaveBeenCalledWith(session.id, {
				type: 'control_request',
				request_id: expect.any(String),
				request: { subtype: 'set_model', model: 'deepseek/deepseek-v4-flash' },
			})
			// A control message is not a turn: nothing in the transcript, no log event.
			expect(events).toEqual([])
		})

		it('refuses a model name that is not one, before anything is written', async () => {
			const session = buildSession({ interactive: true, status: 'running', agentServerId: null })
			mockResults.select = [session]

			await expect(manager.setSessionModel(session.id, 'bad name')).rejects.toThrow(
				'Invalid model name',
			)
			expect(mockContainerManager.write).not.toHaveBeenCalled()
		})
	})

	describe('resumeSession()', () => {
		it('throws when session not paused', async () => {
			const session = buildSession({ status: 'running' })
			mockResults.select = [session]

			await expect(manager.resumeSession(session.id)).rejects.toThrow(
				'not in paused state or no snapshot',
			)
		})

		it('throws when no snapshot path', async () => {
			const session = buildSession({ status: 'paused', snapshotPath: null })
			mockResults.select = [session]

			await expect(manager.resumeSession(session.id)).rejects.toThrow(
				'not in paused state or no snapshot',
			)
		})

		it('does not dispatch a second sandbox when another resume already claimed a remote session', async () => {
			const session = buildSession({
				status: 'paused',
				agentServerId: 'agent-server-1',
				snapshotPath: 'session-workspaces/abc.tar.gz',
				containerId: null,
			})
			mockResults.select = [session]
			// The claim (paused to pending) matches no row: the status already moved on.
			mockResults.updateQueue = [[]]
			const fetchSpy = vi.spyOn(globalThis, 'fetch')

			try {
				await expect(manager.resumeSession(session.id)).rejects.toThrow(
					'not in paused state or no snapshot',
				)
				// Nothing was started and local Docker was not touched.
				expect(fetchSpy).not.toHaveBeenCalled()
				expect(mockContainerManager.create).not.toHaveBeenCalled()
			} finally {
				fetchSpy.mockRestore()
			}
		})

		it('re-attaches stdin when resuming an interactive session', async () => {
			// Regression guard: writeInput after resume must not fail because stdin
			// was never re-attached to the post-resume container.
			const session = buildSession({
				status: 'paused',
				interactive: true,
				snapshotPath: 'snapshots/abc.tar.gz',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are Workspace Coach.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			// resumeSession → launchContainer → attachStdin
			mockResults.selectQueue = [
				[session], // resumeSession: load session
				[agent], // launchContainer: agent lookup
				[workspace], // launchContainer: workspace lookup (llm keys)
				[], // launchContainer: integrations lookup
			]

			await manager.resumeSession(session.id)

			expect(mockContainerManager.attachStdin).toHaveBeenCalledWith(session.id, 'container-id-123')
		})

		it('inserts a session_resumed event once the resumed session reaches running', async () => {
			const session = buildSession({
				status: 'paused',
				interactive: true,
				snapshotPath: 'snapshots/abc.tar.gz',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are Workspace Coach.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [
				[session], // resumeSession: load session
				[agent], // launchContainer: agent lookup
				[workspace], // launchContainer: workspace lookup (llm keys)
				[], // launchContainer: integrations lookup
			]

			await manager.resumeSession(session.id)

			const resumedEvent = calls.inserts.find(
				(v) => (v as { action?: string }).action === 'session_resumed',
			) as
				| { workspaceId: string; actorId: string; entityType: string; entityId: string }
				| undefined
			expect(resumedEvent).toBeDefined()
			expect(resumedEvent?.entityType).toBe('session')
			expect(resumedEvent?.entityId).toBe(session.id)
		})

		it('extracts the snapshot with `tar -xf --strip-components=1` (not `-xzf`)', async () => {
			// Regression guard for the snapshot round-trip fix: dockerode's
			// getArchive returns an uncompressed tar rooted at `agent/...`.
			// Using `-xzf` would fail with "not in gzip format" and silently
			// lose the workspace (resume's catch block marks the session
			// failed). `--strip-components=1` is also required so files land at
			// tempDir/<name> — what the `${tempDir}:/agent` bind mount expects.
			const session = buildSession({
				status: 'paused',
				snapshotPath: 'snapshots/abc.tar',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'Test agent.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullAgentFiles').mockResolvedValue(undefined)
			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			mockResults.selectQueue = [
				[session], // resumeSession: load session
				[agent], // launchContainer: agent lookup
				[workspace], // launchContainer: workspace lookup (llm keys)
				[], // launchContainer: integrations lookup
			]

			await manager.resumeSession(session.id)

			const tarCalls = vi.mocked(execFile).mock.calls.filter((call) => call[0] === 'tar')
			expect(tarCalls).toHaveLength(1)
			const [, tarArgs] = tarCalls[0] as [string, string[], ...unknown[]]
			expect(tarArgs).toEqual([
				'-xf',
				expect.stringMatching(/snapshot\.tar$/),
				'-C',
				expect.any(String),
				'--strip-components=1',
			])
			// `-xzf` would attempt gzip decompression on an uncompressed tar.
			expect(tarArgs).not.toContain('-xzf')
		})
	})

	describe('startSession() — workspace skills wiring', () => {
		it('pulls attached workspace skills immediately after agent files', async () => {
			const session = buildSession({
				status: 'pending',
				actorId: 'actor-1',
				workspaceId: 'ws-1',
				containerId: null,
			})

			const pullAgentFilesSpy = vi
				.spyOn(AgentStorageManager.prototype, 'pullAgentFiles')
				.mockResolvedValue(undefined)
			const pullWorkspaceSkillsSpy = vi
				.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent')
				.mockResolvedValue({ pulled: 0, skipped: 0, failures: [] })

			// Short-circuit container launch so the test doesn't need to mock the full
			// launchContainer DB/Docker path — the wiring we care about runs earlier.
			vi.spyOn(
				manager as unknown as {
					launchContainer(
						session: ReturnType<typeof buildSession>,
						tempDir: string,
						name?: string,
					): Promise<string>
				},
				'launchContainer',
			).mockResolvedValue('container-abc')

			// startSession → select session, hasCapacity → select workspace + count.
			// renderWorkspaceBriefing falls back gracefully when later selects return
			// empty (writeWorkspaceBriefing catches all errors).
			mockResults.selectQueue = [[session], [{ settings: {} }], [{ count: 0 }]]

			await manager.startSession(session.id)

			expect(pullAgentFilesSpy).toHaveBeenCalledWith('actor-1', 'ws-1', expect.any(String))
			expect(pullWorkspaceSkillsSpy).toHaveBeenCalledWith(
				'actor-1',
				'ws-1',
				expect.any(String),
				expect.objectContaining({ sessionId: expect.any(String) }),
			)

			const agentFilesOrder = pullAgentFilesSpy.mock.invocationCallOrder[0] ?? 0
			const workspaceSkillsOrder = pullWorkspaceSkillsSpy.mock.invocationCallOrder[0] ?? 0
			expect(workspaceSkillsOrder).toBeGreaterThan(agentFilesOrder)
		})

		it('still calls pullWorkspaceSkillsForAgent when the agent has no attachments', async () => {
			// pullWorkspaceSkillsForAgent is documented as a no-op when the join
			// returns no rows; session-manager should still invoke it unconditionally
			// so the caller owns the empty-case semantics (not session-manager).
			const session = buildSession({
				status: 'pending',
				actorId: 'actor-2',
				workspaceId: 'ws-2',
				containerId: null,
			})

			vi.spyOn(AgentStorageManager.prototype, 'pullAgentFiles').mockResolvedValue(undefined)
			const pullWorkspaceSkillsSpy = vi
				.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent')
				.mockResolvedValue({ pulled: 0, skipped: 0, failures: [] })

			vi.spyOn(
				manager as unknown as {
					launchContainer(
						session: ReturnType<typeof buildSession>,
						tempDir: string,
						name?: string,
					): Promise<string>
				},
				'launchContainer',
			).mockResolvedValue('container-xyz')

			mockResults.selectQueue = [[session], [{ settings: {} }], [{ count: 0 }]]

			await manager.startSession(session.id)

			expect(pullWorkspaceSkillsSpy).toHaveBeenCalledTimes(1)
			expect(pullWorkspaceSkillsSpy).toHaveBeenCalledWith(
				'actor-2',
				'ws-2',
				expect.any(String),
				expect.objectContaining({ sessionId: expect.any(String) }),
			)
		})
	})

	describe('hasCapacity()', () => {
		it('returns false when starting sessions fill the workspace capacity', async () => {
			// Regression guard for the fix in PR #511: before the fix only 'running'
			// sessions were counted, so containers allocated in the 'starting' state
			// were invisible to the limiter and drainQueue could bypass the per-workspace cap.
			mockResults.selectQueue = [
				[{ settings: { max_concurrent_sessions: 2 } }], // workspace lookup
				[{ count: 2 }], // starting + running = at cap
			]

			const result = await (
				manager as unknown as { hasCapacity(workspaceId: string): Promise<boolean> }
			).hasCapacity('ws-1')

			expect(result).toBe(false)
		})

		it('returns true when there is remaining capacity', async () => {
			mockResults.selectQueue = [
				[{ settings: { max_concurrent_sessions: 3 } }], // workspace lookup
				[{ count: 1 }], // one session active, two slots free
			]

			const result = await (
				manager as unknown as { hasCapacity(workspaceId: string): Promise<boolean> }
			).hasCapacity('ws-1')

			expect(result).toBe(true)
		})

		it('uses the default cap of 10 when workspace has no max_concurrent_sessions setting', async () => {
			mockResults.selectQueue = [
				[{ settings: {} }], // workspace with no cap setting
				[{ count: 10 }], // ten sessions active = at default cap
			]

			const result = await (
				manager as unknown as { hasCapacity(workspaceId: string): Promise<boolean> }
			).hasCapacity('ws-1')

			expect(result).toBe(false)
		})
	})

	describe('startSession() — chat sessions bypass workspace capacity', () => {
		it('launches a chat session without querying the regular hasCapacity budget, only its own chat-session budget, even when the regular workspace budget is at cap', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: true,
				conversationId: 'conv-1',
				actionPrompt: '',
				containerId: null,
			})
			const agent = {
				id: session.actorId,
				type: 'agent',
				systemPrompt: 'You are Workspace Coach.',
				llmProvider: null,
				llmConfig: null,
				apiKey: 'ank_test_agent_key',
				tools: null,
			}
			const workspace = {
				id: session.workspaceId,
				enterpriseGranted: true,
				settings: LAUNCHABLE_WS_SETTINGS,
			}

			vi.spyOn(AgentStorageManager.prototype, 'pullWorkspaceSkillsForAgent').mockResolvedValue({
				pulled: 0,
				skipped: 0,
				failures: [],
			})

			// hasChatCapacity() (its own, separate budget) is queried — workspace
			// lookup + count, both well under the default cap — but never the
			// regular hasCapacity() used for non-chat sessions.
			mockResults.selectQueue = [
				[session], // startSession: load session
				[{ settings: {} }], // hasChatCapacity: workspace lookup
				[{ count: 0 }], // hasChatCapacity: no chat sessions active yet
				[agent], // launchContainer: agent lookup
				[workspace], // launchContainer: workspace lookup (llm keys)
				[], // launchContainer: integrations lookup
			]

			await manager.startSession(session.id)

			expect(mockContainerManager.create).toHaveBeenCalledTimes(1)
		})

		it('queues (does not launch) a chat session when its own chat-session budget is at cap', async () => {
			const session = buildSession({
				status: 'pending',
				interactive: true,
				conversationId: 'conv-1',
				actionPrompt: '',
				containerId: null,
			})

			mockResults.selectQueue = [
				[session], // startSession: load session
				[{ settings: { max_concurrent_chat_sessions: 2 } }], // hasChatCapacity: workspace lookup
				[{ count: 2 }], // hasChatCapacity: at cap
			]

			await manager.startSession(session.id)

			expect(mockContainerManager.create).not.toHaveBeenCalled()
		})
	})

	describe('start() and stop()', () => {
		it('starts and stops watchdog without error', async () => {
			await manager.start()
			await manager.stop()
		})
	})

	describe('runWatchdog() — boot-stall (session_state=starting past BOOT_STALL_MS)', () => {
		it('fails sessions stuck in starting for >BOOT_STALL_MS', async () => {
			const sixMinutesAgo = new Date(Date.now() - 6 * 60 * 1000)
			const stuckSession = buildSession({
				status: 'starting',
				sessionState: 'starting',
				stateEnteredAt: sixMinutesAgo,
				containerId: null,
				updatedAt: sixMinutesAgo,
				startedAt: null,
			})

			// Mock queue tracks each .select() runWatchdog fires, in order.
			// The redesigned reaper (Commit 6) fires:
			//   1. timedOut               (wall-timeout, sessionState='running')
			//   2. idleChatCandidates     (interactive chat idle close)
			//   3. runningSessions        (non-interactive idle-pause)
			//   4. maskinPlanRunning      (budget check)
			//   5. expiredPaused          (7-day archive — reads sessions.status)
			//   6. queuedRescueCandidates (dead-driver rescue)
			//   7. waitingStuck           (waiting_for_machine >24h — PostHog only)
			//   8. stuckStarting          (boot-stall — the section under test)
			//   9-11. drainQueue chain fired from inside the boot-stall processing loop
			//   12. queuedSessions        (final drain)
			mockResults.selectQueue = [
				[], // 1. timedOut
				[], // 2. idleChatCandidates
				[], // 3. runningSessions
				[], // 4. maskinPlanRunning
				[], // 5. expiredPaused
				[], // 6. queuedRescueCandidates
				[], // 7. waitingStuck
				[stuckSession], // 8. stuckStarting
				[stuckSession], // 8b. settleSession's own SELECT for the stuck row
				[{ settings: {} }], // 9. drainQueue > workspace
				[{ count: 0 }], // 10. drainQueue > count
				[], // 11. drainQueue > nextQueued (empty = break)
				[], // 12. final queuedSessions
			]

			// Access private runWatchdog via cast
			await (manager as unknown as { runWatchdog(): Promise<void> }).runWatchdog()

			// The watchdog should have completed without error,
			// processing the stuck starting session through the boot-stall path
		})

		// A stall with no container and no agent server ran nothing, so the reaper hands it to the
		// retry scheduler once. Reads the patch settleSession wrote when it failed the row.
		async function reapStalledStart(overrides: Record<string, unknown>) {
			const sixMinutesAgo = new Date(Date.now() - 6 * 60 * 1000)
			const stuckSession = buildSession({
				status: 'starting',
				sessionState: 'starting',
				stateEnteredAt: sixMinutesAgo,
				containerId: null,
				agentServerId: null,
				attemptNumber: 1,
				updatedAt: sixMinutesAgo,
				startedAt: null,
				...overrides,
			})
			mockResults.selectQueue = [
				[], // 1. timedOut
				[], // 2. idleChatCandidates
				[], // 3. runningSessions
				[], // 4. maskinPlanRunning
				[], // 5. expiredPaused
				[], // 6. queuedRescueCandidates
				[], // 6b. one more select ahead of waitingStuck in the real pass
				[], // 7. waitingStuck
				[stuckSession], // 8. stuckStarting
				[stuckSession], // 8b. settleSession's own SELECT for the stuck row
				[{ settings: {} }], // 9. drainQueue > workspace
				[{ count: 0 }], // 10. drainQueue > count
				[], // 11. drainQueue > nextQueued (empty = break)
				[], // 12. final queuedSessions
			]
			// The CAS update inside settleSession must return the row for the flip to land.
			mockResults.updateQueue = [[{ id: stuckSession.id }]]

			const before = Date.now()
			await (manager as unknown as { runWatchdog(): Promise<void> }).runWatchdog()

			const failedUpdate = calls.updates.find(
				(u): u is { status: string; retryAt?: Date } =>
					typeof u === 'object' && u !== null && (u as { status?: string }).status === 'failed',
			)
			expect(failedUpdate).toBeDefined()
			return { failedUpdate, before }
		}

		it('queues one retry 10 minutes out for a stall on attempt 1 with no runtime assigned', async () => {
			const { failedUpdate, before } = await reapStalledStart({})

			const retryAt = failedUpdate?.retryAt
			expect(retryAt).toBeInstanceOf(Date)
			expect((retryAt as Date).getTime() - before).toBeGreaterThanOrEqual(10 * 60_000)
			expect((retryAt as Date).getTime() - before).toBeLessThan(10 * 60_000 + 60_000)
		})

		it('does not queue a retry for a stall on attempt 2', async () => {
			const { failedUpdate } = await reapStalledStart({ attemptNumber: 2 })
			expect(failedUpdate?.retryAt).toBeUndefined()
		})

		it('does not queue a retry when an agent server was assigned', async () => {
			const { failedUpdate } = await reapStalledStart({ agentServerId: randomUUID() })
			expect(failedUpdate?.retryAt).toBeUndefined()
		})

		it('does not queue a retry when a container was assigned', async () => {
			const { failedUpdate } = await reapStalledStart({ containerId: 'container-live' })
			expect(failedUpdate?.retryAt).toBeUndefined()
		})

		it('does not fail sessions in starting for less than BOOT_STALL_MS', async () => {
			const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000)
			const recentSession = buildSession({
				status: 'starting',
				sessionState: 'starting',
				stateEnteredAt: threeMinutesAgo,
				containerId: null,
				updatedAt: threeMinutesAgo,
			})

			// The DB query uses lt(stateEnteredAt, BOOT_STALL_MS ago), so a
			// session in 'starting' for 3 minutes should NOT be returned by the
			// query. The mock returns whatever we put in the queue, so we
			// simulate the correct DB behavior by returning empty for stuckStarting.
			mockResults.selectQueue = [
				[], // 1. timedOut
				[], // 2. idleChatCandidates
				[], // 3. runningSessions
				[], // 4. maskinPlanRunning
				[], // 5. expiredPaused
				[], // 6. queuedRescueCandidates
				[], // 7. waitingStuck
				[], // 8. stuckStarting (empty — session is too recent)
				[], // 9. final queuedSessions
			]

			await (manager as unknown as { runWatchdog(): Promise<void> }).runWatchdog()

			// Watchdog completes without processing the recent session
		})
	})

	describe('runWatchdog() — idle auto-pause guards', () => {
		it('marks a running-but-containerless session failed instead of trying to pause it', async () => {
			// A `running` row that somehow has no containerId is unrecoverable:
			// pauseSession would reject on its own `!session.containerId` guard
			// every minute forever. The watchdog must route it to terminal-failed.
			const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000)
			const orphan = buildSession({
				status: 'running',
				containerId: null,
				startedAt: twentyMinutesAgo,
				interactive: false,
			})
			const pauseSpy = vi.spyOn(manager, 'pauseSession')

			// markSessionFailedAfterContainerLoss CAS-updates with .returning() and
			// bails when no row comes back — return one so the full flow (system
			// log, telemetry, drainQueue) runs as it would against a real DB.
			mockResults.update = [{ id: orphan.id }]
			mockResults.selectQueue = [
				// Mock queue matches the redesigned reaper's SELECT order.
				[], // 1. timedOut (wall-timeout)
				[], // 2. idleChatCandidates
				[orphan], // 3. runningSessions (idle-pause)
				[], // 4. lastLog for orphan (empty → falls back to startedAt, which is >10min old)
				// markSessionFailedAfterContainerLoss chain:
				[], // 5. existing session lookup (undefined → skip telemetry, update still fires)
				[{ settings: {} }], // 6. drainQueue > workspace lookup
				[{ count: 0 }], // 7. drainQueue > running count
				[], // 8. drainQueue > nextQueued (empty = break)
				// Back in runWatchdog, remaining sections:
				[], // 9. maskinPlanRunning (budget)
				[], // 10. expiredPaused
				[], // 11. queuedRescueCandidates
				[], // 12. waitingStuck
				[], // 13. stuckStarting (boot-stall)
				[], // 14. final queuedSessions
			]

			await (manager as unknown as { runWatchdog(): Promise<void> }).runWatchdog()

			expect(pauseSpy).not.toHaveBeenCalled()
			// markSessionFailedAfterContainerLoss writes status='failed' on the sessions row.
			const failedUpdate = calls.updates.find(
				(u): u is { status: string } =>
					typeof u === 'object' && u !== null && (u as { status?: string }).status === 'failed',
			)
			expect(failedUpdate).toBeDefined()
		})

		it('skips auto-pause when inspect reports the container is no longer running (agent-server session)', async () => {
			// For agent-server sessions the containerId is a remote msb sandbox name —
			// local Docker inspect is meaningless. The watchdog must skip (continue)
			// instead of marking failed; the agent-server's exit callback owns cleanup.
			const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000)
			const stale = buildSession({
				status: 'running',
				containerId: 'container-dead',
				agentServerId: 'server-1',
				startedAt: twentyMinutesAgo,
				interactive: false,
			})
			const pauseSpy = vi.spyOn(manager, 'pauseSession')
			mockContainerManager.inspect.mockResolvedValueOnce({ running: false, exitCode: 137 })

			mockResults.selectQueue = [
				[], // 1. timedOut
				[], // 2. idleChatCandidates
				[stale], // 3. runningSessions
				[], // 4. lastLog (empty → falls back to startedAt, which is >10min old)
				// isContainerAlive → inspect mock returns { running: false } (consumed here)
				// stale.agentServerId is set → continue, no markSessionFailedAfterContainerLoss
				[], // 5. maskinPlanRunning
				[], // 6. expiredPaused
				[], // 7. queuedRescueCandidates
				[], // 8. waitingStuck
				[], // 9. stuckStarting
				[], // 10. final queuedSessions
			]

			await (manager as unknown as { runWatchdog(): Promise<void> }).runWatchdog()

			expect(pauseSpy).not.toHaveBeenCalled()
			// No 'failed' update — agent-server sessions are deferred to the server's exit callback.
			const failedUpdate = calls.updates.find(
				(u): u is { status: string } =>
					typeof u === 'object' && u !== null && (u as { status?: string }).status === 'failed',
			)
			expect(failedUpdate).toBeUndefined()
		})
	})

	describe('unhealthy MCP server warning', () => {
		function initLine(servers: Array<{ name: string; status: string }>) {
			return JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: servers })
		}

		function systemInserts() {
			return calls.inserts.filter(
				(row): row is { stream: string; content: string } =>
					typeof row === 'object' &&
					row !== null &&
					(row as { stream?: string }).stream === 'system',
			)
		}

		// The production failure: the playwright MCP server never connected, so the agent had no browser
		// tools and nothing anywhere said so.
		it('writes a system log naming a server that never connected', async () => {
			const sessionId = randomUUID()
			await manager.appendRemoteSessionLogs(sessionId, [
				{
					stream: 'stdout',
					content: `${initLine([
						{ name: 'maskin', status: 'connected' },
						{ name: 'playwright', status: 'failed' },
					])}
`,
				},
			])

			const warnings = systemInserts().filter((r) => r.content.includes('did not connect'))
			expect(warnings).toHaveLength(1)
			expect(warnings[0].content).toContain('did not connect: playwright')
			expect(warnings[0].content).not.toContain('maskin')
		})

		// Regression guard: Docker delivers chunks, not lines. The init envelope
		// is emitted exactly once per session and is one of the largest lines
		// the runtime writes, so it can straddle a chunk boundary. Before the
		// remainder buffer, both halves failed to parse and the warning — the
		// entire point of this check — was lost with no trace.
		it('still warns when the init line is split across two chunks', async () => {
			const sessionId = randomUUID()
			const line = `${initLine([
				{ name: 'maskin', status: 'connected' },
				{ name: 'playwright', status: 'failed' },
			])}
`
			const cut = Math.floor(line.length / 2)
			const emit = (
				manager as unknown as {
					emitUnhealthyMcpWarningIfAny: (id: string, chunk: string) => Promise<void>
				}
			).emitUnhealthyMcpWarningIfAny.bind(manager)

			await emit(sessionId, line.slice(0, cut))
			expect(systemInserts().filter((r) => r.content.includes('did not connect'))).toHaveLength(0)

			await emit(sessionId, line.slice(cut))
			const warnings = systemInserts().filter((r) => r.content.includes('did not connect'))
			expect(warnings).toHaveLength(1)
			expect(warnings[0].content).toContain('did not connect: playwright')
		})

		// The stream re-attaches with `tail: 'all'` on resume and with a ~1s
		// `since` overlap after a transient drop, so the init line is replayed.
		// The warning should read once per session, not once per reconnect.
		it('warns only once when the init line is replayed', async () => {
			const sessionId = randomUUID()
			const chunk = `${initLine([{ name: 'playwright', status: 'failed' }])}
`
			const emit = (
				manager as unknown as {
					emitUnhealthyMcpWarningIfAny: (id: string, chunk: string) => Promise<void>
				}
			).emitUnhealthyMcpWarningIfAny.bind(manager)

			await emit(sessionId, chunk)
			await emit(sessionId, chunk)

			expect(systemInserts().filter((r) => r.content.includes('did not connect'))).toHaveLength(1)
		})

		it('stays silent when every server connected', async () => {
			const sessionId = randomUUID()
			await manager.appendRemoteSessionLogs(sessionId, [
				{
					stream: 'stdout',
					content: `${initLine([{ name: 'maskin', status: 'connected' }])}
`,
				},
			])
			expect(systemInserts().filter((r) => r.content.includes('did not connect'))).toHaveLength(0)
		})
	})

	describe('appendRemoteSessionLogs() — github tool-call cause_tag tagging', () => {
		// The classifier singleton is process-wide; import lazily so the mock
		// setup at the top of the file has taken effect first.
		type ClassifierModule = typeof import('../../lib/integrations/providers/github/log-classifier')
		let sessionGithubLogClassifier: ClassifierModule['sessionGithubLogClassifier']

		beforeAll(async () => {
			const mod = await import('../../lib/integrations/providers/github/log-classifier')
			sessionGithubLogClassifier = mod.sessionGithubLogClassifier
		})

		function registerFakeInstall(sessionId: string, ownerLower: string, installationId: string) {
			sessionGithubLogClassifier.registerSession(sessionId, [
				{
					ownerLoginLower: ownerLower,
					installationId,
					tokenMetadata: {
						token: 'ghs_test',
						installationId,
						mintedAt: new Date(Date.now() - 60_000),
					},
				},
			])
		}

		function findInserts(pred: (row: { stream?: string; content?: string }) => boolean) {
			return calls.inserts.filter(
				(row): row is { stream: string; content: string } =>
					typeof row === 'object' &&
					row !== null &&
					pred(row as { stream?: string; content?: string }),
			)
		}

		it('emits a system-stream cause_tag line for a failing github tool_result and passes non-github stdout through unchanged', async () => {
			const sessionId = randomUUID()
			registerFakeInstall(sessionId, 'sindre-ai', '4711')
			try {
				const toolUse = JSON.stringify({
					type: 'assistant',
					message: {
						content: [
							{
								type: 'tool_use',
								id: 'toolu_401',
								name: 'mcp__github-sindre-ai__get_issue',
								input: {},
							},
						],
					},
				})
				const toolResult = JSON.stringify({
					type: 'user',
					message: {
						content: [
							{
								type: 'tool_result',
								tool_use_id: 'toolu_401',
								content: 'GitHub API 401: Bad credentials',
								is_error: true,
							},
						],
					},
				})
				const nonGithub =
					'plain container stdout with no JSON envelope — must be persisted untouched'

				await manager.appendRemoteSessionLogs(sessionId, [
					{ stream: 'stdout', content: `${toolUse}\n` },
					{ stream: 'stdout', content: `${toolResult}\n` },
					{ stream: 'stdout', content: `${nonGithub}\n` },
				])

				const tagged = findInserts(
					(r) => r.stream === 'system' && (r.content ?? '').includes('cause_tag=401-unauth'),
				)
				expect(tagged).toHaveLength(1)
				expect(tagged[0].content).toContain('tool=mcp__github-sindre-ai__get_issue')
				expect(tagged[0].content).toContain('installation_id=4711')

				const stdoutPassthrough = findInserts(
					(r) => r.stream === 'stdout' && (r.content ?? '').includes(nonGithub),
				)
				expect(stdoutPassthrough).toHaveLength(1)
			} finally {
				sessionGithubLogClassifier.unregisterSession(sessionId)
			}
		})

		it('lands ≥4 distinct cause_tags across a seeded fault-injection sequence', async () => {
			const sessionId = randomUUID()
			registerFakeInstall(sessionId, 'sindre-ai', '4711')
			try {
				const faults: Array<[string, string, string]> = [
					['toolu_401', 'mcp__github-sindre-ai__get_issue', 'GitHub API 401: Bad credentials'],
					[
						'toolu_403',
						'mcp__github-sindre-ai__merge_pull_request',
						'GitHub API 403: Resource not accessible by integration',
					],
					[
						'toolu_422',
						'mcp__github-sindre-ai__create_pull_request_review',
						'GitHub API 422: Validation Failed — expected number for pull_number',
					],
					// Owner the session doesn't know about → hadToken:false → missing-token.
					[
						'toolu_missing',
						'mcp__github-unknown-org__list_issues',
						'GitHub API 401: Bad credentials',
					],
				]

				const lines: Array<{ stream: 'stdout'; content: string }> = []
				for (const [id, name, body] of faults) {
					lines.push({
						stream: 'stdout',
						content: `${JSON.stringify({
							type: 'assistant',
							message: {
								content: [{ type: 'tool_use', id, name, input: {} }],
							},
						})}\n`,
					})
					lines.push({
						stream: 'stdout',
						content: `${JSON.stringify({
							type: 'user',
							message: {
								content: [{ type: 'tool_result', tool_use_id: id, content: body, is_error: true }],
							},
						})}\n`,
					})
				}

				await manager.appendRemoteSessionLogs(sessionId, lines)

				const tags = findInserts(
					(r) => r.stream === 'system' && (r.content ?? '').includes('[github-cause-tag]'),
				)
					.map((r) => r.content.match(/cause_tag=([\w-]+)/)?.[1])
					.filter((t): t is string => Boolean(t))

				const distinct = new Set(tags)
				expect(distinct.size).toBeGreaterThanOrEqual(4)
				expect(distinct).toContain('401-unauth')
				expect(distinct).toContain('403-permission')
				expect(distinct).toContain('schema-validation')
				expect(distinct).toContain('missing-token')
			} finally {
				sessionGithubLogClassifier.unregisterSession(sessionId)
			}
		})

		it('does not emit a cause_tag for an unregistered session', async () => {
			const sessionId = randomUUID()
			const toolUse = JSON.stringify({
				type: 'assistant',
				message: {
					content: [
						{
							type: 'tool_use',
							id: 'toolu_x',
							name: 'mcp__github-sindre-ai__get_issue',
							input: {},
						},
					],
				},
			})
			const toolResult = JSON.stringify({
				type: 'user',
				message: {
					content: [
						{
							type: 'tool_result',
							tool_use_id: 'toolu_x',
							content: 'GitHub API 500: server error',
							is_error: true,
						},
					],
				},
			})
			await manager.appendRemoteSessionLogs(sessionId, [
				{ stream: 'stdout', content: `${toolUse}\n${toolResult}\n` },
			])
			const tagged = findInserts(
				(r) => r.stream === 'system' && (r.content ?? '').includes('[github-cause-tag]'),
			)
			expect(tagged).toHaveLength(0)
		})
	})

	describe('Keychain values in stored session logs', () => {
		// Fake values only. None of these is, or was ever, a real secret.
		const ENV_NAME = 'KEYCHAIN_BYO_APIKEY_FAKE'
		const FAKE_KEY = 'fake-key-0123456789-abcdefghij'
		const FAKE_PEM = [
			'-----BEGIN PRIVATE KEY-----',
			'FAKEFAKEFAKEfakefakefakeAAAA1111BBBB2222',
			'cccc3333DDDD4444eeee5555FFFF6666gggg7777',
			'-----END PRIVATE KEY-----',
		].join('\n')

		function storedContent(): string[] {
			return calls.inserts
				.filter((row): row is { content: string } => typeof row === 'object' && row !== null)
				.map((row) => String((row as { content?: unknown }).content ?? ''))
		}

		function printed(value: string): string[] {
			const toolResult = JSON.stringify({
				type: 'user',
				message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: value }] },
			})
			return [`raw: ${value}`, `${toolResult}\n`]
		}

		async function viaStream(sessionId: string, containerId: string, data: string[]) {
			;(
				manager as unknown as { activeSessions: Map<string, { tempDir: string }> }
			).activeSessions.set(sessionId, { tempDir: '/tmp/test' })
			mockContainerManager.logs.mockImplementationOnce(() => ({
				async *[Symbol.asyncIterator]() {
					for (const chunk of data) yield { stream: 'stdout' as const, data: chunk }
				},
			}))
			;(
				manager as unknown as { streamContainerLogs(sessionId: string, containerId: string): void }
			).streamContainerLogs(sessionId, containerId)
			await (
				manager as unknown as {
					activeSessions: Map<string, { logsDrained?: Promise<void> }>
				}
			).activeSessions.get(sessionId)?.logsDrained
		}

		const redactor = () =>
			import('../../lib/session-log-redactor').then((m) => m.sessionLogRedactor)

		it('stores neither the raw key nor its JSON-escaped form on the remote path', async () => {
			const sessionId = randomUUID()
			;(await redactor()).register(sessionId, { [ENV_NAME]: FAKE_KEY })
			try {
				await manager.appendRemoteSessionLogs(
					sessionId,
					printed(FAKE_KEY).map((content) => ({ stream: 'stdout' as const, content })),
				)
				const stored = storedContent().join('\n')
				expect(stored).not.toContain(FAKE_KEY)
				expect(stored).toContain(`[REDACTED · ${ENV_NAME}]`)
			} finally {
				;(await redactor()).forget(sessionId)
			}
		})

		it('stores neither the raw key nor its JSON-escaped form on the local Docker path', async () => {
			const sessionId = randomUUID()
			;(await redactor()).register(sessionId, { [ENV_NAME]: FAKE_KEY })
			try {
				await viaStream(sessionId, 'container-keychain-key', printed(FAKE_KEY))
				const stored = storedContent().join('\n')
				expect(stored).not.toContain(FAKE_KEY)
				expect(stored).toContain(`[REDACTED · ${ENV_NAME}]`)
			} finally {
				;(await redactor()).forget(sessionId)
			}
		})

		it('stores no body line of a multi-line key printed in full, on both paths', async () => {
			const sessionId = randomUUID()
			;(await redactor()).register(sessionId, { [ENV_NAME]: FAKE_PEM })
			try {
				await manager.appendRemoteSessionLogs(
					sessionId,
					[...printed(FAKE_PEM), ...FAKE_PEM.split('\n')].map((content) => ({
						stream: 'stdout' as const,
						content,
					})),
				)
				await viaStream(sessionId, 'container-keychain-pem', [
					...printed(FAKE_PEM),
					...FAKE_PEM.split('\n'),
				])
				const stored = storedContent().join('\n')
				expect(stored).not.toContain('FAKEFAKEFAKE')
				expect(stored).not.toContain('cccc3333')
				expect(stored).not.toContain('BEGIN PRIVATE KEY')
			} finally {
				;(await redactor()).forget(sessionId)
			}
		})

		it('stores the lines of a session that was given no key unchanged, on both paths', async () => {
			const sessionId = randomUUID()
			const lines = [`raw: ${FAKE_KEY}`, '{"usage":{"input_tokens":12}}\n']
			await manager.appendRemoteSessionLogs(
				sessionId,
				lines.map((content) => ({ stream: 'stdout' as const, content })),
			)
			await viaStream(sessionId, 'container-keychain-none', lines)
			const stored = storedContent().filter((c) => lines.includes(c))
			expect(stored).toEqual([...lines, ...lines])
		})
	})

	describe('streamContainerLogs() — reconnect on transient stream drop', () => {
		it('falls back to tail:0 when no chunk was ever ingested, writes a drop marker, and does not surface the "interrupted" sentinel', async () => {
			// Regression guard for the false-positive auto-pause bug: when
			// dockerode's logs(follow:true) connection drops mid-session,
			// `session_logs` stops growing and the 10-min idle watchdog
			// previously mistook the silence for an idle agent and force-paused
			// a still-running container. The reconnect loop must transparently
			// recover so the watchdog never sees a stale `lastLog` row, and
			// must NOT write the "Log stream interrupted" system log on a
			// single transient drop.
			const sessionId = 'sess-reconnect'

			// streamContainerLogs only attaches `logsDrained` if there's an
			// existing activeSessions entry, so seed one.
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; logsDrained?: Promise<void> }>
				}
			).activeSessions.set(sessionId, { tempDir: '/tmp/test' })

			// First connect throws before any chunk arrives (simulating a socket
			// drop), second connect yields one chunk and ends naturally.
			mockContainerManager.logs.mockImplementationOnce(() => ({
				[Symbol.asyncIterator]() {
					return { next: () => Promise.reject(new Error('socket closed mid-stream')) }
				},
			}))
			mockContainerManager.logs.mockImplementationOnce(() => ({
				async *[Symbol.asyncIterator]() {
					yield { stream: 'stdout' as const, data: 'recovered-chunk' }
				},
			}))
			// Container is still alive between attempts — reconnect must proceed.
			mockContainerManager.inspect.mockResolvedValueOnce({ running: true, exitCode: null })

			vi.useFakeTimers()
			try {
				;(
					manager as unknown as {
						streamContainerLogs(sessionId: string, containerId: string): void
					}
				).streamContainerLogs(sessionId, 'container-reconnect')

				const drained = (
					manager as unknown as {
						activeSessions: Map<string, { logsDrained?: Promise<void> }>
					}
				).activeSessions.get(sessionId)?.logsDrained
				expect(drained).toBeDefined()

				// Advances the 2s reconnect setTimeout plus any chained microtasks.
				await vi.runAllTimersAsync()
				await drained
			} finally {
				vi.useRealTimers()
			}

			// Two calls: first replays history (`{}`); second reattaches — since no
			// chunk was ever ingested there's no timestamp to backfill from, so it
			// falls back to `tail: 0` rather than duplicating everything.
			expect(mockContainerManager.logs).toHaveBeenCalledTimes(2)
			expect(mockContainerManager.logs).toHaveBeenNthCalledWith(1, 'container-reconnect', true, {})
			expect(mockContainerManager.logs).toHaveBeenNthCalledWith(2, 'container-reconnect', true, {
				tail: 0,
			})

			// The "Log stream interrupted" sentinel is reserved for genuine
			// exhaustion of reconnects; a single transient drop must not write it.
			const interrupted = calls.inserts.find(
				(i): i is { stream: string; content: string } =>
					typeof i === 'object' &&
					i !== null &&
					(i as { stream?: string }).stream === 'system' &&
					String((i as { content?: string }).content ?? '').includes('Log stream interrupted'),
			)
			expect(interrupted).toBeUndefined()

			// A drop is now visible even when the reconnect itself succeeds.
			const dropped = calls.inserts.find(
				(i): i is { stream: string; content: string } =>
					typeof i === 'object' &&
					i !== null &&
					(i as { stream?: string }).stream === 'system' &&
					String((i as { content?: string }).content ?? '').includes('Log stream dropped'),
			)
			expect(dropped).toBeDefined()

			// The recovered chunk from the second attempt is persisted, which
			// is what keeps the idle watchdog's `lastLog` heuristic honest.
			const recovered = calls.inserts.find(
				(i): i is { stream: string; content: string } =>
					typeof i === 'object' &&
					i !== null &&
					(i as { stream?: string }).stream === 'stdout' &&
					(i as { content?: string }).content === 'recovered-chunk',
			)
			expect(recovered).toBeDefined()
		})

		it('backfills via sinceUnixSec from the last ingested chunk when a drop happens mid-stream', async () => {
			const sessionId = 'sess-reconnect-backfill'
			const FIXED_TIME_MS = 1_700_000_000_000
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; logsDrained?: Promise<void> }>
				}
			).activeSessions.set(sessionId, { tempDir: '/tmp/test' })

			// First connect delivers a chunk, then the connection drops. Second
			// connect recovers.
			mockContainerManager.logs.mockImplementationOnce(() => ({
				async *[Symbol.asyncIterator]() {
					yield { stream: 'stdout' as const, data: 'first-chunk' }
					throw new Error('socket closed mid-stream')
				},
			}))
			mockContainerManager.logs.mockImplementationOnce(() => ({
				async *[Symbol.asyncIterator]() {
					yield { stream: 'stdout' as const, data: 'recovered-chunk' }
				},
			}))
			mockContainerManager.inspect.mockResolvedValueOnce({ running: true, exitCode: null })

			vi.useFakeTimers()
			vi.setSystemTime(FIXED_TIME_MS)
			try {
				;(
					manager as unknown as {
						streamContainerLogs(sessionId: string, containerId: string): void
					}
				).streamContainerLogs(sessionId, 'container-backfill')

				const drained = (
					manager as unknown as {
						activeSessions: Map<string, { logsDrained?: Promise<void> }>
					}
				).activeSessions.get(sessionId)?.logsDrained
				expect(drained).toBeDefined()

				await vi.runAllTimersAsync()
				await drained
			} finally {
				vi.useRealTimers()
			}

			// Second call backfills from the last successfully-ingested chunk's
			// timestamp instead of jumping to "now".
			expect(mockContainerManager.logs).toHaveBeenCalledTimes(2)
			expect(mockContainerManager.logs).toHaveBeenNthCalledWith(1, 'container-backfill', true, {})
			expect(mockContainerManager.logs).toHaveBeenNthCalledWith(2, 'container-backfill', true, {
				sinceUnixSec: Math.floor(FIXED_TIME_MS / 1000),
			})

			const dropped = calls.inserts.find(
				(i): i is { stream: string; content: string } =>
					typeof i === 'object' &&
					i !== null &&
					(i as { stream?: string }).stream === 'system' &&
					String((i as { content?: string }).content ?? '').includes('Log stream dropped'),
			)
			expect(dropped).toBeDefined()
			expect(dropped?.content).toContain(new Date(FIXED_TIME_MS).toISOString())
		})
	})

	describe('handleCompletion() — agentState sync', () => {
		beforeEach(() => {
			vi.spyOn(AgentStorageManager.prototype, 'pushAgentFiles').mockResolvedValue(undefined)
			mockClassifyCreditExhaustion.mockReturnValue(null)
		})

		it('sets agentState to idle when session completes (exitCode 0)', async () => {
			const session = buildSession({ status: 'running' })
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, { tempDir: '/tmp/test', stdoutTail: '' })

			mockResults.selectQueue = [
				[session], // handleCompletion: load session
				[], // accumulateSessionUsage: usage watermark
				[], // sumUncountedResultUsage: resume marker
				[], // sumUncountedResultUsage: result rows
				[], // sumAssistantUsage fallback
				[session], // settleSession's own SELECT of the row
			]

			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 0)

			const actorUpdate = calls.updates.find(
				(u): u is Record<string, unknown> =>
					typeof u === 'object' && u !== null && 'agentState' in (u as Record<string, unknown>),
			)
			expect(actorUpdate?.agentState).toBe('idle')
		})

		it('sets agentState to failed when session fails (exitCode non-zero)', async () => {
			const session = buildSession({ status: 'running' })
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, { tempDir: '/tmp/test', stdoutTail: '' })

			mockResults.selectQueue = [
				[session], // handleCompletion: load session
				[], // accumulateSessionUsage: usage watermark
				[], // sumUncountedResultUsage: resume marker
				[], // sumUncountedResultUsage: result rows
				[], // sumAssistantUsage fallback
				[session], // settleSession's own SELECT of the row
			]

			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 1)

			const actorUpdate = calls.updates.find(
				(u): u is Record<string, unknown> =>
					typeof u === 'object' && u !== null && 'agentState' in (u as Record<string, unknown>),
			)
			expect(actorUpdate?.agentState).toBe('failed')
		})

		it('does not touch agentState when the agent has another active session', async () => {
			const session = buildSession({ status: 'running' })
			const otherSession = buildSession({ actorId: session.actorId, status: 'running' })
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, { tempDir: '/tmp/test', stdoutTail: '' })

			mockResults.selectQueue = [
				[session], // handleCompletion: load session
				[], // accumulateSessionUsage: usage watermark
				[], // sumUncountedResultUsage: resume marker
				[], // sumUncountedResultUsage: result rows
				[], // sumAssistantUsage fallback
				[session], // settleSession's own SELECT of the row
				[otherSession], // hasOtherActiveSessions: agent still has live work
			]

			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 0)

			const actorUpdate = calls.updates.find(
				(u): u is Record<string, unknown> =>
					typeof u === 'object' && u !== null && 'agentState' in (u as Record<string, unknown>),
			)
			expect(actorUpdate).toBeUndefined()
		})
	})

	describe('handleCompletion() — credit-exhaustion classification', () => {
		const knownReason = {
			provider: 'anthropic',
			reason_code: 'billing_error',
			human_message: 'Anthropic billing error — credit balance may be exhausted',
			http_status: 402,
			reset_at: null,
			verbatim_output: null,
		}

		beforeEach(() => {
			vi.spyOn(AgentStorageManager.prototype, 'pushAgentFiles').mockResolvedValue(undefined)
			mockClassifyCreditExhaustion.mockReturnValue(knownReason)
		})

		afterEach(() => {
			vi.unstubAllEnvs()
		})

		it('writes failure_reason to both the DB result payload and the event data payload', async () => {
			const session = buildSession({ status: 'running' })
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, {
				tempDir: '/tmp/test',
				stdoutTail: 'billing_error',
			})

			mockResults.selectQueue = [
				[session], // handleCompletion: load session
				[], // accumulateSessionUsage: usage watermark
				[], // sumUncountedResultUsage: resume marker
				[], // sumUncountedResultUsage: result rows
				[], // sumAssistantUsage fallback
				[session], // settleSession's own SELECT of the row
			]
			// The CAS update inside settleSession must return the row for the flip to land.
			mockResults.updateQueue = [[{ id: session.id }]]

			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 1)

			// DB sessions.result must contain failure_reason
			const sessionUpdate = calls.updates.find(
				(u): u is { result: { exit_code: number; failure_reason: unknown } } =>
					typeof u === 'object' &&
					u !== null &&
					'result' in (u as Record<string, unknown>) &&
					typeof (u as Record<string, unknown>).result === 'object',
			)
			expect(sessionUpdate?.result).toMatchObject({ failure_reason: knownReason })

			// Event insert data must contain failure_reason
			const eventInsert = calls.inserts.find(
				(i): i is { action: string; data: { exit_code: number; failure_reason: unknown } } =>
					typeof i === 'object' &&
					i !== null &&
					typeof (i as Record<string, unknown>).action === 'string' &&
					(i as { action: string }).action.startsWith('session_'),
			)
			expect(eventInsert?.data).toMatchObject({ failure_reason: knownReason })
		})

		it('omits failure_reason when exitCode is 0 and no credit signal is present', async () => {
			const session = buildSession({ status: 'running' })
			mockClassifyCreditExhaustion.mockReturnValue(null)
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, { tempDir: '/tmp/test', stdoutTail: '' })

			mockResults.selectQueue = [[session], [], [], [], [], [session]]
			mockResults.updateQueue = [[{ id: session.id }]]

			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 0)

			expect(mockClassifyCreditExhaustion).toHaveBeenCalledWith('', {
				includeAmbiguousSignals: false,
			})
			const sessionUpdate = calls.updates.find(
				(u): u is Record<string, unknown> =>
					typeof u === 'object' && u !== null && 'result' in (u as Record<string, unknown>),
			)
			expect(sessionUpdate?.result as Record<string, unknown>).not.toHaveProperty('failure_reason')
		})

		it('does not fail a successful session on an ambiguous credit-exhaustion substring', async () => {
			// Regression test: exitCode 0 must not run the ambiguous (bare-substring)
			// classifier branches — only the literal CLI banner strings can fail a
			// clean exit. Simulate the real classifier's behavior for this input via
			// the mock: since `includeAmbiguousSignals` will be false for exitCode 0,
			// the classifier must return null even though `stdoutTail` contains a
			// substring ('billing_error') that would match an ambiguous signal.
			const session = buildSession({ status: 'running' })
			mockClassifyCreditExhaustion.mockImplementation(
				(_tail: string, options?: { includeAmbiguousSignals?: boolean }) =>
					options?.includeAmbiguousSignals === false ? null : knownReason,
			)
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, {
				tempDir: '/tmp/test',
				stdoutTail: 'Tool result: {"error":"billing_error: connection refused"}',
			})

			mockResults.selectQueue = [[session], [], [], [], [], [session]]
			mockResults.updateQueue = [[{ id: session.id }]]

			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 0)

			expect(mockClassifyCreditExhaustion).toHaveBeenCalledWith(
				'Tool result: {"error":"billing_error: connection refused"}',
				{ includeAmbiguousSignals: false },
			)
			const sessionUpdate = calls.updates.find(
				(u): u is { status: string; result: Record<string, unknown> } =>
					typeof u === 'object' &&
					u !== null &&
					'status' in (u as Record<string, unknown>) &&
					'result' in (u as Record<string, unknown>),
			)
			expect(sessionUpdate).toMatchObject({ status: 'completed' })
			expect(sessionUpdate?.result).not.toHaveProperty('failure_reason')
		})

		it('marks exitCode 0 sessions failed when Claude prints a limit banner', async () => {
			const session = buildSession({ status: 'running' })
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, {
				tempDir: '/tmp/test',
				stdoutTail: "You've hit your limit · resets 3:20pm (UTC)",
			})

			mockResults.selectQueue = [[session], [], [], [], [], [session]]
			mockResults.updateQueue = [[{ id: session.id }]]

			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 0)

			expect(mockClassifyCreditExhaustion).toHaveBeenCalledWith(
				"You've hit your limit · resets 3:20pm (UTC)",
				{ includeAmbiguousSignals: false },
			)
			const sessionUpdate = calls.updates.find(
				(u): u is { status: string; result: { exit_code: number; failure_reason: unknown } } =>
					typeof u === 'object' &&
					u !== null &&
					'status' in (u as Record<string, unknown>) &&
					'result' in (u as Record<string, unknown>),
			)
			expect(sessionUpdate).toMatchObject({
				status: 'failed',
				result: { exit_code: 0, failure_reason: knownReason },
			})
			const eventInsert = calls.inserts.find(
				(i): i is { action: string; data: { exit_code: number; failure_reason: unknown } } =>
					typeof i === 'object' &&
					i !== null &&
					(i as { action?: string }).action === 'session_failed',
			)
			expect(eventInsert?.data).toMatchObject({ exit_code: 0, failure_reason: knownReason })
		})

		it('fails over primary OAuth runtime limits to backup and starts one retry session', async () => {
			vi.stubEnv('MASKIN_CLAUDE_FAILOVER_ENABLED', 'true')
			const session = buildSession({
				status: 'running',
				config: { llm_route: 'claude_oauth', llm_oauth_slot: 'primary' },
			})
			const retrySession = buildSession({
				workspaceId: session.workspaceId,
				actorId: session.actorId,
				createdBy: session.createdBy,
				status: 'pending',
				sourceSessionId: session.id,
				config: {
					llm_route: 'claude_oauth',
					llm_oauth_slot: 'backup',
					claude_oauth_runtime_failover_retry_of: session.id,
				},
			})
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, {
				tempDir: '/tmp/test',
				stdoutTail:
					'{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour"}}\nYou\'ve hit your limit · resets 3:20pm (UTC)',
			})
			const startSpy = vi.spyOn(manager, 'startSession').mockResolvedValue(undefined)

			mockResults.selectQueue = [
				[session], // handleCompletion: load session
				[], // accumulateSessionUsage: usage watermark
				[], // sumUncountedResultUsage: resume marker
				[], // sumUncountedResultUsage: result rows
				[], // sumAssistantUsage fallback
				[session], // settleSession's own SELECT of the row
				[], // hasOtherActiveSessions
				[], // existing runtime failover retry lookup
				[
					{
						id: session.workspaceId,
						settings: {
							claude_oauth: {
								primary: {
									encryptedAccessToken: 'primary-access',
									encryptedRefreshToken: 'primary-refresh',
									expiresAt: 1_800_000_000_000,
								},
								backup: {
									encryptedAccessToken: 'backup-access',
									encryptedRefreshToken: 'backup-refresh',
									expiresAt: 1_900_000_000_000,
								},
							},
						},
					},
				], // recordRuntimeClaudeOAuthFailover locked workspace read
			]
			mockResults.insertQueue = [
				[], // completion event (written by settleSession)
				[], // failover event
				[], // retry notice system log
				[retrySession], // createSession row insert
				[], // createSession event
				[], // terminal system log
			]
			// The CAS update inside settleSession must return the row for the flip to land.
			mockResults.updateQueue = [[{ id: session.id }]]

			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 0)

			const failoverUpdate = calls.updates.find(
				(u): u is { settings: { claude_oauth: { failover: { active_slot: string } } } } =>
					typeof u === 'object' &&
					u !== null &&
					typeof (u as { settings?: unknown }).settings === 'object' &&
					Boolean(
						(
							(u as { settings: { claude_oauth?: { failover?: unknown } } }).settings.claude_oauth
								?.failover as Record<string, unknown> | undefined
						)?.active_slot,
					),
			)
			expect(failoverUpdate?.settings.claude_oauth.failover).toMatchObject({
				active_slot: 'backup',
				last_classified_reason: 'quota_exhausted_5h',
			})
			const retryInsert = calls.inserts.find(
				(i): i is { config: Record<string, unknown>; actionPrompt: string } =>
					typeof i === 'object' &&
					i !== null &&
					(i as { actionPrompt?: unknown }).actionPrompt === session.actionPrompt,
			)
			expect(retryInsert?.config).toMatchObject({
				llm_oauth_slot: 'backup',
				claude_oauth_runtime_failover_retry_of: session.id,
			})
			expect(retryInsert).toMatchObject({ sourceSessionId: session.id })
			expect(startSpy).toHaveBeenCalledWith(retrySession.id)
		})

		describe('auth error at access-token expiry (refresh token withheld from the container)', () => {
			const expiredAt = Date.now() - 5 * 60 * 1000
			const workspaceWithTwoSlots = (workspaceId: string) => ({
				id: workspaceId,
				settings: {
					claude_oauth: {
						primary: {
							encryptedAccessToken: 'primary-access',
							encryptedRefreshToken: 'primary-refresh',
							expiresAt: 1_800_000_000_000,
						},
						backup: {
							encryptedAccessToken: 'backup-access',
							encryptedRefreshToken: 'backup-refresh',
							expiresAt: 1_900_000_000_000,
						},
					},
				},
			})

			async function settleWithNotLoggedIn(config: Record<string, unknown>) {
				vi.stubEnv('MASKIN_CLAUDE_FAILOVER_ENABLED', 'true')
				mockClassifyCreditExhaustion.mockReturnValue({
					provider: 'anthropic',
					reason_code: 'not_logged_in',
					human_message: 'Claude credentials not connected',
					http_status: null,
					reset_at: null,
					verbatim_output: 'Not logged in',
				})
				const session = buildSession({ status: 'running', config })
				;(
					manager as unknown as {
						activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
					}
				).activeSessions.set(session.id, {
					tempDir: '/tmp/test',
					stdoutTail: 'Not logged in · Please run /login',
				})
				const startSpy = vi.spyOn(manager, 'startSession').mockResolvedValue(undefined)
				mockResults.selectQueue = [
					[session], // handleCompletion: load session
					[], // accumulateSessionUsage: usage watermark
					[], // sumUncountedResultUsage: resume marker
					[], // sumUncountedResultUsage: result rows
					[], // sumAssistantUsage fallback
					[session], // settleSession's own SELECT of the row
					[], // hasOtherActiveSessions
					[], // existing runtime failover retry lookup
					[workspaceWithTwoSlots(session.workspaceId)], // locked workspace read
				]
				mockResults.insertQueue = [[], [], [], [], [], []]
				mockResults.updateQueue = [[{ id: session.id }]]
				await (
					manager as unknown as {
						handleCompletion(
							sessionId: string,
							containerId: string,
							exitCode: number,
						): Promise<void>
					}
				).handleCompletion(session.id, 'container-abc', 1)
				const movedSlot = calls.updates.some(
					(u) =>
						typeof u === 'object' &&
						u !== null &&
						Boolean(
							(u as { settings?: { claude_oauth?: { failover?: { active_slot?: string } } } })
								.settings?.claude_oauth?.failover?.active_slot,
						),
				)
				return { movedSlot, startSpy }
			}

			describe('interactive turn failover', () => {
				async function failOver(config: Record<string, unknown>) {
					vi.stubEnv('MASKIN_CLAUDE_FAILOVER_ENABLED', 'true')
					const session = buildSession({ status: 'running', config })
					mockResults.selectQueue = [
						[session], // failOverInteractiveSession: load session
						[workspaceWithTwoSlots(session.workspaceId)], // locked workspace read
					]
					mockResults.insertQueue = [[], []]
					const movedTo = await (
						manager as unknown as {
							failOverInteractiveSession(sessionId: string, reason: string): Promise<string | null>
						}
					).failOverInteractiveSession(session.id, 'not_logged_in')
					return movedTo
				}

				it('leaves the slot alone when the turn failed after the access token expired', async () => {
					expect(
						await failOver({
							llm_route: 'claude_oauth',
							llm_oauth_slot: 'primary',
							claude_oauth_expires_at: expiredAt,
						}),
					).toBeNull()
				})

				it('still moves to the next slot when the credential was rejected well before expiry', async () => {
					expect(
						await failOver({
							llm_route: 'claude_oauth',
							llm_oauth_slot: 'primary',
							claude_oauth_expires_at: Date.now() + 3 * 60 * 60 * 1000,
						}),
					).toBe('backup')
				})
			})

			it('does not move the workspace off the slot or start a retry when the session ended after its expiry', async () => {
				const { movedSlot, startSpy } = await settleWithNotLoggedIn({
					llm_route: 'claude_oauth',
					llm_oauth_slot: 'primary',
					claude_oauth_expires_at: expiredAt,
				})

				expect(movedSlot).toBe(false)
				expect(startSpy).not.toHaveBeenCalled()
			})

			it('still fails over a rejected credential when the access token had hours left', async () => {
				const { movedSlot } = await settleWithNotLoggedIn({
					llm_route: 'claude_oauth',
					llm_oauth_slot: 'primary',
					claude_oauth_expires_at: Date.now() + 3 * 60 * 60 * 1000,
				})

				expect(movedSlot).toBe(true)
			})

			it('still fails over when the session carries no expiry stamp (flag off)', async () => {
				const { movedSlot } = await settleWithNotLoggedIn({
					llm_route: 'claude_oauth',
					llm_oauth_slot: 'primary',
				})

				expect(movedSlot).toBe(true)
			})
		})

		it('records backup OAuth runtime limits without starting another retry session', async () => {
			vi.stubEnv('MASKIN_CLAUDE_FAILOVER_ENABLED', 'true')
			const sourceSessionId = randomUUID()
			const session = buildSession({
				status: 'running',
				sourceSessionId,
				config: {
					llm_route: 'claude_oauth',
					llm_oauth_slot: 'backup',
					claude_oauth_runtime_failover_retry_of: sourceSessionId,
				},
			})
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, {
				tempDir: '/tmp/test',
				stdoutTail:
					'{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour"}}\nYou\'ve hit your limit · resets 3:20pm (UTC)',
			})
			const startSpy = vi.spyOn(manager, 'startSession').mockResolvedValue(undefined)

			// The workspace row is read twice on this path: once to look for a
			// slot after `backup` in the chain (there is none — that is what
			// makes it exhausted), then again to record the exhaustion.
			const exhaustedWorkspace = {
				id: session.workspaceId,
				settings: {
					claude_oauth: {
						primary: {
							encryptedAccessToken: 'primary-access',
							encryptedRefreshToken: 'primary-refresh',
							expiresAt: 1_800_000_000_000,
						},
						backup: {
							encryptedAccessToken: 'backup-access',
							encryptedRefreshToken: 'backup-refresh',
							expiresAt: 1_900_000_000_000,
						},
						failover: {
							active_slot: 'backup',
							last_primary_failure_at: 1_783_005_600_000,
							last_classified_reason: 'quota_exhausted_5h',
						},
					},
				},
			}
			mockResults.selectQueue = [
				[session], // handleCompletion: load session
				[], // accumulateSessionUsage: usage watermark
				[], // sumUncountedResultUsage: resume marker
				[], // sumUncountedResultUsage: result rows
				[], // sumAssistantUsage fallback
				[session], // settleSession's own SELECT of the row
				[], // hasOtherActiveSessions
				[], // existing retry-of-this-session lookup (none)
				[exhaustedWorkspace], // recordRuntimeClaudeOAuthFailover locked read
				[exhaustedWorkspace], // recordRuntimeClaudeOAuthBackupExhausted locked read
			]
			mockResults.insertQueue = [
				[], // completion event (written by settleSession)
				[], // backup exhausted event
				[], // backup exhausted system log
				[], // terminal system log
			]
			// The CAS update inside settleSession must return the row for the flip to land.
			mockResults.updateQueue = [[{ id: session.id }]]

			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 0)

			const backupUpdate = calls.updates.find(
				(
					u,
				): u is {
					settings: {
						claude_oauth: {
							failover: {
								active_slot: string
								last_backup_classified_reason: string
							}
						}
					}
				} =>
					typeof u === 'object' &&
					u !== null &&
					typeof (u as { settings?: unknown }).settings === 'object' &&
					Boolean(
						(
							(u as { settings: { claude_oauth?: { failover?: unknown } } }).settings.claude_oauth
								?.failover as Record<string, unknown> | undefined
						)?.last_backup_classified_reason,
					),
			)
			expect(backupUpdate?.settings.claude_oauth.failover).toMatchObject({
				active_slot: 'backup',
				last_classified_reason: 'quota_exhausted_5h',
				last_backup_classified_reason: 'quota_exhausted_5h',
			})
			const backupEvent = calls.inserts.find(
				(i): i is { action: string; data: { source_session_id: string } } =>
					typeof i === 'object' &&
					i !== null &&
					(i as { action?: string }).action === 'claude_subscription_backup_exhausted',
			)
			expect(backupEvent?.data).toMatchObject({ source_session_id: session.id })
			const retryInsert = calls.inserts.find(
				(i): i is { config: Record<string, unknown>; actionPrompt: string } =>
					typeof i === 'object' &&
					i !== null &&
					(i as { actionPrompt?: unknown }).actionPrompt === session.actionPrompt,
			)
			expect(retryInsert).toBeUndefined()
			expect(startSpy).not.toHaveBeenCalled()
		})

		it('does not fail over to backup on a runtime limit when the failover flag is off', async () => {
			// Regression test: MASKIN_CLAUDE_FAILOVER_ENABLED gates session-start
			// failover (resolveClaudeCredentialsWithFailover) but previously did
			// NOT gate this runtime mid-session retry path — an operator using
			// the flag as an incident kill-switch would still see failover
			// triggered here. Flag flipped to `false` explicitly (it defaults on).
			vi.stubEnv('MASKIN_CLAUDE_FAILOVER_ENABLED', 'false')
			const session = buildSession({
				status: 'running',
				config: { llm_route: 'claude_oauth', llm_oauth_slot: 'primary' },
			})
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, {
				tempDir: '/tmp/test',
				stdoutTail:
					'{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour"}}\nYou\'ve hit your limit · resets 3:20pm (UTC)',
			})
			const startSpy = vi.spyOn(manager, 'startSession').mockResolvedValue(undefined)

			mockResults.selectQueue = [
				[session], // handleCompletion: load session
				[], // accumulateSessionUsage: usage watermark
				[], // sumUncountedResultUsage: resume marker
				[], // sumUncountedResultUsage: result rows
				[], // sumAssistantUsage fallback
				[session], // settleSession's own SELECT of the row
				[], // hasOtherActiveSessions
			]
			mockResults.insertQueue = [
				[], // completion event (written by settleSession)
				[], // terminal system log
			]
			// The CAS update inside settleSession must return the row for the flip to land.
			mockResults.updateQueue = [[{ id: session.id }]]

			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 0)

			const failoverUpdate = calls.updates.find(
				(u): u is { settings: { claude_oauth?: { failover?: unknown } } } =>
					typeof u === 'object' &&
					u !== null &&
					typeof (u as { settings?: unknown }).settings === 'object' &&
					Boolean(
						(u as { settings: { claude_oauth?: { failover?: unknown } } }).settings.claude_oauth
							?.failover,
					),
			)
			expect(failoverUpdate).toBeUndefined()
			const failoverEvent = calls.inserts.find(
				(i): i is { action: string } =>
					typeof i === 'object' &&
					i !== null &&
					((i as { action?: string }).action === 'claude_subscription_failover_triggered' ||
						(i as { action?: string }).action === 'claude_subscription_backup_exhausted'),
			)
			expect(failoverEvent).toBeUndefined()
			const retryInsert = calls.inserts.find(
				(i): i is { config: Record<string, unknown>; actionPrompt: string } =>
					typeof i === 'object' &&
					i !== null &&
					(i as { actionPrompt?: unknown }).actionPrompt === session.actionPrompt,
			)
			expect(retryInsert).toBeUndefined()
			expect(startSpy).not.toHaveBeenCalled()
		})

		it('does not call classifier when exitCode is null (OOM kill)', async () => {
			const session = buildSession({ status: 'running' })
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, { tempDir: '/tmp/test', stdoutTail: '' })

			mockResults.selectQueue = [[session], [], [], [], [], [session]]

			await (
				manager as unknown as {
					handleCompletion(
						sessionId: string,
						containerId: string,
						exitCode: number | null,
					): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', null)

			expect(mockClassifyCreditExhaustion).not.toHaveBeenCalled()
		})
	})

	describe('handleCompletion() — budget-stopped sessions', () => {
		beforeEach(() => {
			vi.spyOn(AgentStorageManager.prototype, 'pushAgentFiles').mockResolvedValue(undefined)
			mockClassifyCreditExhaustion.mockReturnValue(null)
		})

		it('synthesizes a plan_cap_exceeded failure_reason from the reason enforceRunningSessionBudget recorded', async () => {
			const session = buildSession({ status: 'running' })
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, { tempDir: '/tmp/test', stdoutTail: '' })
			;(manager as unknown as { budgetStopped: Map<string, string> }).budgetStopped.set(
				session.id,
				'your plan is used up',
			)

			// 3rd entry: settleSession's own SELECT of the row; the CAS update then flips it.
			mockResults.selectQueue = [[session], [], [], [], [], [session]]
			mockResults.updateQueue = [[{ id: session.id }]]

			// 143 = SIGTERM, the exit code stopSession()'s container kill produces —
			// carries no stdout signal for classifyCreditExhaustion to classify.
			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 143)

			const expectedReason = {
				provider: 'maskin',
				reason_code: 'plan_cap_exceeded',
				human_message: 'Session stopped — your plan is used up.',
				http_status: null,
				reset_at: null,
				verbatim_output: null,
			}

			const sessionUpdate = calls.updates.find(
				(u): u is { status: string; result: Record<string, unknown> } =>
					typeof u === 'object' &&
					u !== null &&
					'status' in (u as Record<string, unknown>) &&
					'result' in (u as Record<string, unknown>),
			)
			expect(sessionUpdate).toMatchObject({
				status: 'failed',
				result: { exit_code: 143, failure_reason: expectedReason },
			})

			const eventInsert = calls.inserts.find(
				(i): i is { action: string; data: Record<string, unknown> } =>
					typeof i === 'object' &&
					i !== null &&
					(i as { action?: string }).action === 'session_failed',
			)
			expect(eventInsert?.data).toMatchObject({ failure_reason: expectedReason })

			// The map entry is consumed — a later, unrelated completion for the
			// same session id (e.g. a retried session reusing nothing, purely
			// hypothetical here) must not replay a stale reason.
			expect(
				(manager as unknown as { budgetStopped: Map<string, string> }).budgetStopped.has(
					session.id,
				),
			).toBe(false)
		})

		it('leaves a normal (non-budget-stopped) failure unaffected', async () => {
			const session = buildSession({ status: 'running' })
			;(
				manager as unknown as {
					activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
				}
			).activeSessions.set(session.id, { tempDir: '/tmp/test', stdoutTail: '' })

			// 3rd entry: settleSession's own SELECT of the row; the CAS update then flips it.
			mockResults.selectQueue = [[session], [], [], [], [], [session]]
			mockResults.updateQueue = [[{ id: session.id }]]

			await (
				manager as unknown as {
					handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
				}
			).handleCompletion(session.id, 'container-abc', 1)

			const sessionUpdate = calls.updates.find(
				(u): u is { status: string; result: Record<string, unknown> } =>
					typeof u === 'object' &&
					u !== null &&
					'status' in (u as Record<string, unknown>) &&
					'result' in (u as Record<string, unknown>),
			)
			// Nothing recognised the exit, so it is saved with the explicit unclassified reason
			// (never bare), not with a budget or credit reason.
			expect(sessionUpdate).toMatchObject({
				status: 'failed',
				result: { exit_code: 1, failure_reason: { reason_code: 'unclassified' } },
			})
		})
	})

	describe('handleCompletion() — user stop', () => {
		beforeEach(() => {
			vi.spyOn(AgentStorageManager.prototype, 'pushAgentFiles').mockResolvedValue(undefined)
			mockClassifyCreditExhaustion.mockReturnValue(null)
		})

		type Internals = {
			activeSessions: Map<string, { tempDir: string; stdoutTail?: string }>
			stopRequested: Set<string>
			budgetStopped: Map<string, string>
			handleCompletion(sessionId: string, containerId: string, exitCode: number): Promise<void>
		}

		function arm(session: { id: string }) {
			const internals = manager as unknown as Internals
			internals.activeSessions.set(session.id, { tempDir: '/tmp/test', stdoutTail: '' })
			mockResults.selectQueue = [
				[session], // handleCompletion: load session
				[], // accumulateSessionUsage: usage watermark
				[], // sumUncountedResultUsage: resume marker
				[], // sumUncountedResultUsage: result rows
				[], // sumAssistantUsage fallback
				[session], // settleSession's own SELECT of the row
			]
			mockResults.updateQueue = [[{ id: session.id }]]
			return internals
		}

		it('stores a stop the user asked for as user_stopped, with one session_stopped event', async () => {
			const session = buildSession({ status: 'running' })
			const internals = arm(session)
			internals.stopRequested.add(session.id)

			// 143 = SIGTERM, the exit code stopSession()'s container kill produces.
			await internals.handleCompletion(session.id, 'container-abc', 143)

			const sessionUpdate = calls.updates.find(
				(u): u is { status: string; result: Record<string, unknown> } =>
					typeof u === 'object' &&
					u !== null &&
					'status' in (u as Record<string, unknown>) &&
					'result' in (u as Record<string, unknown>),
			)
			expect(sessionUpdate).toMatchObject({ status: 'user_stopped', result: { exit_code: 143 } })
			const actions = calls.inserts.map((i) => (i as { action?: string }).action)
			expect(actions.filter((a) => a === 'session_stopped')).toHaveLength(1)
			expect(actions).not.toContain('session_failed')
			// A stop is not a failure: the agent goes back to idle, not failed.
			const actorUpdate = calls.updates.find(
				(u): u is Record<string, unknown> =>
					typeof u === 'object' && u !== null && 'agentState' in (u as Record<string, unknown>),
			)
			expect(actorUpdate?.agentState).toBe('idle')
			expect(internals.stopRequested.has(session.id)).toBe(false)
		})

		it('keeps a budget stop as failed, with its plan_cap_exceeded reason', async () => {
			const session = buildSession({ status: 'running' })
			const internals = arm(session)
			// A budget stop goes through stopSession too, so it is in stopRequested.
			internals.stopRequested.add(session.id)
			internals.budgetStopped.set(session.id, 'your plan is used up')

			await internals.handleCompletion(session.id, 'container-abc', 143)

			const sessionUpdate = calls.updates.find(
				(u): u is { status: string; result: Record<string, unknown> } =>
					typeof u === 'object' &&
					u !== null &&
					'status' in (u as Record<string, unknown>) &&
					'result' in (u as Record<string, unknown>),
			)
			expect(sessionUpdate).toMatchObject({
				status: 'failed',
				result: { failure_reason: { reason_code: 'plan_cap_exceeded' } },
			})
			const actions = calls.inserts.map((i) => (i as { action?: string }).action)
			expect(actions).toContain('session_failed')
			expect(actions).not.toContain('session_stopped')
		})

		it('still stores a clean exit as completed when a stop was requested at the same moment', async () => {
			const session = buildSession({ status: 'running' })
			const internals = arm(session)
			internals.stopRequested.add(session.id)

			await internals.handleCompletion(session.id, 'container-abc', 0)

			const sessionUpdate = calls.updates.find(
				(u): u is { status: string } =>
					typeof u === 'object' &&
					u !== null &&
					'status' in (u as Record<string, unknown>) &&
					'result' in (u as Record<string, unknown>),
			)
			expect(sessionUpdate).toMatchObject({ status: 'completed' })
		})
	})

	describe('emitCompletedWithSkills() — made_change', () => {
		const emit = (session: ReturnType<typeof buildSession>) =>
			(
				manager as unknown as {
					emitCompletedWithSkills(
						s: unknown,
						outcome: 'completed' | 'failed' | 'timeout',
					): Promise<void>
				}
			).emitCompletedWithSkills(session, 'completed')

		it('passes made_change through when the lookup answers', async () => {
			mockSessionMadeChange.mockResolvedValueOnce(true)

			await emit(buildSession({ status: 'completed' }))

			expect(mockTrackCompletedWithSkills).toHaveBeenCalledWith(
				expect.objectContaining({ madeChange: true }),
			)
		})

		it('leaves made_change off when the lookup fails, and still emits the event', async () => {
			mockSessionMadeChange.mockRejectedValueOnce(new Error('db down'))

			await emit(buildSession({ status: 'completed' }))

			expect(mockTrackCompletedWithSkills).toHaveBeenCalledTimes(1)
			expect(mockTrackCompletedWithSkills.mock.calls[0]?.[0].madeChange).toBeUndefined()
		})
	})

	describe('resolveGithubRepoSlug()', () => {
		// T8 — sourcing chain for the container's GITHUB_REPO env var, consumed by
		// the git credential helper as a `?repo=` hint on token-mint requests
		// (T4's mint-on-write installation-ID recovery path). The DoD requires
		// each source to work in isolation, "no source" to leave the env unset,
		// and malformed sources to be rejected rather than passed downstream.
		const originalEnvRepo = process.env.GITHUB_REPO

		beforeEach(() => {
			// biome-ignore lint/performance/noDelete: assigning undefined coerces to the string "undefined" in Node.js
			delete process.env.GITHUB_REPO
		})

		afterEach(() => {
			if (originalEnvRepo === undefined) {
				// biome-ignore lint/performance/noDelete: assigning undefined coerces to the string "undefined" in Node.js
				delete process.env.GITHUB_REPO
			} else {
				process.env.GITHUB_REPO = originalEnvRepo
			}
		})

		it("uses the scoped task's own metadata.repo when set (task-level override)", async () => {
			const session = buildSession({ status: 'running' })
			const task = { id: randomUUID(), type: 'task', metadata: { repo: 'sindre-ai/maskin' } }
			mockResults.selectQueue = [[task]]

			const resolved = await manager.resolveGithubRepoSlug(
				session as unknown as Parameters<typeof manager.resolveGithubRepoSlug>[0],
			)

			expect(resolved).toEqual({ slug: 'sindre-ai/maskin', source: 'task' })
		})

		it("walks breaks_into from a task to its parent bet's metadata.repo when the task has no override", async () => {
			const session = buildSession({ status: 'running' })
			const task = { id: randomUUID(), type: 'task', metadata: null }
			const bet = { id: randomUUID(), metadata: { repo: 'sindre-ai/maskin' } }
			mockResults.selectQueue = [
				[task],
				[{ sourceId: task.id, targetId: bet.id }],
				[{ id: bet.id }],
				[bet],
			]

			const resolved = await manager.resolveGithubRepoSlug(
				session as unknown as Parameters<typeof manager.resolveGithubRepoSlug>[0],
			)

			expect(resolved).toEqual({ slug: 'sindre-ai/maskin', source: 'bet' })
		})

		it("uses the scoped bet's own metadata.repo when the session is bet-scoped", async () => {
			const session = buildSession({ status: 'running' })
			const bet = { id: randomUUID(), type: 'bet', metadata: { repo: 'sindre-ai/maskin' } }
			mockResults.selectQueue = [[bet], [bet]]

			const resolved = await manager.resolveGithubRepoSlug(
				session as unknown as Parameters<typeof manager.resolveGithubRepoSlug>[0],
			)

			expect(resolved).toEqual({ slug: 'sindre-ai/maskin', source: 'bet' })
		})

		it('falls back to process.env.GITHUB_REPO when no scoped object exists (sandbox default)', async () => {
			const session = buildSession({ status: 'running' })
			process.env.GITHUB_REPO = 'sindre-ai/maskin'
			mockResults.selectQueue = [[]]

			const resolved = await manager.resolveGithubRepoSlug(
				session as unknown as Parameters<typeof manager.resolveGithubRepoSlug>[0],
			)

			expect(resolved).toEqual({ slug: 'sindre-ai/maskin', source: 'env' })
		})

		it('returns { slug: null, source: none } when no source is available', async () => {
			const session = buildSession({ status: 'running' })
			mockResults.selectQueue = [[]]

			const resolved = await manager.resolveGithubRepoSlug(
				session as unknown as Parameters<typeof manager.resolveGithubRepoSlug>[0],
			)

			expect(resolved).toEqual({ slug: null, source: 'none' })
		})

		it('rejects a malformed bet.metadata.repo with a rejected marker instead of forwarding it', async () => {
			const session = buildSession({ status: 'running' })
			const bet = { id: randomUUID(), type: 'bet', metadata: { repo: 'not-a-slug' } }
			mockResults.selectQueue = [[bet], [bet]]

			const resolved = await manager.resolveGithubRepoSlug(
				session as unknown as Parameters<typeof manager.resolveGithubRepoSlug>[0],
			)

			expect(resolved.slug).toBeNull()
			expect(resolved.source).toBe('none')
			expect(resolved.rejected).toBe(`bet:${bet.id}`)
		})

		it('rejects a malformed task.metadata.repo (missing "/") without walking to the bet', async () => {
			const session = buildSession({ status: 'running' })
			const task = { id: randomUUID(), type: 'task', metadata: { repo: 'missing-slash' } }
			mockResults.selectQueue = [[task]]

			const resolved = await manager.resolveGithubRepoSlug(
				session as unknown as Parameters<typeof manager.resolveGithubRepoSlug>[0],
			)

			expect(resolved.slug).toBeNull()
			expect(resolved.source).toBe('none')
			expect(resolved.rejected).toBe(`task:${task.id}`)
		})

		it('normalizes a full https:// GitHub URL down to owner/name', async () => {
			const session = buildSession({ status: 'running' })
			const bet = {
				id: randomUUID(),
				type: 'bet',
				metadata: { repo: 'https://github.com/sindre-ai/maskin.git' },
			}
			mockResults.selectQueue = [[bet], [bet]]

			const resolved = await manager.resolveGithubRepoSlug(
				session as unknown as Parameters<typeof manager.resolveGithubRepoSlug>[0],
			)

			expect(resolved).toEqual({ slug: 'sindre-ai/maskin', source: 'bet' })
		})

		it('normalizes a git@github.com SSH form and strips the .git suffix', async () => {
			const session = buildSession({ status: 'running' })
			process.env.GITHUB_REPO = 'git@github.com:sindre-ai/maskin.git'
			mockResults.selectQueue = [[]]

			const resolved = await manager.resolveGithubRepoSlug(
				session as unknown as Parameters<typeof manager.resolveGithubRepoSlug>[0],
			)

			expect(resolved).toEqual({ slug: 'sindre-ai/maskin', source: 'env' })
		})

		it('rejects a malformed sandbox default env value without setting the slug', async () => {
			const session = buildSession({ status: 'running' })
			process.env.GITHUB_REPO = '///not-valid///'
			mockResults.selectQueue = [[]]

			const resolved = await manager.resolveGithubRepoSlug(
				session as unknown as Parameters<typeof manager.resolveGithubRepoSlug>[0],
			)

			expect(resolved.slug).toBeNull()
			expect(resolved.source).toBe('none')
			expect(resolved.rejected).toBe('env:GITHUB_REPO')
		})
	})
})

describe('mergeLaunchRouteConfig()', () => {
	it('records where the model came from, and is a no-op once it is recorded', () => {
		expect(
			mergeLaunchRouteConfig(
				{ llm_route: 'maskin_plan' },
				'maskin_plan',
				undefined,
				undefined,
				'agent',
			),
		).toMatchObject({ llm_route: 'maskin_plan', llm_model_source: 'agent' })
		expect(
			mergeLaunchRouteConfig(
				{ llm_route: 'maskin_plan', llm_model_source: 'agent' },
				'maskin_plan',
				undefined,
				undefined,
				'agent',
			),
		).toBeNull()
	})

	it('returns null when the route and oauth slot are unchanged', () => {
		expect(
			mergeLaunchRouteConfig(
				{ llm_route: 'claude_oauth', llm_oauth_slot: 'primary' },
				'claude_oauth',
				'primary',
			),
		).toBeNull()
	})

	it('merges in the new route and oauth slot when they change', () => {
		expect(mergeLaunchRouteConfig({}, 'claude_oauth', 'backup')).toMatchObject({
			llm_route: 'claude_oauth',
			llm_oauth_slot: 'backup',
		})
	})

	it('clears a stale claude_oauth_runtime_failover_retry_of marker once the slot resolves back to primary', () => {
		// Regression test: a retry session created during a runtime failover is
		// stamped with the slot it fell over to + claude_oauth_runtime_failover_retry_of.
		// If the head of the chain recovers before that retry session's
		// container actually launches, the slot resolves back to 'primary'
		// here — the stale retry_of marker must not survive, since it would
		// then describe a failover this session is no longer running under.
		const existingConfig = {
			llm_route: 'claude_oauth',
			llm_oauth_slot: 'backup',
			claude_oauth_runtime_failover_retry_of: 'source-session-id',
		}
		const updated = mergeLaunchRouteConfig(existingConfig, 'claude_oauth', 'primary')
		expect(updated).toMatchObject({ llm_route: 'claude_oauth', llm_oauth_slot: 'primary' })
		expect(updated?.claude_oauth_runtime_failover_retry_of).toBeUndefined()
	})

	it('preserves other config fields untouched', () => {
		const existingConfig = {
			llm_route: 'agent_override',
			runtime: 'claude-code',
			env_vars: { FOO: 'bar' },
		}
		const updated = mergeLaunchRouteConfig(existingConfig, 'claude_oauth', 'primary')
		expect(updated).toMatchObject({
			runtime: 'claude-code',
			env_vars: { FOO: 'bar' },
			llm_route: 'claude_oauth',
			llm_oauth_slot: 'primary',
		})
	})

	it('returns null when only the route is unchanged and no oauth slot is taken (non-OAuth route)', () => {
		expect(
			mergeLaunchRouteConfig({ llm_route: 'workspace_api_key' }, 'workspace_api_key', undefined),
		).toBeNull()
	})

	it('stamps the access-token expiry of a launch whose container got no refresh token', () => {
		const updated = mergeLaunchRouteConfig(
			{ llm_route: 'claude_oauth', llm_oauth_slot: 'primary' },
			'claude_oauth',
			'primary',
			1_800_000_000_000,
		)
		expect(updated).toMatchObject({ claude_oauth_expires_at: 1_800_000_000_000 })
	})

	it('returns null when the expiry stamp is already current', () => {
		expect(
			mergeLaunchRouteConfig(
				{ llm_route: 'claude_oauth', llm_oauth_slot: 'primary', claude_oauth_expires_at: 5 },
				'claude_oauth',
				'primary',
				5,
			),
		).toBeNull()
	})

	it('clears a stale expiry stamp when the launch can refresh itself', () => {
		// A retry inherits the failed session's config; if its own launch hands the
		// container a refresh token (flag off), the old expiry must not survive.
		const updated = mergeLaunchRouteConfig(
			{ llm_route: 'claude_oauth', llm_oauth_slot: 'backup', claude_oauth_expires_at: 5 },
			'claude_oauth',
			'backup',
		)
		expect(updated).not.toBeNull()
		expect(updated).not.toHaveProperty('claude_oauth_expires_at')
	})
})
