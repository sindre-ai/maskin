# Database tenant isolation: runtime login, workspace setting, system paths

Bet: Database-level tenant isolation. This is step 1: three core tables (objects, events, sessions). Every other table is step 2.

## What it does

- Two logins. The **owner** login (`DATABASE_URL`) runs migrations and the system paths below. The **runtime** login `maskin_runtime` (created by migration 0206) has no owner rights, no superuser, no BYPASSRLS, and cannot run DDL. The app uses it only when `RUNTIME_DATABASE_URL` is set.
- Each request that auth has proven belongs to a workspace (the `X-Workspace-Id` header, or the workspace an OAuth connection is pinned to) runs on the runtime login in **one transaction**. The first statement is `set_config('app.workspace_id', <id>, true)`: the setting lasts for that transaction only, so the next request on the same pooled connection sees none. See `apps/dev/src/middleware/workspace-scope.ts` and `withWorkspaceScope` in `packages/db/src/workspace-scope.ts`.
- On `objects`, `events` and `sessions` row security is ON and FORCED. `maskin_runtime` gets a `workspace_isolation` policy (rows where `workspace_id` equals the setting; empty or missing setting matches nothing, so it fails closed). The owner login gets a `system_access` allow-all policy, so FORCE cannot lock out migrations or system paths on a host where the owner has no BYPASSRLS.
- Every other RLS-enabled table has a `runtime_interim_all` allow-all policy for `maskin_runtime`. Step 2 replaces each with a workspace policy or a decision-table entry. Until then those tables are not isolated.
- A handler that throws rolls its transaction back (the error handler does not rethrow, so the middleware checks `c.error`).

## Turning it on (staging first)

1. Deploy the migration (it creates the role with no password).
2. Set a password out of band: `ALTER ROLE maskin_runtime PASSWORD '...'` as the owner.
3. Set `RUNTIME_DATABASE_URL` to the same host and database with the `maskin_runtime` login, restart.
4. Check: `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'maskin_runtime'` returns four false. On a pooled (transaction-mode) endpoint, check that a workspace read still works; the middleware needs the pooler to keep one transaction on one connection.
5. Watch 5xx and p95 on the main routes, and the in-flight counter: a request now holds one pooled connection for its whole life (see Risks).

## Rollback (one change)

Unset `RUNTIME_DATABASE_URL` (or point it at the owner login) and restart. Requests go back to the owner connection and the policies stop mattering. Nothing else needs to change; the migration can stay. To remove it entirely, run `drizzle/down/0206_runtime_role_core_rls_down.sql` after no connection uses the role.

## System paths: what stays on the owner login, and why

None of these has a request with a workspace, or each acts for many workspaces, or outlives a request. They use `DATABASE_URL` (the owner login), as they do today.

| Path | Login | Why |
|---|---|---|
| Migrations (`packages/db/src/migrate.ts`), seeds, `apps/dev/scripts/*`, `apps/dev/src/scripts/*` | owner | Run with no request; DDL and cross-workspace backfills. |
| Auth lookups (API key, membership), idempotency, support-chat scope, list-read cache | owner | Run before the workspace is proven, or read tables with no workspace policy. |
| Requests with no `X-Workspace-Id` (routes that derive the workspace from the resource id, public routes, sign-up, login, invites) | owner | No workspace is known when the transaction would open. **This is the main remaining gap**: those routes are not isolated by the database yet. |
| `/api/health*`, `/api/webhooks/*`, `/api/internal/*` | owner | Called by other systems, not by a member. |
| `/api/events` and every `.../stream` route, `/api/voice*` | owner | The response outlives the handler; a transaction cannot stay open for it. |
| `/mcp` (MCP over HTTP) | owner | Mounted outside `/api`; the tools call the API, which scopes. |
| Agent execution: `SessionManager`, `SessionDispatchQueue`, `SessionRetryScheduler`, `SessionSelfHealJob`, `VoiceSessionTimeoutSweeper` | owner | Start and watch sessions for any workspace. |
| Triggers and listeners: `TriggerRunner`, `CommentDispatcher`, `DriverWaker`, `StageTaskCreator`, `NextStepSweep`, `DecisionDefaultWake`, `PgNotifyBridge` (own direct connection) | owner | React to events from every workspace. |
| Push and notification fan-out: `ApnsSender`, `WebPushSender`, `NotificationPushFanout`, `FlowActivityNotifier`, `LiveActivityFanout` | owner | Cross-workspace fan-out. |
| Schedulers and sweeps: `GmailWatchRenewer`, `GscSyncScheduler`, `MicrosoftSyncScheduler`, `MeetWatchRenewer`, `DriveWatchRenewer`, `ResendDomainVerifier`, `MeetTranscriptReconciler`, `WebhookDeliveriesCleaner`, `WebhookDeliveriesReconciler`, `BlockedToolCallsCleaner`, `ShadowJudgeScheduler`, `OpenRouterBalanceMonitor`, `PosthogAccountSync`, `VoiceToolCallLogCleaner`, `OAuthSweeper`, `BriefingPushScheduler`, `LifecyclePushScheduler`, `BriefingEmailScheduler`, `SupportChatEmailScheduler`, `DailyBudgetSummaryScheduler`, `DailyBudgetCardScheduler`, `WorkspaceUsageSnapshotScheduler`, `LoopVersionPusher`, `OrphanThreadDetector`, `CapabilityScanner`, `ViesSchedulerJob` | owner | Cron jobs over all workspaces. |
| Jobs: `PurgeIdempotencyJob`, `TrashPurgeJob`, `YoutubeActionsSweepJob`, `FileUploadReaperJob`, `KeychainUndoSweeperJob`, `HeldSendSweeperJob`, `TelnyxRecordingSyncJob`, `StripePaymentSyncJob`, `LumaRegistrationsSyncJob`, `UpgradeLegacyCredentialsJob`, `RotateDeksJob`, `ChainSnapshotJob` | owner | Cron jobs over all workspaces. |
| Services reached from a route through `c.get('sessionManager')` and similar, which hold the owner `db` from boot | owner | Built once at start-up; they do not see the request transaction. |
| Credential reads (`getCredential`) when called with the request transaction | runtime, then `SET LOCAL ROLE maskin_keychain_app` | `maskin_runtime` is a member of that role with NOINHERIT, so it can switch to it but does not hold its rights; it has no grant on `credential_access_log` itself. |

To check the system paths on staging: with `RUNTIME_DATABASE_URL` set, start the app, wait for a scheduler tick and start one agent session, and read the logs for new database errors. This table is the thing to extend when a background job is added: a job that should be isolated runs `withWorkspaceScope` per workspace; one that is not belongs here.

## Risks

- A request holds one pooled connection from its first query to its response. A slow external call inside a handler holds it too. The pool is `DB_POOL_SIZE`; watch the saturation log and `inFlightCount`.
- Inside one transaction a failed statement aborts the rest. Code that catches a database error (for example a unique violation) and then queries again will fail under the runtime login unless it uses a savepoint (drizzle's nested `transaction`). Rolling out on staging first is how these are found.
- Because of the gap above, a route with no `X-Workspace-Id` is only as safe as its own checks until the database covers it.
