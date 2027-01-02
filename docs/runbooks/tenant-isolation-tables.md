# Tenant isolation: decision for tables with no workspace column

Part of [tenant-isolation.md](./tenant-isolation.md). Migration 0207 puts a `workspace_isolation` policy on every public table that has a `workspace_id` column (and on `workspaces`, keyed on its own `id`); migration 0208 adds one on `actors`, `api_keys`, `slack_user_links` and `support_relay_pairs`; migration 0214 adds one on `work_items`, `work_item_claims` and `event_seals`, which main created after 0207 had run its sweep. Migration 0219 adds one on `capability_grants`, `access_stops`, `access_protections` and `agent_caps`, which the access bet created after that sweep. This file is the written decision for every table that has no such column. `apps/dev/src/__tests__/integration/tenant-isolation-tables.test.ts` reads it and fails when a public table is in neither group, so adding a table means adding a line here (or a `workspace_id` column and a policy).

Kinds:

- **parent**: the workspace is reached through a parent table. The policy is `workspace_isolation` with `EXISTS` on the parent row, and the parent has its own policy, so the check nests. Enforced by the database.
- **linked**: the workspace is reached through the table's own links, not one `workspace_id` column (migration 0208). `actors` is visible when the actor is a member of the current workspace through `workspace_members`, or was created in the current transaction (a new actor is written before its membership row, and `INSERT ... RETURNING` needs to see it). A support chat relay actor has no membership row, so migration 0213 adds a read-only policy (`actors_support_relay_read`) that shows it only to the workspace named in its `metadata.support_relay.workspace_id`; it gives no insert, update or delete right. `support_relay_pairs` is visible to either workspace it pairs. Enforced by the database.
- **person**: a login or device record of one actor, not a workspace's data, with no secret an agent or a workspace owns. The runtime login keeps an allow-all `runtime_unscoped` policy. Every person table is reached only by account routes (no workspace header, owner login) and by fan-out jobs on the owner login. A table that holds an agent's secrets, prompts or keys, or points at a workspace, is never `person`: it is `linked` or `parent`. The CI guard fails a `person` or `global` table that has a workspace column or a foreign key to a workspace table.
- **global**: shared lookup data, the same for every workspace. `runtime_unscoped`.
- **gap**: holds workspace data and is not isolated by the database yet. `runtime_unscoped`, and the reason names the task that closes it. The CI guard pins the list of gaps, so a new one cannot be added without editing the test.
- **system**: only the owner login and a named role touch it. The runtime login has no grant.

| Table | Kind | Reason |
|---|---|---|
| `_migrations` | system | Migration bookkeeping. |
| `credential_access_log` | system | Written through `maskin_keychain_app` (migration 0087), which has its own two policies. |
| `actors` | linked | A person or agent can be a member of many workspaces; the workspace link is `workspace_members`. An agent's system prompt, tools and memory are workspace data, so another workspace's actors are not visible. Auth reads the table on the owner login. |
| `api_keys` | parent | Through `actors` (`actor_id`): a key is visible when its actor is. Holds hashed keys of agents. |
| `password_reset_tokens` | person | Hashed reset token of one account; used by the sign-in routes, which have no workspace and run on the owner login. |
| `device_auth_codes` | person | Short-lived device sign-in code; used before any workspace is known, on the owner login. |
| `device_tokens` | person | One phone or browser of one person, read by the push fan-out on the owner login. No prompt, key or workspace content. |
| `web_push_subscriptions` | person | One browser of one person, read by the push fan-out on the owner login. No workspace content. |
| `notification_preferences` | person | Settings of one person (`/api/notification-preferences`, an owner route). No workspace content. |
| `slack_user_links` | parent | Through `actors` (`actor_id`): it names the person's default workspace, so it is visible only with its actor. Slack webhooks read it on the owner login. |
| `support_relay_pairs` | linked | Pairs a customer workspace with the internal one, so a pair is visible to either of its two workspaces (customer or internal id equals the current one). |
| `relationships_orphaned` | system | Edges that no workspace could be found for, set aside by migration 0212 before `relationships.workspace_id` became NOT NULL. Owner login only; the runtime login has no grant. |
| `agent_servers` | global | Which agent hosts exist. Written by the boot-time sync, which runs as the owner. |
| `marketplace_loops` | global | The Marketplace catalogue. |
| `marketplace_loop_items` | global | Rows of the Marketplace catalogue. |
| `trial_promo_codes` | global | Promo code definitions, the same for every workspace; no tenant content. |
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
