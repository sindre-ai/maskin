---
title: Work items
slug: work
description: The work item primitive: one durable record per agent start, what it holds, how it is written and closed, the shadow and enforce switch, and what is still to come.
last_updated: 2026-12-23
---

# Work items

A work item is the record of one attempt to do a piece of work: which object, which agent, why it started, what it waits for and how it ended. Before this, a start left only a session row, and a second start on the same work was dropped by a lock that kept no memory of it.

This page covers what is built so far: the record, the way it is written and closed, the workspace switch and the read calls. The follow-up queue, the shadow report and the owner and loop checks are separate tasks of the same bet and are marked **not built yet** below.

## The switch

`workspaces.settings.work_items_mode` is one of:

- `off` (default, also when the key is absent): nothing is written. The start path is exactly as before.
- `shadow`: every start writes a record and links it to its session. Nothing is blocked. A start that the existing lock would drop, or that shares a claim with a live record, is written as a `coalesced` record and logged as `work.would_coalesce`.
- `enforce`: accepted and stored, behaves like `shadow` until the queue task lands. **Not built yet**: coalescing a repeat start into a follow-up.

Only a human workspace admin or owner can change it, through `PATCH /api/workspaces/:id`.

## What is written, and when

`startSession()` is the one start function. It passes the cause and a dedup key to `SessionManager.createSession()`. Inside the transaction that inserts the session row, and after the admission check has passed:

1. The work item is inserted (`running`, or `deferred` when admission parked the start at the daily budget).
2. One claim row per covered object is inserted into `work_item_claims`.
3. The session row is inserted with `work_item_id` and `attempt` set.

A refused start throws before this, so it leaves no record. Writing the record runs in a savepoint that never throws: if it fails, the session still starts without a record and the failure is logged as `work.enqueue_failed`.

Chat sessions (anything with a conversation) and voice are exempt on purpose. They carry no work item.

## Cause and keys

`cause` is why the start happened: `trigger_event`, `trigger_cron`, `trigger_reminder`, `mention`, `human_comment`, `handoff`, `manual`, `sla_stale`, `backfill` (the remaining values in the table check are reserved for later tasks).

`dedup_key` is unique per workspace:

- a comment start: `comment:<comment event id>:<agent>`
- an event trigger start: `trigger:<trigger id>:event:<event id>`
- a cron start: `cron:<trigger id>:<minute>`
- everything else: `start:<random id>`, which never matches another start

A start whose dedup key already exists is a replay. The existing item is reused, its `attempt_count` goes up and the new session links to it.

`claim_key` is `<agent>:<object>`, which is exactly the key of the lock in `createSession`. A start with no object claims `<agent>:trigger:<trigger id>`, and one with neither claims `<agent>:<dedup key>`, so it never coalesces. An item holds one claim row per object it covers (`config.covers_object_ids`). A claim row exists only while the item is live: it is deleted when the item closes, so a plain unique index is the whole rule. Live means `queued`, `running`, `deferred` or `blocked`.

## Closing

`settleSession()` is the only writer of a terminal session status. When its compare-and-set on the status wins and the outcome is not a pause, it calls `closeWorkItemForSession()` inside the same transaction, in a savepoint that never throws. That sets the item to `done` or `failed`, writes `last_outcome` (`status`, `reason_code`, `human_message`, `summary`, `reported_by`), deletes the claim rows and stamps `closed_at`. An item with another live session linked to it stays open.

`reconcileWorkItems()` is the backstop: it closes running items whose session is terminal or gone (a hard-deleted session row skips `settleSession`).

## Tables and columns

- `work_items`: the record. Row level security on.
- `work_item_claims`: `work_item_id`, `workspace_id`, `claim_key`, unique on `(workspace_id, claim_key)`.
- `sessions.work_item_id`, `sessions.attempt`: nullable. The index on `sessions.work_item_id` is its own concurrent migration.
- `notifications.work_item_id`: nullable column, index in its own concurrent migration. Nothing writes it yet.

Migrations 0202 to 0205, down files under `drizzle/down/`. 0205 is the partial index on `work_items.blocked_on_object_id`, so deleting an object does not scan the table.

## Starts that bypass the lifecycle

The onboarding kickoff (`routes/workspaces.ts`) and the desktop teach session (`routes/desktop-teach.ts`) used to call `createSession` on the session manager directly. They now go through `startSession()` with caller kind `internal` and `start_reason` `internal`, which the admission gate cannot hold or refuse, so onboarding never waits on a daily budget. The guard test (`no-session-start-outside-lifecycle.guard.test.ts`) now matches the banned methods on any receiver, except inside the files that define them.

## Reading it

One call answers four questions about a piece of work: is it done, who has it, what is it waiting for, what did the last run do.

- `GET /api/work` (MCP `list_work`): attempts, newest first, as short rows. Filters: `object_id`, `assignee_id`, `state` (a state, or `live` for queued, running, deferred and blocked), `limit` (default 25, at most 100) and `cursor` (the `next_cursor` of the page before). A row holds the id, object, assignee, cause, state, attempt number, the newest session, what it was queued behind, how the last run ended and two times. Empty fields are left out and there is no prompt text, so a row is about 300 to 400 bytes.
- `GET /api/work/:id` (MCP `get_work`): `:id` is an object id or an attempt id. It returns:
  - `done`: the object's status against its flow close list (`closed_statuses` of the flows it sits in, else the built-in list for its type), and the state of the attempt.
  - `who_has_it`: the attempt's assignee, the object's owner (its driver, which attempts never change) and the running session.
  - `waiting_for`: the attempt's waits (deferred until, blocked on an actor, object or attempt, the reason and question, how many starts are kept to run after it) and the object's live next step. The next step is the wait or the plan, so both are read.
  - `last_run`: the newest attempt that ended, with its state, cause, session and `last_outcome`.
  - `current`, `last` and `history_count`: the live attempt, the newest that ended, and how many other attempts were recorded (starts queued behind another count too).
- `GET /api/objects/:id` carries the same `work` summary (`current`, `last`, `history_count`). A failed read there leaves `work` out and never fails the object.

An attempt in state `coalesced` is never `current` or `last`: in shadow mode it ran in its own session, but it was written as queued behind another attempt, and only the live holder is the object's current attempt.

## What a start call returns

`POST /api/sessions` (MCP `create_sub_chat`) and `POST /api/actors/:id/run` return a `work` object: `work_item_id`, `status`, `session_id` and `coalesced_into`.

- A normal start: the new attempt's id and state, and the session it runs in.
- A start the lock dropped because the agent already has a live session on the object: the dropped start's own record, `status` `coalesced`, `session_id` null and `coalesced_into` the live attempt. Nothing new ran. (The session fields of the response still describe the live session, as before.)
- Running an agent that is already running: no new attempt, `session_id` the live session and `coalesced_into` its attempt.
- Work items off, or a chat: `work_item_id` and `status` are null.

The session's attempt id is also in its container environment as `WORK_ITEM_ID` (left out when the session has none), so an agent can call `get_work` on its own attempt.

## Not built yet

The follow-up queue, the shadow report, the owner and loop checks, and `objects.status_changed_at` (it does not exist yet; nothing built so far needs it).
