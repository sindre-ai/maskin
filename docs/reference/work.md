---
title: Work items
slug: work
description: The work item primitive: one durable record per agent start, what it holds, how it is written and closed, the shadow and enforce switch, and what is still to come.
last_updated: 2026-12-24
---

# Work items

A work item is the record of one attempt to do a piece of work: which object, which agent, why it started, what it waits for and how it ended. Before this, a start left only a session row, and a second start on the same work was dropped by a lock that kept no memory of it.

This page covers what is built so far: the record, the way it is written and closed, the workspace switch, the follow-up queue, the read calls and the shadow report with the enforce gate. The owner and loop checks are described in [Loops](loops.md).

## The switch

`workspaces.settings.work_items_mode` is one of:

- `off` (default, also when the key is absent): nothing is written. The start path is exactly as before.
- `shadow`: every start writes a record and links it to its session. Nothing is blocked. A start that the existing lock would drop, or that shares a claim with a live record, is written as a `coalesced` record and logged as `work.would_coalesce`.
- `enforce`: a repeat start is kept and runs once after the live run (see below). A start for a person is a blocked record with no session.

Only a human workspace admin or owner can change it, through `PATCH /api/workspaces/:id`. Switching to `shadow` or `enforce` gives every session that is already live one record (cause `backfill`), so its claim holds from the first minute. No history is backfilled.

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

## The follow-up queue (enforce)

When a start arrives for work that a live item already holds, nothing runs beside it and nothing is thrown away.

1. The start is kept on the live item: one entry is appended to `pending_causes` (cause, prompt up to 8000 characters, trigger, comment event, who asked, the objects it covers). One item keeps at most 20 starts. The start also gets a `coalesced` record of its own, keyed by its dedup key, so the same event delivered twice keeps nothing twice and writes one record.
2. A start that is a replay of a delivery already recorded (same dedup key) runs nothing, whether the first one is live or finished. A retry (`retryOf`) always gets a fresh key.
3. When the live item closes (`settleSession`, same transaction), the close reads the kept starts in the same statement that ends the item. If there are any it creates exactly one follow-up item: state `queued`, `parent_work_item_id` set, the claims moved over, the kept starts carried in its own `pending_causes`. The dedup key `followup:<parent id>` makes a second close a no-op.
4. After the commit the follow-up starts one session (`dispatchWorkFollowUp`) with one prompt that lists every kept start in order, as the same agent on the same object, with the same caller kind. The session links to the follow-up item. A start kept on the follow-up while it waits rides in the same run.
5. A start and a close take turns on the row lock of the live item: a start that lands first is in the follow-up, a start that lands second finds the item closed and runs as a normal start. Both cases are covered by a real-database test.

A follow-up that cannot start (the start was refused, or threw) goes to `deferred` for 2 minutes and tries again. Each try counts an attempt. A follow-up whose parent already used `max_attempts` (3) is written as `failed` with reason `max_attempts`, keeps its starts on the record and holds no claim, so a chain of follow-ups cannot loop.

`reconcileWorkItems()` (self-heal, every minute) closes an item with no live session after 5 minutes and hands its kept starts to a follow-up. It leaves a blocked item (a person holds it) and a follow-up that is waiting to start alone. The same pass starts follow-ups that are still waiting (`dispatchWaitingWorkFollowUps`), which is the backstop for a settle that could not start one. This is required: a hard-deleted session row skips `settleSession`.

A start for an assignee who is a person becomes a record in state `blocked` (`blocked_on_actor_id`, reason `human_assignee`) with no session and no claim. The call fails with 409.

If a kept start has no session to report (a follow-up waiting with no earlier session), the start runs instead. A gate that cannot hold must not stop work.

The lock in `createSession` that drops a second live start stays in place under all three modes. It is removed in a later change, once enforce is on for every workspace.

## Tables and columns

- `work_items`: the record. Row level security on.
- `work_item_claims`: `work_item_id`, `workspace_id`, `claim_key`, unique on `(workspace_id, claim_key)`.
- `sessions.work_item_id`, `sessions.attempt`: nullable. The index on `sessions.work_item_id` is its own concurrent migration.
- `notifications.work_item_id`: nullable column, index in its own concurrent migration. Nothing writes it yet.

Migrations 0207 to 0210 (work items), down files under `drizzle/down/`. 0210 is the partial index on `work_items.blocked_on_object_id`, so deleting an object does not scan the table. 0211 holds the trigger settings.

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

## Shadow report and the enforce gate

After the shadow week, `scripts/work-shadow-report.ts --workspace=<id> [--days=7] [--json]` prints what switching on would have stopped. It is read only. It reads the `coalesced` items written in shadow mode and groups them:

- per **cron** (cause `trigger_cron`, grouped by trigger): would-coalesce count **N** and follow-up count **M**.
- per **trigger pair** (the starting trigger and the trigger of the live item it merged into): N, M and would-drop.
- **other** starts with no trigger (mentions, comments), by cause. Shown, never blocking.

N is the coalesced items. M is the follow-ups that would run: one per live item that absorbed starts, so M is the number of distinct items the group merged into. A start whose live item is unknown counts as its own follow-up and is shown as unlinked. A **would-drop** row is a start of one trigger merged into the run of a different trigger, where the starting trigger is not on `dedup_scope = 'trigger'`: two different jobs for one agent would have become one run.

**Enforce is refused** (PATCH of `work_items_mode` to `enforce` answers 409 and names the reason, the script exits with code 2) while any cron shows M below N, any would-drop row exists, or the report hit its row cap. The report window is the last 7 days.

### Trigger settings

`dedup_scope`, `stale_after_ms`, `wait_for_blockers`, `backfill_policy` and `concurrency` are real columns on `triggers` (migration 0211), because a template push replaces `triggers.metadata` as a whole. A template push no longer forces triggers on or resets these. `scripts/set-trigger-dedup-scope.ts [--workspace=<id>] [--dry-run]` sets `dedup_scope = 'trigger'` on every enabled event trigger that shares an agent with a sibling on the same transition; run it with `--dry-run` first and read the list. Only `dedup_scope` is read so far, by the start path (see below). The other four columns are stored and nothing reads them yet.

### What `dedup_scope` changes

- **Claim key.** A start from a trigger on `dedup_scope = 'trigger'` that has an object claims `<agent>:<object>:<trigger>` (one per covered object) instead of `<agent>:<object>`. Two different jobs for one agent on one object hold two claims, so neither is kept behind the other. This applies in shadow and in enforce, so the shadow report predicts enforce. A start with no object, or with no trigger (a mention, a manual run), keeps its old key. The default scope (empty or `assignee`) is unchanged.
- **The lock in `createSession`.** It stays under all three modes. In `enforce` only, a start from a trigger on scope `trigger` does not count a live session that another trigger on scope `trigger` started on the same object, so the second job is not dropped or kept behind the first. A live session of the same trigger, a mention, a manual run, or a trigger on the default scope still blocks it, and a start from a trigger on the default scope still sees every live session. In `shadow` the lock is exactly as before, so it still drops the second job there; the report counts that as safe when the starting trigger is on scope `trigger`.
- **Repeats.** Two starts from the same trigger on scope `trigger` still coalesce: one run, the repeat kept and run once after.

## Not built yet

`objects.status_changed_at` (it does not exist yet; nothing built so far needs it).

## Owner and loop checks

Built, and documented in [Loops](loops.md): an object keeps its owner (`driver`) until it is finished, guarded by `driver-writers.test.ts`, and `pnpm loops:lint` checks each loop's close statuses and the skills a template names.
