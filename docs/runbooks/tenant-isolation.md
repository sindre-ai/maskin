# Database tenant isolation: runtime login, workspace setting, system paths

Bet: Database-level tenant isolation. Step 1 put the runtime login and the workspace policy on three core tables (objects, events, sessions). Step 2 (migrations 0207 and 0208) covers every other table, the routes with no workspace header, and the requests that wait. The decision for every table with no workspace column is in [tenant-isolation-tables.md](./tenant-isolation-tables.md).

## What it does

- Two logins. The **owner** login (`DATABASE_URL`) runs migrations and the system paths below. The **runtime** login `maskin_runtime` (created by migration 0206) has no owner rights, no superuser, no BYPASSRLS, and cannot run DDL. The app uses it only when `RUNTIME_DATABASE_URL` is set.
- Each request that auth has proven belongs to a workspace runs on the runtime login in **one transaction**. The workspace is the `X-Workspace-Id` header (or the workspace an OAuth connection is pinned to), or, with no header, the workspace of the resource named in the path (see By-id routes below). The first statement is `set_config('app.workspace_id', <id>, true)`: the setting lasts for that transaction only, so the next request on the same pooled connection sees none. See `apps/dev/src/middleware/workspace-scope.ts` and `withWorkspaceScope` in `packages/db/src/workspace-scope.ts`.
- On `objects`, `events` and `sessions` row security is ON and FORCED. `maskin_runtime` gets a `workspace_isolation` policy (rows where `workspace_id` equals the setting; empty or missing setting matches nothing, so it fails closed). The owner login gets a `system_access` allow-all policy, so FORCE cannot lock out migrations or system paths on a host where the owner has no BYPASSRLS.
- Every other table has one of three things (migration 0207). A `workspace_isolation` policy keyed on its `workspace_id` (on `workspaces`, on its own `id`). A `workspace_isolation` policy through its parent row, for child tables with no workspace column (`messages` through `conversations`, `session_logs` through `sessions`, and so on). Or a `runtime_unscoped` allow-all policy, for tables that hold no workspace data (a person's devices, global lookups), each named with its reason in the decision table. `actors` (an agent's prompt, tools and memory are workspace data) is visible only to members of the current workspace through `workspace_members`, plus a row created in the current transaction; `api_keys` and `slack_user_links` follow their actor, and `support_relay_pairs` is visible to the two workspaces it pairs (migration 0208). `FORCE` is not set on these: no system path needs it, and the owner login keeps skipping their policies.
- A CI test (`tenant-isolation-tables.test.ts`) lists every public table and fails if one has neither a workspace policy nor a line in the decision table. The same test also fails when an allow-all table has a workspace column or a foreign key to a workspace table, has no written reason, or when the list of known gaps (only `relationships`) changes. A second (`tenant-isolation-every-table.test.ts`) reads the policies from the catalog and, for every table that holds workspace data, checks as workspace A on the runtime login that B's rows cannot be read, changed, deleted or written, and that A's own rows work.
- A handler that throws rolls its transaction back (the error handler does not rethrow, so the middleware checks `c.error`).

## Turning it on (staging first)

1. Deploy the migration (it creates the role with no password).
2. Set a password out of band: `ALTER ROLE maskin_runtime PASSWORD '...'` as the owner.
3. Set `RUNTIME_DATABASE_URL` to the same host and database with the `maskin_runtime` login, restart.
4. Check: `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'maskin_runtime'` returns four false. On a pooled (transaction-mode) endpoint, check that a workspace read still works; the middleware needs the pooler to keep one transaction on one connection.
5. Watch 5xx and p95 on the main routes, and the in-flight counter: a request now holds one pooled connection for its whole life (see Risks).

## Rollback (one change)

Unset `RUNTIME_DATABASE_URL` (or point it at the owner login) and restart. Requests go back to the owner connection and the policies stop mattering. Nothing else needs to change; the migration can stay. To remove it entirely, run `drizzle/down/0207_runtime_workspace_policies_down.sql` (puts the allow-all stand-in back on every table), then `drizzle/down/0206_runtime_role_core_rls_down.sql`, after no connection uses the role.

## System paths: what stays on the owner login, and why

None of these has a request with a workspace, or each acts for many workspaces, or outlives a request. They use `DATABASE_URL` (the owner login), as they do today.

| Path | Login | Why |
|---|---|---|
| Migrations (`packages/db/src/migrate.ts`), seeds, `apps/dev/scripts/*`, `apps/dev/src/scripts/*` | owner | Run with no request; DDL and cross-workspace backfills. |
| Auth lookups (API key, membership), idempotency, support-chat scope, list-read cache | owner | Run before the workspace is proven, or read tables with no workspace policy. |
| Requests with no `X-Workspace-Id` whose route is in `OWNER_ROUTES` (sign-in, account, workspaces and members, public pages, OAuth callbacks, webhooks, devices and the other person-level routes) | owner | No workspace is known, or the route acts across workspaces by nature. Each prefix and its reason is in `apps/dev/src/middleware/workspace-scope-routes.ts`. |
| `/api/health*`, `/api/webhooks/*`, `/api/internal/*`, `/api/voice*` | owner | Called by other systems, not by a member, or waits on a live call. |
| `/api/events` and every `.../stream` route with no workspace proven | owner | Nothing to scope to. With a workspace they run per database call (see below). |
| `/mcp` (MCP over HTTP) | owner | Mounted outside `/api`; the tools call the API, which scopes. |
| Agent execution: `SessionManager`, `SessionDispatchQueue`, `SessionRetryScheduler`, `SessionSelfHealJob`, `VoiceSessionTimeoutSweeper` | owner | Start and watch sessions for any workspace. |
| Triggers and listeners: `TriggerRunner`, `CommentDispatcher`, `DriverWaker`, `StageTaskCreator`, `NextStepSweep`, `DecisionDefaultWake`, `PgNotifyBridge` (own direct connection) | owner | React to events from every workspace. |
| Push and notification fan-out: `ApnsSender`, `WebPushSender`, `NotificationPushFanout`, `FlowActivityNotifier`, `LiveActivityFanout` | owner | Cross-workspace fan-out. |
| Schedulers and sweeps: `GmailWatchRenewer`, `GscSyncScheduler`, `MicrosoftSyncScheduler`, `MeetWatchRenewer`, `DriveWatchRenewer`, `ResendDomainVerifier`, `MeetTranscriptReconciler`, `WebhookDeliveriesCleaner`, `WebhookDeliveriesReconciler`, `BlockedToolCallsCleaner`, `ShadowJudgeScheduler`, `OpenRouterBalanceMonitor`, `PosthogAccountSync`, `VoiceToolCallLogCleaner`, `OAuthSweeper`, `BriefingPushScheduler`, `LifecyclePushScheduler`, `BriefingEmailScheduler`, `SupportChatEmailScheduler`, `DailyBudgetSummaryScheduler`, `DailyBudgetCardScheduler`, `WorkspaceUsageSnapshotScheduler`, `LoopVersionPusher`, `OrphanThreadDetector`, `CapabilityScanner`, `ViesSchedulerJob` | owner | Cron jobs over all workspaces. |
| Jobs: `PurgeIdempotencyJob`, `TrashPurgeJob`, `YoutubeActionsSweepJob`, `FileUploadReaperJob`, `KeychainUndoSweeperJob`, `HeldSendSweeperJob`, `TelnyxRecordingSyncJob`, `StripePaymentSyncJob`, `LumaRegistrationsSyncJob`, `UpgradeLegacyCredentialsJob`, `RotateDeksJob`, `ChainSnapshotJob` | owner | Cron jobs over all workspaces. |
| Services reached from a route through `c.get('sessionManager')` and similar, which hold the owner `db` from boot | owner | Built once at start-up; they do not see the request transaction. |
| Credential reads (`getCredential`) when called with the request transaction | runtime, then `SET LOCAL ROLE maskin_keychain_app` | `maskin_runtime` is a member of that role with NOINHERIT, so it can switch to it but does not hold its rights; it has no grant on `credential_access_log` itself. |

To check the system paths on staging: with `RUNTIME_DATABASE_URL` set, start the app, wait for a scheduler tick and start one agent session, and read the logs for new database errors. This table is the thing to extend when a background job is added: a job that should be isolated runs `withWorkspaceScope` per workspace; one that is not belongs here.

## By-id routes (no `X-Workspace-Id`)

A route whose path names a resource (`/api/objects/:id`, `/api/files/:id`, `/api/triggers/:id`, and the others in `RESOURCE_ROUTES`) carries no header. For these the middleware looks up the resource's `workspace_id` with one narrow query on the owner login, checks the caller is a member of that workspace (`isWorkspaceMember`, which also respects an OAuth pin), then opens the scoped transaction for that workspace. A caller who is not a member runs scoped to no workspace: the database shows them nothing and the route's own check turns that into its usual 404 or 403. A resource that does not exist stays on the owner login and the route answers 404 as before. The route's own membership check stays in place.

Every route of the app is in one of three groups: declares the header (scoped from it), is in `RESOURCE_ROUTES`, or is in `OWNER_ROUTES` with a reason. `tenant-isolation-routes.test.ts` builds the real app and fails on a route in none, so a new route cannot ship without a decision.

## Requests that wait

A request that waits on something between queries (an outside service, a desktop that is restarting, a stream that stays open) must not hold a connection idle in a transaction. These routes (`PER_CALL_ROUTES`, and every stream) set the workspace per database call instead: `perCallWorkspaceDb` in `packages/db/src/workspace-scope.ts` runs each query, and each transaction the route opens itself, as its own short transaction that starts with the setting. Same policies, two more round trips per query. `tenant-isolation-long-requests.test.ts` proves it with a real wait in the middle of the request: no runtime connection is idle in a transaction and nothing is in flight during the wait, and the same check on an ordinary request shows the transaction it avoids. To move a route onto this mode, add its prefix to `PER_CALL_ROUTES`.

## Risks

- A request holds one pooled connection from its first query to its response. A slow external call inside a handler holds it too. The pool is `DB_POOL_SIZE`; watch the saturation log and `inFlightCount`.
- Inside one transaction a failed statement aborts the rest. Code that catches a database error (for example a unique violation) and then queries again will fail under the runtime login unless it uses a savepoint (drizzle's nested `transaction`). Rolling out on staging first is how these are found.
- Owner routes (the `OWNER_ROUTES` list) are only as safe as their own checks: the database does not cover them. They are listed so the list can be shortened one route at a time.
- Child tables with no workspace column are isolated through their parent row. `relationships` (edges between objects, sessions and actors) is the one known gap: it has no workspace column and no single parent, so on the runtime login workspace A can read and change workspace B's edges (the routes check both ends, the database does not). It is named in the decision table and closed by [Give relationships a workspace column](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/e04fb7cb-0697-45ed-80ad-d29604129cff). The bet cannot go to production on the runtime login before that task is done.
- An actor created in a request is visible to that request only while its transaction runs (the policy matches `created_at = now()`, the transaction's start time), until its membership row is written. Another transaction would need to start in the same microsecond to match, and could then only see an actor that has no membership in its own workspace. A request that reads an actor who is no longer a member of the workspace (for a name on an old event) sees no row, so a name can come back empty on the runtime login; the follow-up that runs the whole suite on that login is where this shows up.
- Tables with no workspace data (`runtime_unscoped`) stay open to the runtime login.
- A query that reads another workspace's rows on purpose (a count across workspaces, a cap check over everything a person owns) now sees only its own workspace under the runtime login and returns a smaller number without an error. Staging with the real traffic is where these show up; the by-id lookup and the membership check run on the owner login for this reason.
- The suite connects as the owner login (it seeds many workspaces at once). Only the isolation tests connect as the runtime login. Running the whole suite as the runtime login is not done.
