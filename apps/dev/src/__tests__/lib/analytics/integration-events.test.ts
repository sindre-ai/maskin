import { beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))

import {
	CONNECT_CHECKLIST_STARTED,
	INTEGRATION_CONNECTED,
	INTEGRATION_CONNECT_STARTED,
	INTEGRATION_DISCONNECTED,
	INTEGRATION_FIRST_READ,
	INTEGRATION_OWNER_SET,
	INTEGRATION_SYNC_COMPLETED,
	INTEGRATION_TOOL_CALLED,
	trackConnectChecklistStarted,
	trackIntegrationConnectStarted,
	trackIntegrationConnected,
	trackIntegrationDisconnected,
	trackIntegrationFirstRead,
	trackIntegrationOwnerSet,
	trackIntegrationSyncCompleted,
	trackIntegrationToolCalled,
} from '../../../lib/analytics/integration-events'

beforeEach(() => {
	capturePosthogEventMock.mockClear()
	capturePosthogEventMock.mockResolvedValue(undefined)
})

describe('trackIntegrationConnected', () => {
	it('captures the framework event keyed on the actor with provider, workspace_id, ids, auth_type and is_backfill', async () => {
		await trackIntegrationConnected({
			provider: 'google-search-console',
			workspaceId: 'ws-1',
			actorId: 'actor-1',
			integrationId: 'int-1',
			authType: 'oauth',
		})

		expect(capturePosthogEventMock).toHaveBeenCalledOnce()
		expect(capturePosthogEventMock).toHaveBeenCalledWith(INTEGRATION_CONNECTED, 'actor-1', {
			provider: 'google-search-console',
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			integration_id: 'int-1',
			auth_type: 'oauth',
			is_backfill: false,
		})
	})

	it('exports the canonical event-name constant', () => {
		expect(INTEGRATION_CONNECTED).toBe('integration_connected')
	})

	it('carries the auth_type through for api_key providers', async () => {
		await trackIntegrationConnected({
			provider: 'posthog',
			workspaceId: 'ws-1',
			actorId: 'actor-1',
			integrationId: 'int-1',
			authType: 'api_key',
		})

		expect(capturePosthogEventMock).toHaveBeenCalledWith(
			INTEGRATION_CONNECTED,
			'actor-1',
			expect.objectContaining({ auth_type: 'api_key' }),
		)
	})

	it('carries the auth_type through for manual providers', async () => {
		await trackIntegrationConnected({
			provider: 'skjald',
			workspaceId: 'ws-1',
			actorId: 'actor-1',
			integrationId: 'int-1',
			authType: 'manual',
		})

		expect(capturePosthogEventMock).toHaveBeenCalledWith(
			INTEGRATION_CONNECTED,
			'actor-1',
			expect.objectContaining({ auth_type: 'manual' }),
		)
	})

	it('omits auth_type for provider-specific routes that do not pass one', async () => {
		await trackIntegrationConnected({
			provider: 'linkedin-unipile',
			workspaceId: 'ws-1',
			actorId: 'actor-1',
			integrationId: 'int-1',
		})

		const props = capturePosthogEventMock.mock.calls[0][2]
		expect(props).not.toHaveProperty('auth_type')
		expect(props).toMatchObject({ is_backfill: false })
	})
})

describe('trackIntegrationSyncCompleted', () => {
	it('captures success with records_written, sync_status, and is_backfill on the payload', async () => {
		await trackIntegrationSyncCompleted({
			provider: 'google-search-console',
			workspaceId: 'ws-1',
			recordsWritten: 42,
			syncStatus: 'success',
			isBackfill: false,
		})

		expect(capturePosthogEventMock).toHaveBeenCalledOnce()
		expect(capturePosthogEventMock).toHaveBeenCalledWith(INTEGRATION_SYNC_COMPLETED, 'ws-1', {
			provider: 'google-search-console',
			workspace_id: 'ws-1',
			records_written: 42,
			sync_status: 'success',
			is_backfill: false,
		})
	})

	it('captures error runs with records_written = 0 and sync_status = error', async () => {
		await trackIntegrationSyncCompleted({
			provider: 'google-search-console',
			workspaceId: 'ws-1',
			recordsWritten: 0,
			syncStatus: 'error',
			isBackfill: false,
		})

		expect(capturePosthogEventMock).toHaveBeenCalledWith(
			INTEGRATION_SYNC_COMPLETED,
			'ws-1',
			expect.objectContaining({ records_written: 0, sync_status: 'error' }),
		)
	})

	it('flags the initial backfill run with is_backfill = true', async () => {
		await trackIntegrationSyncCompleted({
			provider: 'google-search-console',
			workspaceId: 'ws-1',
			recordsWritten: 12000,
			syncStatus: 'success',
			isBackfill: true,
		})

		expect(capturePosthogEventMock).toHaveBeenCalledWith(
			INTEGRATION_SYNC_COMPLETED,
			'ws-1',
			expect.objectContaining({ is_backfill: true }),
		)
	})

	it('exports the canonical event-name constant', () => {
		expect(INTEGRATION_SYNC_COMPLETED).toBe('integration_sync_completed')
	})
})

describe('trackIntegrationConnectStarted', () => {
	it('captures the start of a sign-in with ids and provider only', async () => {
		await trackIntegrationConnectStarted({
			provider: 'notion',
			workspaceId: 'ws-1',
			actorId: 'actor-1',
		})

		expect(capturePosthogEventMock).toHaveBeenCalledWith(INTEGRATION_CONNECT_STARTED, 'actor-1', {
			provider: 'notion',
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			auth_type: 'oauth',
		})
		expect(INTEGRATION_CONNECT_STARTED).toBe('integration_connect_started')
	})
})

describe('trackIntegrationToolCalled', () => {
	it('carries exactly provider, tool, outcome, error_code and ids, nothing from the call', async () => {
		await trackIntegrationToolCalled({
			provider: 'deepdots',
			tool: 'deepdots_list_issues',
			outcome: 'error',
			errorCode: 'NEEDS_ATTENTION',
			actorId: 'actor-1',
			sessionId: null,
			workspaceId: 'ws-1',
		})

		expect(capturePosthogEventMock).toHaveBeenCalledWith(INTEGRATION_TOOL_CALLED, 'actor-1', {
			provider: 'deepdots',
			tool: 'deepdots_list_issues',
			outcome: 'error',
			error_code: 'NEEDS_ATTENTION',
			actor_id: 'actor-1',
			session_id: null,
			workspace_id: 'ws-1',
			access_level: null,
			integration_id: null,
			rows: null,
			empty: null,
		})
		expect(INTEGRATION_TOOL_CALLED).toBe('integration_tool_called')
	})

	it('carries a refusal as outcome denied, with the refusal code and the level, and no text', async () => {
		await trackIntegrationToolCalled({
			provider: 'dinero',
			tool: 'BookVoucher',
			outcome: 'denied',
			errorCode: 'ACCESS_LEVEL',
			actorId: 'actor-1',
			sessionId: null,
			workspaceId: 'ws-1',
			accessLevel: 'draft',
		})

		expect(capturePosthogEventMock).toHaveBeenCalledWith(INTEGRATION_TOOL_CALLED, 'actor-1', {
			provider: 'dinero',
			tool: 'BookVoucher',
			outcome: 'denied',
			error_code: 'ACCESS_LEVEL',
			actor_id: 'actor-1',
			session_id: null,
			workspace_id: 'ws-1',
			access_level: 'draft',
			integration_id: null,
			rows: null,
			empty: null,
		})
	})

	it('carries the number of rows and whether the answer was empty, and nothing else about it', async () => {
		await trackIntegrationToolCalled({
			provider: 'linear',
			tool: 'list_issues',
			outcome: 'success',
			errorCode: null,
			actorId: 'actor-1',
			sessionId: null,
			workspaceId: 'ws-1',
			rows: 0,
			empty: true,
		})
		expect(capturePosthogEventMock.mock.calls.at(-1)?.[2]).toMatchObject({ rows: 0, empty: true })

		await trackIntegrationToolCalled({
			provider: 'linear',
			tool: 'list_issues',
			outcome: 'success',
			errorCode: null,
			actorId: 'actor-1',
			sessionId: null,
			workspaceId: 'ws-1',
			rows: 3,
			empty: false,
		})
		expect(capturePosthogEventMock.mock.calls.at(-1)?.[2]).toMatchObject({ rows: 3, empty: false })
	})

	it('carries the integration id when the caller has it', async () => {
		await trackIntegrationToolCalled({
			provider: 'gmail',
			tool: 'search',
			outcome: 'success',
			errorCode: null,
			actorId: 'actor-1',
			sessionId: null,
			workspaceId: 'ws-1',
			integrationId: 'int-1',
		})

		expect(capturePosthogEventMock.mock.calls.at(-1)?.[2]).toMatchObject({
			integration_id: 'int-1',
		})
	})
})

describe('trackIntegrationOwnerSet', () => {
	it('sends ids, provider, access level and has_readme only', async () => {
		await trackIntegrationOwnerSet({
			integrationId: 'int-1',
			provider: 'gmail',
			workspaceId: 'ws-1',
			actorId: 'person-1',
			ownerActorId: 'agent-1',
			accessLevel: 'draft',
			dailyCheckTriggerId: null,
			hasReadme: false,
		})

		expect(capturePosthogEventMock).toHaveBeenCalledWith(INTEGRATION_OWNER_SET, 'person-1', {
			integration_id: 'int-1',
			provider: 'gmail',
			workspace_id: 'ws-1',
			actor_id: 'person-1',
			owner_actor_id: 'agent-1',
			access_level: 'draft',
			daily_check_trigger_id: null,
			has_readme: false,
		})
	})
})

describe('trackIntegrationDisconnected', () => {
	it('sends the provider, the ids and whole days connected, and nothing else', async () => {
		await trackIntegrationDisconnected({
			provider: 'notion',
			workspaceId: 'ws-1',
			actorId: 'actor-1',
			daysConnected: 12,
		})

		expect(capturePosthogEventMock).toHaveBeenCalledOnce()
		expect(capturePosthogEventMock).toHaveBeenCalledWith(INTEGRATION_DISCONNECTED, 'actor-1', {
			provider: 'notion',
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			days_connected: 12,
		})
		expect(INTEGRATION_DISCONNECTED).toBe('integration_disconnected')
	})
})

describe('trackConnectChecklistStarted', () => {
	it('sends provider and workspace_id only, keyed on the workspace', async () => {
		await trackConnectChecklistStarted({ provider: 'posthog', workspaceId: 'ws-1' })

		expect(CONNECT_CHECKLIST_STARTED).toBe('connect_checklist_started')
		expect(capturePosthogEventMock).toHaveBeenCalledOnce()
		expect(capturePosthogEventMock).toHaveBeenCalledWith(CONNECT_CHECKLIST_STARTED, 'ws-1', {
			provider: 'posthog',
			workspace_id: 'ws-1',
		})
	})
})

describe('trackIntegrationFirstRead', () => {
	it('carries exactly provider, ids, the result word and a row count', async () => {
		await trackIntegrationFirstRead({
			provider: 'posthog',
			workspaceId: 'ws-1',
			actorId: 'actor-1',
			integrationId: 'int-1',
			result: 'empty',
			rows: 0,
		})

		expect(capturePosthogEventMock).toHaveBeenCalledWith(INTEGRATION_FIRST_READ, 'actor-1', {
			provider: 'posthog',
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			integration_id: 'int-1',
			result: 'empty',
			rows: 0,
		})
		expect(INTEGRATION_FIRST_READ).toBe('integration_first_read')
	})

	it('sends null rows when nothing was counted', async () => {
		await trackIntegrationFirstRead({
			provider: 'miro',
			workspaceId: 'ws-1',
			actorId: 'actor-1',
			integrationId: 'int-1',
			result: 'not_checked',
			rows: null,
		})
		expect(capturePosthogEventMock.mock.calls[0]?.[2]).toMatchObject({ rows: null })
	})
})
