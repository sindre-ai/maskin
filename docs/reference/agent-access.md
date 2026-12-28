---
title: Agent access (grants)
slug: agent-access
description: Which agents may use an integration or a saved credential, and how — read, read & write, or none — how it is enforced, and how an agent is told.
last_updated: 2026-12-28
---

# Agent access (grants)

A person decides what each agent may do with each connected integration, each saved credential and each custom tool server. The Maskin MCP is the exception: it is on every agent, read & write, and nobody can change that.

## A workspace that has moved to grants

Once a workspace has moved (`workspaces.settings.grants_moved_at`, set by `apps/dev/scripts/move-to-grants.ts`), every door answers from the `capability_grants` table and none reads `agent_grants`, `agent_chat_grants`, the integration defaults or `mandates` for a decision. The old tables stay as the frozen record and take no writes (409). A workspace that has not moved keeps today's path, step for step. `GATE_READS_GRANTS` (`lib/mandates/moved-marker.ts`) is the one switch: the move is refused while it is off.

- **Level of an agent for a tool** (`loadAgentLevels`, so the hosted tools, the gateway, the GitHub proxy, sends, the launch access list and the credential check): `levelFromGrants` in `lib/mandates/grants-as-rules.ts`. The capability is the send kind of the tool's group (`email`, `slack_message`, ...), else `tool:<provider>`. A saved key or login is its own capability, `credential:<integration id>`, because every key shares the provider name `custom`. Rungs map as Off to no access, Read to read, Ask and Check then do to Draft, Do and tell and Do to Full. An agent with no own grant of its own follows the default row (added later), and with neither it is Off.
- **Rules** (`loadMandateRows`): `rowsFromGrants`. An exception is a row and keeps the id of the old row, so a held send still finds it. `loadOldMandateRows` reads the old table, for the move and its report only.
- **Chat lift**: a grant with a chat and an end. It counts in its own chat and before its end, and never over Read. "Allow in this chat" for a saved key writes one (8 hours); "Always allow" and a new key write an own grant at Do.
- **Object writes** read the grants for every workspace, and an agent with no grant gets Do.

## One source of truth, shown the same everywhere



Access lives in `agent_grants` plus `integrations.default_agent_access`, resolved by `lib/integrations/agent-access.ts`. Every screen and tool reads that, never its own copy, and a change made anywhere shows up everywhere:

| Surface | Reads | Changes through |
|---------|-------|-----------------|
| Integrations page | `GET /api/integrations` (`defaultAgentAccess`, `agentGrants`) | the grants and default-access routes |
| Keychain page | the same list | `PUT /:id/grants` |
| Agent page (Tools and access) | `GET /api/actors/:id/access` | the same grants routes |
| `get_actor` (`access`) | `GET /api/actors/:id/access` | `update_integration_access` |
| `list_integrations` | `GET /api/integrations` | `update_integration_access` |
| `list_keychain_credentials` | `describeAgentAccess` | `request_keychain_access` (a person allows) |
| Launch prompt and attached servers | `listAgentAccess` / `attachesServer` | (never written: read at launch) |

`GET /api/guardrails` is a read-only roll-up for the Autonomy and guardrails page: per agent how many integrations it has at each level (from `describeAgentAccess`; the level also decides sending), plus the workspace's daily target. It stores nothing. `daily_budget_enforced` is false until a session start path checks the target; do not show a limit as in force before that.

Rules that keep it that way:

- Add a new place that shows or changes access by reading `describeAgentAccess` / the grants routes, not by recomputing it. "Is the MCP server attached" is `attachesServer()`, used by launch and by every report of it.
- Wording comes from `@maskin/shared` (`AGENT_ACCESS_LABELS`, `AGENT_ACCESS_EFFECT`, `agentAccessEffectLine`): "Read", "Draft", "Full access" (stored as `read_write`), "No access", each with a one-line effect next to it in every picker. Draft is offered only where the provider has something to prepare for a person to check (`providerOffersDraft`); a refusal names the level it needs. There is no write-only level: an agent that may change something may also look at it.
- An Apple build from before Draft cannot read the new value (it shows it as "No access"). The grants and integration-list routes therefore send `draft` as `read` to an Apple caller that does not send `X-Client-Levels: draft` (`levelForClient`). Builds that know Draft send that header on every request.
- Web: the per-agent access query is nested under `queryKeys.integrations.all(workspaceId)`, and the SSE handler invalidates that key on every `integration` event, so an open page refreshes when access changes elsewhere.
- `apps/dev/src/__tests__/integration/access-alignment.test.ts` changes access through every entry point and asserts the list, the agent view, the session list and a real launch agree after each. Extend it when you add an entry point.

## The Maskin MCP is not a choice

Without it an agent cannot read or write anything in Maskin, so it is attached to every session whether or not the agent's own config lists it (`session-manager.ts`, via `hasMaskinMcpEntry` / `MASKIN_MCP_SERVER` in `lib/mcp-session-header.ts`). It has no grant row and no control: the Integrations page (under Custom tools) and the agent page (under Tools) show it as a locked "Read & write" row, and `describeAgentAccess` reports it as `maskin_mcp` so every screen says the same thing. An agent that already lists it (the usual case for older agents) does not get a second one.

## Tools: custom MCP servers

An MCP server a person adds by hand (a command to run, or a URL to call) is a workspace-level **tool server**, managed in the **Custom tools** section of Settings → Integrations and shared with agents through the same grants, instead of being set up on each agent. The agent page no longer has a Tools editor; its "Tools and access" section lists what the agent has and switches it on or off.

- One `integrations` row per server: `provider = custom-mcp`, `provider_mode = registered`, `display_name` is its name, `external_id` is the row id (the unique index on workspace, actor and provider would otherwise let a workspace hold one). The definition (command, args, env, URL, headers) is the encrypted `credentials` blob; `config.custom_mcp` is a non-secret summary (`transport`, `target`) that every member can see.
- `default_agent_access` starts `none`: a new server reaches no agent until a person picks them, or turns on **All agents** (`read`).
- **Levels depend on whether Maskin can sit in front of the server.** An HTTP server at a public address (`isGatewayable`; recorded as `config.custom_mcp.gated`) has the same Read / Draft / Full access / No access as a built-in integration, enforced by `/api/custom-mcp-servers/:id/gateway` (the same proxy as the provider gateway: Maskin keeps the server's headers, the agent signs in with its own key, a refused write never reaches the server). Tools are classified read or write by the server's own hints, then by name, failing closed (`tool-kinds.ts`). A stdio server runs inside the agent's container and a URL that is a `${PLACEHOLDER}` or a private, loopback or link-local address cannot be reached from the API, so those are on (`read_write`) or off (`none`) only, and the grants routes refuse `read` for them. The gateway also refuses a name that resolves to a private address. An edit that makes a gated server ungateable turns its Read grants into No access.
- **Tool levels** (`tool_levels` in the server definition, optional, 1 to 200 names) place named tools on a gated server: each is `read`, `draft` or `full`, by the name the server gives it (exact match, no prefix or case folding). This replaces the old list of allowed tools, so a server has one place that says what an agent may do. Once a server has `tool_levels`, only the tools it names are placed and **every other tool is Full**, including one that would read by name and one the vendor adds later: a Read or Draft agent never reaches a tool nobody looked at. Without `tool_levels` the sorter places tools as for any hosted server (a read by hint or name, anything else needs Full). The agent's level then covers a tool at or below its own: Read covers `read`, Draft covers `read` and `draft`, Full covers all. The gateway marks each tool in `tools/list` (a tool the agent's level does not cover says what it needs) and refuses a `tools/call` for one as a failed tool result that never reaches the server. Draft is offered on a server only when it has a tool placed at `draft` (`config.custom_mcp.drafts`); elsewhere the grants routes refuse it. Set it through `POST` or `PUT /api/custom-mcp-servers`; there is no field for it in the Custom tools form yet. It is refused on a server the gateway cannot sit in front of (stdio, `${PLACEHOLDER}` or private address), because there it could not be enforced, and an edit that makes a gated server ungateable turns its Read and Draft grants into No access.
- **The old allowed-tools list is gone** (`allowed_tools`, no longer accepted on write). `migrateCustomServerToolLists` (`lib/integrations/migrate-custom-server-tool-lists.ts`) runs at startup after the agent-tool-server move and is idempotent: for a server that still has a list, each listed tool is placed by the sorter (a read is `read`, any other listed tool is `draft`), every tool off the list stays unplaced (Full), and the server's Read and write grants and its default for agents with no grant become Draft, in one transaction. So no agent can call a tool it could not call before, and the unlisted tools open only when a person sets Full. A server with no list is not touched. Until a row has been moved the gateway keeps refusing every tool off its list, and a save over it answers 409.
- At launch an agent with access gets the server under `custom-<name>-<id>` (`customServerKey`), pointed at the gateway when it is gated so the agent never holds its headers; one the agent already carries is not attached twice. The launch prompt's access block leaves custom servers out: they are simply there or not.
- API: `POST /api/custom-mcp-servers`, `GET|PUT /api/custom-mcp-servers/:id`; removal is `DELETE /api/integrations/:id`. Humans only; editing is for whoever added it or a workspace admin. A read returns env and header values (and secret-looking args) masked; sending the mask back keeps the stored value, but only while the command or URL is unchanged, so a mask cannot be used to send a stored secret somewhere new.
- **Saved credentials instead of pasted secrets.** An env or header value can name a Keychain credential, written `${KEYCHAIN_BYO_APIKEY_STRIPE}` (a login is `..._USERNAME` / `..._PASSWORD`), which the form's "Saved credential" picker inserts. The server stores the reference, never the secret, so rotating the key in the Keychain updates every server that uses it. A reference is accepted only in env and header values (not the command, args, URL or a name), only for a credential that exists, and only from whoever saved that credential or a workspace admin, so nobody can aim a server at someone else's key; it is re-checked when the command or URL changes. It is filled in per credential access: for a gated HTTP server Maskin reads it as the calling agent at call time (grants apply, the read is audited, the agent never sees it); for a server that runs in the container, envsubst fills it from the `KEYCHAIN_` env the Keychain injects. An agent without the credential does not get a container server (the launch prompt says which credential it needs and points at `request_keychain_access`); a gated server stays attached and its calls fail with the same message. A reference shows back unmasked; any other value stays masked.
- It is not a provider you "connect": `/providers` leaves it out and `POST /api/integrations/custom-mcp/connect` refuses it.
- **Existing servers move up.** On startup `migrateAgentToolServers` (`lib/integrations/migrate-agent-tool-servers.ts`) turns each server found in an agent's `tools.mcpServers` into one row, with a read & write grant for every agent that had it, and removes it from the agent. The same server on several agents is one row. Left alone: the Maskin entry, anything that belongs to a connected integration (`/api/integrations/...`, a provider's own MCP URL, GitHub), and anything that does not validate. It is idempotent and takes an advisory lock per workspace. An agent created later with `tools.mcpServers` set through the API still works at launch, but nothing shows or edits it on the agent page.

## The model

- `agent_grants` holds one row per `(integration, agent)` with `access` = `none`, `read` or `read_write`. `none` is an explicit no that beats a `read` default, so one agent can be taken off an integration the others can read. Unique on `(integration_id, actor_id)`; cascades when either side is deleted.
- `integrations.default_agent_access` is what an agent with **no row** gets: `read` (the default for every ordinary integration), `read_write` (every agent may also write) or `none`. A per-agent row still beats the default in both directions, e.g. one agent held to `read` while the rest write. Read & write is the risky level, which is why the default for an ordinary integration is `read`.
- A **Keychain credential** (a saved API key or login) has no default and no read/write split: an agent has it or it does not. A grant row means on (stored as `read_write`, never `none`); no row means off. This holds for people too — only ordinary integrations let a person through.
- Resolution lives in one place: `apps/dev/src/lib/integrations/agent-access.ts`. Do not re-derive it.

| Situation | Access |
|-----------|--------|
| Ordinary integration, agent has a row | the row |
| Ordinary integration, no row | `default_agent_access` |
| Saved key or login, row exists | on |
| Saved key or login, no row | off |
| Actor that does not exist | none |

## Read & write and sending

`read_write` (Full) lets an agent use every tool of the integration, including the ones that send in the company's or a person's name (Slack posts, LinkedIn messages, posts and invitations, email through Gmail and Resend). **The level alone decides whether a send goes out at once or waits for a person.** There is no separate send setting: the `send_permissions` table was folded into the level and its action groups by migration 0183. `decideSend` in `apps/dev/src/lib/send-gate.ts` takes the send tool, works out its [action group](#action-groups) and reads the agent's effective level for that tool (`resolveEffectiveLevel`: the group's level if a person set one, else the integration level) on every call:

- **Full** sends the call as given.
- **Draft** needs a draft and a person's approval of that exact text: on its card (editing the text there first if they want), or by saying yes in a chat (`approve_draft_from_chat`). See [drafts](./drafts.md). The send tools are the Draft level's tools on Gmail (`gmail_send_email`), Resend (`resend_send_email`), LinkedIn and Slack (`DRAFT_TOOLS` in `tool-kinds.ts`), so there is no second Draft form of a send.
- **Read** and **No access** refuse the send, whatever the agent says.

The effective level is the saved level, lifted by an Allow for one chat (to Draft where the provider has Draft, so a chat never opens a direct send), and capped at Draft when the calling session runs under a flow in pilot (`forSendSessionId` in `loadAgentLevels`; the agent's saved level is unchanged and a refusal says the flow is the reason). An agent is told which integrations wait for a person in the "Sending" note of its launch prompt (`buildSendLevelNote`); nothing is said for integrations on Full.

Migration 0183 left every integration level as it was and moved the old modes into groups. Per agent and group it took the lowest mode of the group's kinds in force (agent row, then workspace default, then the starting table): deny became group Read, ask first became group Draft, always allow saved nothing. Workspace defaults went into the integration's default groups the same way. A group is only saved when it is below the level it sits in, so nothing opened. An agent can again be Full for email and ask-first for LinkedIn posts inside one integration, as a group level.

## Sending email through Gmail

Google's hosted Gmail tool can only create drafts, so Maskin serves the send itself: the `gmail_send_email` MCP tool, `POST /api/integrations/gmail/send` (`apps/dev/src/routes/integrations-gmail.ts`).

- **Sending needs Draft or Full, and then the level decides.** An agent with **Read** or no access cannot send, not even an approved email. With **Full** it passes `to`/`subject`/`body` (or an `object_id` draft nobody approved) and the email goes out; the response says `mode: direct`, a repeat of the same text within 24 hours is refused, and a draft that already went is refused. With **Draft** a direct send is refused with instructions to ask, and only an approved draft or an answered approval card goes out (`mode: approved_draft`). There is no per-recipient exception (a protected contact, an opt-out) in this route.
- **Asking is the For You approval card.** The agent posts a comment with a `decision` whose `draft` is the email (`to` with a real address, the text starting with a "Subject: ..." line so the person approves the subject too) and exactly one `destructive` option, the send. A person's tap is stored as a reply under the card. The agent then calls the tool with `approval_comment_id`.
- **The server reads the approval back rather than trusting the agent.** The card must be the caller's own. The latest answer under it must come from a person (an agent's reply never counts) and equal the send option. The draft's text must not have changed since that answer, because the person approved other text: only a logged edit to its content counts (moving the task to another status or changing its driver does not), and an object that moved on with no logged reason is treated as changed. Then the email goes out exactly as the card shows it.
- **One approval, one email.** The send claims the approval before calling Gmail (`send_claim` events on the integration, serialised with an advisory lock). Gmail refusing it releases the claim; an unclear failure (5xx, dropped connection) locks it, since sending again could deliver it twice. A direct send is also refused if the same email went out in the last 24 hours.
- No new OAuth scope: `gmail.compose` is already requested and covers sending.

## Sending email through Resend

Maskin serves the Resend send as well: the `resend_send_email` MCP tool, `POST /api/integrations/resend/send` (`apps/dev/src/routes/integrations-resend.ts`). It works like the Gmail send above, with these differences:

- **Its own level.** `resend_send_email` and Resend's own send tools follow the agent's level on Resend, not its level on Gmail, so one never opens the other. The own address email group has a built-in level of Draft (`defaultLevel` in `tool-groups.ts`, the only group with one): lookup is the agent's saved group level, then the integration's default group level, then the built-in Draft, then the integration level. It only caps, so Read and No access stay, a chat Allow never lifts it above Draft, and only a saved Full on the group lifts it (a person with owner or admin rights, or an agent's `request_integration_access`, which goes to a person as a card). A new Resend agent on Full with no saved group therefore starts at Draft, as the old starting table did. Migration 0183 saves group Full where an Always allow was in force (agent row, then workspace default), so an agent that sent on its own still does.

- **Only `object_id`.** The email is the draft object (`metadata.kind = "email"`) as it reads now. A `to`, `subject`, `body` or `from` in the call is refused, not ignored.
- **The sender is the agent's mailbox, read on the server.** It lives in `actors.metadata.mailbox`. Only a human workspace admin or owner can set it (`PATCH /api/actors/:id` with `mailbox`; an address is one plain address and one agent holds it). The `email` column is not used: any workspace member can change it. No mailbox, no send. The draft cannot name a sender either.
- **The approval is the idempotency key** (`maskin-email-{object_id}-{approval event id}`), so Resend delivers a retry once. A draft sent without an approval (an agent on Full; the response says `mode: direct`) uses `maskin-email-{object_id}-direct-{content hash}` and is refused once it has a `delivered` event. A refusal or an unclear failure releases the approval (`resend_action: send_released` on the integration) and the same call can be made again; a confirmed send locks it.
- Resend's own send tools through the gateway (`send-email`, `send-batch-emails`, `send-broadcast`, `send-inbox-draft`, `send-new-inbox-email`, `reply-to-inbox-thread-email`, `forward-inbox-thread-email`) work for an agent whose level for them is Full (unless its flow is in pilot), and are refused with a pointer to `resend_send_email` for one whose own address email group is on Draft (`RESEND_SEND_TOOLS` in `mcp-gateway.ts`). `resend_send_email` itself sends the draft at once on Full, and only an approved draft on Draft.

## API

All humans-only, writer role, and only the person who connected the integration or a workspace admin/owner. Each change writes an `events` row (and a `scope_changed` audit row for a Keychain credential).

- `GET  /api/integrations/:id/grants` — default access, mode (`keychain` | `standard`), explicit grants.
- `PUT  /api/integrations/:id/grants` — replace every explicit grant at once.
- `PUT  /api/integrations/:id/grants/:actorId` — set one agent's access.
- `DELETE /api/integrations/:id/grants/:actorId` — remove it; the agent falls back to the default.
- `PUT  /api/integrations/:id/default-access` — `read`, `read_write` or `none`. Not allowed for a saved key or login.

`GET /api/integrations` returns `defaultAgentAccess` and `agentGrants` on each row. Chat capture takes `agentIds` (omitted: the session's agent; `[]`: nobody).

## Enforcement

1. **Keychain.** `getCredential` and the launch-time env injection check the grant.
2. **Maskin-hosted MCPs (Slack, LinkedIn, Google Meet).** `tool-gate.ts` wraps tool registration. Every tool is classified read or write by `tool-kinds.ts` (curated lists; anything unlisted is a write). A tool the agent cannot use is marked `[Unavailable: …]` in its description, and a call is refused with a message that says what was needed and who can grant it.
3. **Hosted MCPs (Gmail, Google Calendar, Linear, PostHog).** These go through `/api/integrations/:provider/gateway`. The agent signs in to Maskin with its own key; Maskin holds the provider token, refuses writes for read-only agents, and forwards the rest. At launch these providers' tokens are **not** put in the container, and any MCP entry pointing at the provider's own URL is rewritten to the gateway.
4. **Up front.** The launch system prompt gets an `## Integration access` block listing the agent's level per connected integration.

A refused call writes an `agent_access_denied` event on the integration.

## Attaching the tools

Access is also what attaches an integration's MCP server to an agent: at launch, every connected integration the agent can use (default read, or a grant) gets its server, with no per-agent setup. No access means no server. LinkedIn attaches one server per connected identity. A server the agent already added by hand at the same URL is not attached twice. A change on the Integrations page applies from the next session.

## Asking for a credential that already exists

Two MCP tools, used inside a chat:

- `list_keychain_credentials` — names, kind and whether the agent already has each. Never a value.
- `request_keychain_access` — posts an Allow / Not now card (`metadata.keychain_access_request`). The person chooses how long: **Allow in this chat** (`scope: 'chat'`, a row in `agent_chat_grants`: this agent, this conversation only, gone with the chat) or **Always allow** (`scope: 'always'`, a normal `agent_grants` row until removed). Either calls `POST /api/integrations/:id/allow-from-chat`, which grants *the agent whose session asked* (a person only: whoever saved it, or a workspace admin), audits it, and restarts that session so it has the credential: an API key is in its environment, but a saved login never is. The agent types a login on its computer with `desktop_type` and `{{keychain:<Name>.password}}`, which Maskin fills in (`lib/integrations/keychain-typing.ts`), so the password never reaches the session. Turning the credential off for the agent removes both kinds. Not now only sends the agent a message. A chat-scoped Allow shows as `scope: 'this_chat'` in `list_keychain_credentials`, as `chatGrants` on the integration list, and as "Only in N chats" on the agent page. `request_keychain_credential` remains for a credential that does not exist yet.
- `request_integration_access` — for an integration that is already connected but not allowed for the agent, or not at the level it needs (`integration_id` from `list_integrations`, `level` `read` or `read_write`, optional `reason`). Posts an Allow / Not now card (`metadata.integration_access_request`). Allow calls `POST /api/integrations/:id/allow-access`, a person only (whoever connected it, or a workspace admin), which sets the agent's own entry to that level (the same per-agent access as Settings → Integrations, audited as `agent_grant` with `via: 'chat_card'`) and restarts that session so it knows. It only ever raises: an agent that already has the level, by entry or default, is left as it is. An agent cannot allow itself; `update_integration_access` still refuses agents. A saved key or login goes through `request_keychain_access` instead. For Google Calendar, Google Meet, Gmail and Linear only (the list is code: `CHAT_LIFT_TEXT` in `lib/integrations/chat-lift.ts`), a write ask also gets **Allow in this chat for 8 hours**: `allow-access` with `scope: 'chat'` writes an `agent_chat_grants` row with `expires_at` 8 hours out, and `resolveAgentAccess` / `listAgentAccess` return `read_write` for that agent in that conversation only while it has not expired. The server learns the conversation from the `X-Maskin-Session-Id` header (the plain session id, not signed) that the Calendar, Gmail and Linear gateway entries and the Meet entry carry; a header that is not this agent's own unfinished session in this workspace is ignored and the call gets the standing level. The card text is fixed per provider and the tool named is the one the refused call used. Any other provider gets a 403 on `scope: 'chat'`. The card post writes one `chat_access_card` / `shown` event in the same transaction as the message, and an Allow writes its `agent_grant` event with `outcome: 'allowed'` and the same `session_id` and `conversation_id`, so Allow over shown is the Allow rate. A Gmail lift covers every write tool except sending: the send approval is separate from the access level and is unchanged by a lift (`gmail_send_email` still refuses an email nobody approved). The access block and the refusal text point agents at this tool when a person is in the chat.
- `add_mcp_server` — for a tool (MCP) server the agent knows how to run or reach: `name`, then `command` and `args` (runs in its container) or `url` (remote), non-secret `env` and `headers` (a value may be a `${KEYCHAIN_...}` reference), and the names of what the person must type in (`secret_env`, `secret_headers`). Posts an Add / Not now card (`metadata.mcp_server_request`) that shows the command or address and an input per secret. The route (`POST /api/sessions/:id/mcp-server-card`) refuses a definition that could not be added by hand, a name in both the values and the secrets, and a key-looking arg, so the message never holds a secret. Add is the person's own two calls, never the agent's: `POST /api/custom-mcp-servers` (a person only) with the typed secrets, then `POST /api/integrations/:id/allow-access` at `read_write` for the agent whose session asked, which restarts that session so the server is attached. If the second call fails the card keeps the saved server and a retry only gives access. Not now only sends the agent a message.

## Action groups

On LinkedIn, Gmail, Slack, Resend and GitHub a person can set a level for a named group of actions inside the same row: LinkedIn posts at Full while messages stay at Draft. A group left alone follows the level of the row.

- **Storage.** `agent_grants.group_levels` and `integrations.default_group_levels`, a nullable json object of group key to `read`, `draft` or `read_write`. No new table. An agent with its own row uses that row's groups, an agent with no row uses the integration default's (the same rule as the level).
- **The map.** `tool-groups.ts` lists, per provider, each group with its exact tool names, its send kinds and whether Draft means something (`draft`). Groups: LinkedIn posts, comments, messages, connection requests, withdraw and delete (Read or Full only); Gmail send; Slack messages, reactions (Read or Full only), deletes (Read or Full only); Resend email from the agent's own address; GitHub issues and comments, branches and pushes, pull requests and merges, and repository admin (each Read or Full only, reads follow the level of the row). A write tool in no group follows the level of the row, and a test fails when a tool Slack or LinkedIn registers is neither in a group nor listed in `NO_GROUP_TOOLS`.
- **The one function.** `effectiveLevel(inputs, tool)` in `agent-access.ts` gives the level that decides one call: its group's level if the row sets that group, else the level of the row (lifted by a chat Allow, capped in a flow in pilot). The tool list the agent sees, the gateway, the Maskin-hosted servers (`gateMcpServer`), `gmail_send_email` and `resend_send_email` all ask it through `loadAgentLevels(...).forTool(tool)`, and `listAgentAccess` reports the groups beside the level.
- **Rules.** Level none switches everything off and the groups are ignored. A group may sit above or below the level. An Allow for one chat lifts the level and never a group a person set. A session under a flow in pilot caps every group that sends (set or following Full) at Draft. A stored key the code no longer knows is ignored, and a level a group cannot take reads as Read. `checkGroupLevels` is the check for a write: Draft is refused on a group with no draft path, and unknown keys are dropped.
- **Where a person sets it.** Settings, Integrations, Agent access, and the agent page: under the level of an agent (and of "All other agents") on a provider that has groups, a "Per action" line that names the groups differing from the level and opens one row per group (Same as above, Read, Draft where the group has a draft path, Full access, each with its effect line). The groups a provider has come from the API (`actionGroups` on the integrations list, `groups` on `GET /actors/:id/access`), so a screen keeps no copy of the map. `PUT /integrations/:id/grants/:actorId` takes `groupLevels` and `PUT /integrations/:id/default-access` takes `defaultGroupLevels`: left out, the saved groups stay (an app that only sends a level changes nothing else), `null` clears them, and Draft on a group with no draft path is a 400 that names the group. An agent entry that matches the default is kept while it has groups of its own.
- **What an agent is told.** The launch text lists the groups that differ from the level ("Per action: Posts: Full access; Messages: Draft") and names a group at Draft in the send note. A refusal names the group and what to ask for ("needs Full access to LinkedIn posts ... call request_integration_access with level read and groups posts read_write"). `get_actor` shows each group's level next to the integration level, and says whether a person set it or it follows the level.
- **Asking for a group.** `request_integration_access` takes `groups` (group key to level): the card lists them, `level` stays the lowest level for the rest, and Allow (`allow-access` with `groups`) only ever raises a group, never lowers one an agent has. `update_integration_access` takes `groups` per agent and `default_group_levels`, which replace the saved groups. The card metadata keeps `level` at Read when an agent asked for Draft, because an app from before Draft drops a card with a level it cannot read; `asked_level` is the real ask.

## Classification

`tool-kinds.ts` is fail-closed. For providers Maskin hosts, a tool is a read only if it is in the provider's curated set. For gateway providers the order is: the server's own `destructiveHint` (write), its `readOnlyHint` (read), then a name rule that requires a read verb (`get_`, `list_`, `search_`, …) and no write word anywhere in the name. A wrong "write" costs a refused call; a wrong "read" lets an agent act without permission, so ambiguity resolves to write.

When you add a tool to a provider Maskin hosts, add it to `READ_TOOLS` if it only reads. Otherwise do nothing.

## What is not gated

- **GitHub.** Its MCP server runs in the container with the installation token, which git itself also needs. Its limit is the GitHub App's permissions. The GitHub groups name where each tool belongs, but nothing enforces them yet: the server runs in the container, so a group level does not stop a call until the GitHub gate lands. `apps/dev/scripts/seed-github-tool-groups.ts` saves every GitHub group at Full for the pipeline agents that are on a Full GitHub grant, which is what they have today (dry run unless `--apply`).
- **Resend, Ubersuggest.** API-key services the agent also calls over plain HTTP.
- **The Maskin MCP.** Exempt by design.

Adding a provider to `GATEWAY_PROVIDERS` changes what a container receives (no token env var), so it is a deliberate edit, not a side effect.
