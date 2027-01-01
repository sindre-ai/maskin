import { capturePosthogEvent } from './posthog'

// Framework-level PostHog events for third-party integrations. Both fire from
// the shared code path (this file + `lib/integrations/sync/runner.ts`) so
// every provider — GSC, GA, Ads, and anything filed against the same catalog
// later — inherits them without provider-specific instrumentation.
//
// Constants exist so downstream queries, alerts, and Product Validator's
// weekly checks can't drift out of sync with the emit sites.
export const INTEGRATION_CONNECTED = 'integration_connected'
export const INTEGRATION_SYNC_COMPLETED = 'integration_sync_completed'
export const INTEGRATION_TOOL_CALLED = 'integration_tool_called'
export const INTEGRATION_CONNECT_STARTED = 'integration_connect_started'
export const INTEGRATION_DISCONNECTED = 'integration_disconnected'
// The first read right after a tool connects: did it come back with data, empty, an error, or was it
// not checked. Success event of the connected-tools-that-deliver-no-data bet. Numbers and words only.
export const INTEGRATION_FIRST_READ = 'integration_first_read'
// A person picked the owner agent of an integration on the owner card. Ids, provider, the owner's
// access level and a flag only: never text. Success event of the integration owner bet.
export const INTEGRATION_OWNER_SET = 'integration_owner_set'
// A new connect started the workspace's Chief of Staff on its connect checklist. Properties are
// provider and workspace only: never text.
export const CONNECT_CHECKLIST_STARTED = 'connect_checklist_started'
// Success event of the Teams transcripts bet. Properties are provider and ok only: never transcript
// text, meeting titles or names.
export const MEETING_TRANSCRIPT_LANDED = 'meeting_transcript_landed'

// Auth path that produced the connect event. `oauth` covers both standard
// oauth2 providers (the callback route) and `oauth2_custom` (GitHub App),
// since Product Validator's success check only distinguishes at the
// provider granularity.
export type IntegrationAuthType = 'oauth' | 'api_key' | 'manual'

export type SyncStatus = 'success' | 'error'

export interface IntegrationConnectedProps {
	provider: string
	workspaceId: string
	actorId: string
	integrationId: string
	// Optional so the provider-specific connect route (linkedin-unipile), which
	// already emits this event, keeps compiling unchanged. The shared routes in
	// routes/integrations.ts always set it.
	authType?: IntegrationAuthType
	// `is_backfill` is on both events per Product Validator's refinement so
	// PostHog queries can filter the same way on either. A connect never is a
	// backfill in itself — the initial 16-month backfill runs from the sync
	// loop that follows — so this defaults to `false`, kept for schema
	// symmetry with `integration_sync_completed`.
	isBackfill?: boolean
}

/**
 * Fire `integration_connected` on successful integration credential landing.
 *
 * The bet's Signals Scout section names this as the observable half of the
 * "connect + send" win criterion — without it, a successful connect and a
 * successful send collapse into a single downstream `mcp_tool_call_response_size`
 * signal and we can't tell which half worked. Distinct id is the actor (the
 * connecting human), matching the actor-scoped credential model.
 *
 * Best-effort per capturePosthogEvent — never throws.
 */
export async function trackIntegrationConnected(p: IntegrationConnectedProps): Promise<void> {
	await capturePosthogEvent(INTEGRATION_CONNECTED, p.actorId, {
		provider: p.provider,
		workspace_id: p.workspaceId,
		actor_id: p.actorId,
		integration_id: p.integrationId,
		...(p.authType ? { auth_type: p.authType } : {}),
		is_backfill: p.isBackfill ?? false,
	})
}

interface IntegrationSyncCompletedProps {
	provider: string
	workspaceId: string
	recordsWritten: number
	syncStatus: SyncStatus
	// True for the initial post-connect backfill run, false for every daily
	// delta append that follows. Providers decide which they are running when
	// they wrap their sync with `runIntegrationSync`.
	isBackfill: boolean
}

export async function trackIntegrationSyncCompleted(
	p: IntegrationSyncCompletedProps,
): Promise<void> {
	await capturePosthogEvent(INTEGRATION_SYNC_COMPLETED, p.workspaceId, {
		provider: p.provider,
		workspace_id: p.workspaceId,
		records_written: p.recordsWritten,
		sync_status: p.syncStatus,
		is_backfill: p.isBackfill,
	})
}

export interface IntegrationToolCalledProps {
	provider: string
	tool: string
	/** 'denied' is a call the gate refused: it never reached the provider. */
	outcome: 'success' | 'error' | 'denied'
	/** The vendor's code for an error, or the gate's refusal code for a denied call. Never text. */
	errorCode: string | null
	actorId: string
	sessionId: string | null
	workspaceId: string
	/** The agent's level on the integration: a category, never text. */
	accessLevel?: 'none' | 'read' | 'draft' | 'full'
	/** Which connection the call used, so two accounts of one provider stay apart. Id only. */
	integrationId?: string | null
	/**
	 * How many rows the answer held, when it is a list we can count. Null (or left out) means not
	 * countable, never zero. A number only: never a row.
	 */
	rows?: number | null
	/** True when the answer is a list with no rows, false when it has some, null when not countable. */
	empty?: boolean | null
}

/**
 * One event per call to a tool on a Maskin-hosted integration MCP (first user: Deepdots). It
 * measures use and success of the connection: which tools agents call, and whether the call
 * worked.
 *
 * Privacy contract: the properties below are the whole payload. Never the arguments, search
 * text, answer rows (only their number, in rows and empty) or error text; those can hold customer feedback. integration-events.test.ts
 * asserts the exact key set, so adding a property fails that test on purpose.
 *
 * Best-effort per capturePosthogEvent: never throws.
 */
export async function trackIntegrationToolCalled(p: IntegrationToolCalledProps): Promise<void> {
	await capturePosthogEvent(INTEGRATION_TOOL_CALLED, p.actorId, {
		provider: p.provider,
		tool: p.tool,
		outcome: p.outcome,
		error_code: p.errorCode,
		actor_id: p.actorId,
		session_id: p.sessionId,
		workspace_id: p.workspaceId,
		access_level: p.accessLevel ?? null,
		integration_id: p.integrationId ?? null,
		rows: p.rows ?? null,
		empty: p.empty ?? null,
	})
}

interface IntegrationConnectStartedProps {
	provider: string
	workspaceId: string
	actorId: string
	/** A form that opens in the app and has no redirect says 'manual'. Defaults to 'oauth'. */
	authType?: IntegrationAuthType
}

/**
 * Fire `integration_connect_started` when the connect route hands back the vendor's sign-in
 * address. Paired with `integration_connected` (the token landing), so finished over started
 * is the sign-in completion rate for every provider. Not sampled (see event-budget).
 */
export async function trackIntegrationConnectStarted(
	p: IntegrationConnectStartedProps,
): Promise<void> {
	await capturePosthogEvent(INTEGRATION_CONNECT_STARTED, p.actorId, {
		provider: p.provider,
		workspace_id: p.workspaceId,
		actor_id: p.actorId,
		auth_type: p.authType ?? 'oauth',
	})
}

interface IntegrationDisconnectedProps {
	provider: string
	workspaceId: string
	actorId: string
	daysConnected: number
}

/**
 * Fire `integration_disconnected` when a live integration is switched off. `days_connected` is
 * whole days since the row was created, so "disconnected within 7 days" is a filter on it. For a
 * sign-in provider the row is created when the connect starts, minutes before the token lands.
 * Provider, a number and ids only. Not sampled (see event-budget).
 */
export async function trackIntegrationDisconnected(p: IntegrationDisconnectedProps): Promise<void> {
	await capturePosthogEvent(INTEGRATION_DISCONNECTED, p.actorId, {
		provider: p.provider,
		workspace_id: p.workspaceId,
		actor_id: p.actorId,
		days_connected: p.daysConnected,
	})
}

export async function trackMeetingTranscriptLanded(p: {
	provider: string
	actorId: string
	ok: boolean
}): Promise<void> {
	await capturePosthogEvent(MEETING_TRANSCRIPT_LANDED, p.actorId, {
		provider: p.provider,
		ok: p.ok,
	})
}

/**
 * Fire `connect_checklist_started` once a new connect has started the Chief of Staff. Success
 * event of the connect checklist bet. Payload is provider and workspace_id only; the distinct id
 * is the workspace, as no person is the subject. Best-effort per capturePosthogEvent.
 */
export async function trackConnectChecklistStarted(p: {
	provider: string
	workspaceId: string
}): Promise<void> {
	await capturePosthogEvent(CONNECT_CHECKLIST_STARTED, p.workspaceId, {
		provider: p.provider,
		workspace_id: p.workspaceId,
	})
}

export interface IntegrationOwnerSetProps {
	integrationId: string
	provider: string
	workspaceId: string
	/** The person who picked the owner: the distinct id. */
	actorId: string
	ownerActorId: string
	accessLevel: 'none' | 'read' | 'draft' | 'read_write'
	dailyCheckTriggerId: string | null
	hasReadme: boolean
}

/**
 * Fire `integration_owner_set` when a person picks the owner agent of an integration. The payload
 * is the whole contract: ids, provider, access_level and has_readme. Never names or text.
 * Best-effort per capturePosthogEvent: never throws.
 */
export async function trackIntegrationOwnerSet(p: IntegrationOwnerSetProps): Promise<void> {
	await capturePosthogEvent(INTEGRATION_OWNER_SET, p.actorId, {
		integration_id: p.integrationId,
		provider: p.provider,
		workspace_id: p.workspaceId,
		actor_id: p.actorId,
		owner_actor_id: p.ownerActorId,
		access_level: p.accessLevel,
		daily_check_trigger_id: p.dailyCheckTriggerId,
		has_readme: p.hasReadme,
	})
}

export interface IntegrationFirstReadProps {
	provider: string
	workspaceId: string
	actorId: string
	integrationId: string
	result: 'rows' | 'empty' | 'error' | 'not_checked'
	/** How many rows came back, or null when the result is error or not_checked. */
	rows: number | null
}

/**
 * Fire `integration_first_read` once per connect and reconnect, after the first read. The
 * properties are the whole payload: provider, ids, the result word and a row count. Never a row,
 * a name, a message or an error text; those can hold customer data.
 * Best-effort per capturePosthogEvent: never throws.
 */
export async function trackIntegrationFirstRead(p: IntegrationFirstReadProps): Promise<void> {
	await capturePosthogEvent(INTEGRATION_FIRST_READ, p.actorId, {
		provider: p.provider,
		workspace_id: p.workspaceId,
		actor_id: p.actorId,
		integration_id: p.integrationId,
		result: p.result,
		rows: p.rows,
	})
}
