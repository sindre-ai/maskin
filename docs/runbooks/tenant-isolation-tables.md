# Tenant isolation: decision for tables with no workspace column

Part of [tenant-isolation.md](./tenant-isolation.md). Migration 0207 puts a `workspace_isolation` policy on every public table that has a `workspace_id` column (and on `workspaces`, keyed on its own `id`). This file is the written decision for every table that has no such column. `apps/dev/src/__tests__/integration/tenant-isolation-tables.test.ts` reads it and fails when a public table is in neither group, so adding a table means adding a line here (or a `workspace_id` column and a policy).

Kinds:

- **parent**: the workspace is reached through a parent table. The policy is `workspace_isolation` with `EXISTS` on the parent row, and the parent has its own policy, so the check nests. Enforced by the database.
- **person**: belongs to one actor (a login, a device, a notification setting), not to a workspace. The runtime login keeps an allow-all `runtime_unscoped` policy. Not isolated by workspace; the routes that use it are the account routes, which carry no workspace header and stay on the owner login.
- **global**: shared lookup data, the same for every workspace. `runtime_unscoped`.
- **polymorphic**: points at rows of several tables, so no single parent exists. `runtime_unscoped`; route code checks both ends (see `routes/relationships.ts`). Named as the weakest spot: hardening it needs a workspace column on `relationships`.
- **system**: only the owner login and a named role touch it. The runtime login has no grant.

| Table | Kind | Reason |
|---|---|---|
| `_migrations` | system | Migration bookkeeping. |
| `credential_access_log` | system | Written through `maskin_keychain_app` (migration 0087), which has its own two policies. |
| `actors` | person | A person or agent can be a member of many workspaces; the workspace link is `workspace_members`. |
| `api_keys` | person | Belongs to one actor; read by auth before a workspace is proven. |
| `password_reset_tokens` | person | Account routes, no workspace. |
| `device_auth_codes` | person | Device sign-in, no workspace. |
| `device_tokens` | person | One phone or browser of one actor. |
| `web_push_subscriptions` | person | One browser of one actor. |
| `notification_preferences` | person | Per actor; a workspace column is optional there. |
| `slack_user_links` | person | Links a Slack user to an actor. |
| `support_relay_pairs` | person | Pairs a support chat with an actor. |
| `relationships` | polymorphic | Edges between objects, sessions and actors. |
| `agent_servers` | global | Which agent hosts exist. Written by the boot-time sync, which runs as the owner. |
| `marketplace_loops` | global | The Marketplace catalogue. |
| `marketplace_loop_items` | global | Rows of the Marketplace catalogue. |
| `trial_promo_codes` | global | Promo code definitions. |
| `api_route_timing_minutes` | global | Request timing, no tenant content. |
| `idempotency_records` | global | Request keys, no content; written by the idempotency middleware on the owner login. |
| `linkedin_tool_calls` | global | Provider call log keyed by request id. |
| `youtube_quota_usage` | global | Daily quota counter for the shared API key. |
| `messages` | parent | Through `conversations` (`conversation_id`). |
| `conversation_participants` | parent | Through `conversations`. |
| `conversation_pending_turns` | parent | Through `conversations`. |
| `message_reactions` | parent | Through `messages`. |
| `message_thread_reads` | parent | Through `messages` (`root_message_id`). |
| `session_logs` | parent | Through `sessions`. |
| `session_dispatch_attempts` | parent | Through `sessions`. |
| `file_comments` | parent | Through `files`. |
| `file_proposal_changes` | parent | Through `file_proposals`. |
| `loop_active_days` | parent | Through `installed_loops`. |
| `trigger_cooldowns` | parent | Through `triggers`. |
| `trigger_dispatches` | parent | Through `triggers`. |
| `receipt_intake_keys` | parent | Through `receipt_intakes`. |
| `agent_skills` | parent | Through `workspace_skills`. |
| `oauth_authorization_codes` | parent | Through `oauth_grants`. |
| `oauth_tokens` | parent | Through `oauth_grants`. |
| `comment_responder_claims` | parent | Through `events` (`source_comment_event_id`). |
