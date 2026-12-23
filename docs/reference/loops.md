---
title: Loops
slug: loops
description: The loop primitive — iterative multi-agent processes with triggers as steps, objects flowing through in_loop edges, and a feedback step that closes the loop.
last_updated: 2026-08-18
---

# Loops

A **loop** is an iterative multi-agent process: a goal wrapped around triggers, agents, and
objects changing state. Almost everything can be modeled as a loop — when an object reaches its
end state, the learning should feed back into improving the loop or seed the next object through
the same loop.

## Data model

A loop is not a separate table. It is composed from existing primitives:

| Piece | Where it lives |
|-------|----------------|
| The loop itself | `objects` row with `type = 'loop'` (statuses: `draft`, `pilot`, `supervised`, `live`, `paused`, `archived` — see [Status](#status-a-graduated-trust-ladder)) |
| Steps | Ordinary `triggers` rows, referenced by the loop's `metadata.trigger_ids` — a step and a trigger are the same thing |
| Agents | The `target_actor_id` of each step trigger (must be an agent actor) |
| Member objects | `in_loop` relationship edges — source = loop, target = member object (any type) |
| Entry / close conditions | `metadata.entry_condition`, `metadata.close_condition` (plain language) |
| Per-loop terminal statuses | `metadata.closed_statuses` — `{ "<type>": ["status", ...] }` |
| Per-loop metadata close rules | `metadata.closed_when` — `{ "<type>": ["field=value", ...] }` |

Member objects can be **any workspace-defined type**, including custom types added via
extensions. Loop membership is the edge, never a back-reference on the member.

## Status: a graduated trust ladder

`status` tracks how much autonomy a loop has earned in this workspace, and it decides whether the
loop runs at all. One ladder of names is used everywhere: the API, the MCP tools, the web and iPhone
screens, chat routing and next steps.

| Status | What it does |
|--------|--------------|
| `draft` | Set up, not running: every trigger the loop references is off. The default for a new loop. |
| `pilot` | Running, first rung: triggers are on. Marketplace installs and flows drafted from a sentence start here. |
| `supervised` | Running, second rung: triggers on, for a flow that has earned some trust. |
| `live` | Running, top rung: triggers on, fully trusted. |
| `paused` | Stopped on purpose from any rung: every trigger is off until the loop moves to another status. |
| `archived` | Retired. Terminal: every trigger the loop references is off, and it drops out of the running views. |

`draft`, `paused` and `archived` turn every trigger in the loop's `metadata.trigger_ids` off, and
moving to a running status (`pilot`, `supervised`, `live`) turns them back on. Moving between two off
statuses, or between the running rungs, changes nothing. That behavior lives in `PATCH /api/objects/:id` (`apps/dev/src/lib/object-update.ts`),
so it applies uniformly whether the status change comes from the web UI, the iPhone app or the MCP
`update_loop` tool. Whether `pilot` also holds back steps that leave the company is not decided yet.

## Open vs closed loops

Open vs closed is **structural**, not a stored flag:

- **Open loop** — no feedback mechanism yet. Still a loop; steps fire, objects flow.
- **Closed loop** — one of its steps is a **feedback step**: an event trigger that fires when a
  member object reaches its end state (the close condition), whose agent captures learnings
  (e.g. creates an insight/knowledge object linked with `informs`), improves the loop, and/or
  seeds the next object into it.

Prefer closing every loop.

## Humans (and agents) on the loop

"Human on the loop" is not a special field — it is a step like any other: a trigger whose agent
notifies or @mentions the human at decision points (`create_comment` with `mentions`, or
`create_notification`). Another agent can be on the loop the same way. Triggers must target
agent actors, so human participation always flows through an agent step.

## Derived read API

`GET /api/loops` (`apps/dev/src/routes/loops.ts`) returns every loop in the workspace with
derived stats: a composite `pill` (`draft` / `pilot` / `supervised` / `live` /
`paused` / `archived` / `waiting_on_you`), in-progress and closed member counts, median time-to-close, the
step trigger ids, and the distinct agent ids those triggers fire. `waiting_on_you` only overrides
the three running statuses (`pilot` / `supervised` / `live`) when a member object
has unread activity — `draft`, `paused` and `archived` always render as themselves.

Whether a member counts as **closed** is resolved per loop: the loop's own
`metadata.closed_statuses` entry for the member's type wins; otherwise the built-in fallback
table in `loops.ts` applies (bet/task/insight). Custom object types have no fallback —
a loop flowing custom types **must** set `closed_statuses` or its closed counts stay at zero.

`create_loop` and `update_loop` fill in `closed_statuses` for a step type that has no built-in list and no
entry yet (the default for a type is the workspace's own statuses named done, completed, resolved, closed,
cancelled, discarded, rejected, won, lost, deprecated or archived). What a caller sends is never
overwritten. A marketplace template ships its own list for types it brings, in `closedStatuses` of its
settings. `pnpm loops:lint` fails when a template's event triggers or extensions use a type with no
close statuses, or when a prompt tells an agent to load a skill the bundle does not ship; the same check
runs as a unit test.

An object keeps its owner (`driver`) until it is finished. No trigger, cascade or sweep rewrites it. The
only writers are a person or agent setting it on purpose (update, bulk update, import, the Slack assign
button) and the clear that runs when the owning agent is removed, which writes a `driver_cleared` event
with who and why. The guard test `driver-writers.test.ts` lists every writer.

A loop can also close members by a metadata value, without a status change, with
`metadata.closed_when` (for example `{ "insight": ["loop_stage=live"] }`): a member is closed when
its status is closed **or** any rule for its type matches. Rules are `field=value` strings (the same
string-array map shape as `closed_statuses`), and a malformed rule is dropped. For a member closed
only by a rule, time to close runs to the last update event that moved the metadata into a matching
state (the event stores the old and new metadata), falling back to `updated_at` when there is none.

## MCP tools

The MCP server exposes loops as first-class tools (`packages/mcp`):

- **`create_loop`** — one call creates the whole loop: the loop object, its required `driver_id`
  (the agent accountable for the loop, stored as the loop object's `driver`), inline `steps` (each
  becomes a trigger — `when: { cron }` or `when: { object_type, action, filter? }`), attached
  pre-existing `trigger_ids`, `in_loop` edges for `object_ids`, `closed_statuses`, `closed_when` and `targets`. A step and
  a trigger are the same thing; `steps` authors new ones inline, `trigger_ids` attaches existing
  ones. All ids, types, and statuses are validated against the workspace before anything is
  created; if the loop insert fails, just-created step triggers are rolled back. The response
  returns `steps` — each trigger with its resolved agent nested directly under it — rather than a
  flat trigger-id list plus a separate agent-id list. Creating (or updating) a loop with an
  effective status of `draft`, `paused` or `archived` starts its triggers disabled.
  The call fails, before anything is created, when `driver_id` is missing or is not an
  unpaused agent in the workspace (a human or unknown actor is refused). Pick an agent whose job
  covers the outcome, preferably the owner of the main target; the first target's `ownerActorId`
  stays independent of the driver.
- **`update_loop`** — rename/status/conditions, `driver_id` (change the driver, same checks; it
  cannot be cleared, and loops that already have no driver are left alone), `add_steps`, `add_trigger_ids` /
  `remove_trigger_ids` (safe read-modify-write of `metadata.trigger_ids`), `add_object_ids` /
  `remove_object_ids` (membership edges), `closed_statuses`, `closed_when`, `targets` (a list of `{ label, source, actual, target }` rows; replaces the current list).
- **`list_loops`** — wraps `GET /api/loops` with deep links to `/{workspace}/loops/{id}`.

Do not author loops through raw `create_objects` — the tools above wire the metadata and edges
correctly. Marketplace loop *templates* are installed via `install_loop` (see
`apps/dev/src/routes/installed-loops.ts`); installing one provisions its items and creates the
`type = 'loop'` object automatically. A locked install follows the catalog: the hourly version
pusher brings it to the newest version, and `POST /api/installed-loops/{id}/update` ("update
now") runs that same push for one install right away. Forked installs belong to the workspace and
are refused (409). An update keeps the workspace's own `llm_config` keys, such as its `apiKey`;
only `provider` and `model` come from the catalog snapshot.

A template can also carry custom views (the extra tabs on the loop page) as `view` items. Install
writes each one as a new HTML file in the installer's workspace and pins it on the loop object in
the template's tab order; a push rewrites a page whose published copy changed (unless the
workspace has edited it since) and drops the files of views the template no longer publishes;
uninstall deletes the files the install created. A page may hold `__MASKIN_LOOP_ID__`, which
install replaces with the new loop object's id. Which files an install created is kept on the
loop object as `metadata.installed_views`. Code: `apps/dev/src/services/loop-views-provisioning.ts`.

## Event steps and dynamic types

Loop steps are event triggers matched by `apps/dev/src/services/trigger-runner.ts`. The runner
hydrates the current object row from the `objects` table for `updated` / `status_changed`
events **regardless of the object's type** (it probes by entity id — any UUID — and treats a
missing row as "not an object"), so filters like `{ "status": "qualified" }` work for custom
workspace-defined types exactly like built-ins. Do not reintroduce entity-type allow-lists
there.
