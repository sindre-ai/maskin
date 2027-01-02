---
title: Drafts and previews
slug: drafts
description: How an agent drafts an email, a LinkedIn message or post, or a Slack message as an ordinary object when it is on Draft access, how a person previews, edits and approves it in chat, For You and Claude, how files (HTML, markdown, images) preview, and how it is sent.
last_updated: 2026-12-02
---

# Drafts and previews

**Who has to ask.** The agent's level for the send tool decides, and nothing else: the level of the tool's action group if a person set one, else its level on the integration (`decideSend` in `apps/dev/src/lib/send-gate.ts`, read on every call). An agent on **Full** sends directly: it calls the send tool with the text and the recipient and it goes out, with no draft, card or wait. An agent on **Draft** needs a draft a person approved (this page). **Read**, or no access, cannot send at all. A flow in pilot caps Full at Draft for sends, and an Allow for one chat lifts to Draft, never to Full. The send settings (`send_permissions`, always allow, ask first, deny) were folded into the level and its action groups by migration 0183. A draft passed as `object_id` by an agent on Full is sent without an approval and recorded on the draft like any other send. The release writes one `auto_sent` event on the draft (`recordAutoSent` in `apps/dev/src/lib/send-gate.ts`): the kind, the content hash and the level that allowed it (`data.level`, always `full`), once per draft text and agent, so a retry after an unclear failure writes no second one. Once the send is recorded as `delivered`, the preview carries a detail line, "Sent: By the agent, no approval needed, 18 Nov 2026", which the cards in chat and For You and the object page draw. A release that then fails shows no line, and a send a person approved never has one.

Anything an agent on Draft wants a person to review before it goes out (an email, a LinkedIn message, a Slack post) is an ordinary [object](./objects.md). There is no draft type and no draft tool. An object becomes a draft by carrying `metadata.kind`, and the integration that delivers that kind declares what it needs.

## Make a draft

```
create_objects({
  nodes: [{
    type: "task",
    title: "Email to Mette",
    content: "Hi Mette,\n\nThursday works.",          // the exact text that goes out
    metadata: { kind: "email", to: "Mette Holm <mette@northwind.dk>", cc: "dan@northwind.dk", subject: "Thursday" },
  }],
  // relate it to the contact or bet it concerns
})
```

Then mention the person with `create_comment`. No `decision` is needed; the object shows its own preview. `get_workspace_schema` does not list kinds yet; this table is the list, and the send tool's description names the shape.

Agents learn this from the `draft-approval-tasks` skill, which every default agent carries (`DRAFT_APPROVAL_TASKS_SKILL` in `packages/shared/src/templates/default-workspace-agents.ts`; new workspaces get it when they are created). The `decision` field of `create_comment` repeats the one-line rule for agents without it.

## Kinds

| `metadata.kind` | Provider | Fields in `metadata` | Text limit | Send tool |
|---|---|---|---|---|
| `email` | Gmail | `to` (required), `cc`, `subject` (required), `attachment_file_ids` (workspace file ids, a list or comma separated, up to 5 files and 20 MB in total) | 100,000 | `gmail_send_email({ object_id })`, or `resend_send_email({ object_id })` from the agent's own mailbox (see agent-access) |
| `linkedin_message` | LinkedIn | `to` (recommended): a name or a profile link; `thread_id`, `reply_to` (file `thread_id`, the LinkedIn conversation ID read from the thread in this session, on every reply: a reply with `reply_to` and neither `thread_id` nor `recipient_provider_id` is incomplete and cannot be approved); `recipient_provider_id` (LinkedIn id, for a first message with no `thread_id`); `attachment_file_id` (one workspace PDF, PNG or JPEG up to 10 MB) | 8,000 | `reply({ object_id })` with a `thread_id`, `send_message({ object_id })` for a first message |
| `linkedin_connection_request` | LinkedIn | `to` (required), `recipient_provider_id` (required, the LinkedIn id the invitation goes to) | 300 | `send_connection_request({ object_id })` |
| `linkedin_inmail` | LinkedIn | `to` (required), `recipient_provider_id` (required, shown as "LinkedIn id"), `attachment_file_id`; no subject | 1,900 | `send_inmail` |
| `linkedin_post` | LinkedIn | `account` ("Posting as"), `scheduled_date`, `attachment_file_ids` (workspace file ids, comma separated: up to 9 PNG or JPEG images of 10 MB each, or one MP4 or MOV video of up to 64 MB, never both) | 3,000 | `publish_post({ object_id })` |
| `linkedin_comment` | LinkedIn | `post_id` (required, the post commented on), `to` (recommended): whose post it is | 3,000 | `comment_on_post({ object_id })` |
| `linkedin_comment_reply` | LinkedIn | `post_id` (required), `comment_id` (required, the comment answered), `reply_to` (the comment text, shown above the draft), `to` (recommended) | 3,000 | `reply_to_comment({ object_id })` |
| `linkedin_post_edit` | LinkedIn | `post_id` (required, a post this identity already published); the content is the new post text | 3,000 | `edit_post({ object_id })` |
| `slack_message` | Slack | `channel` (required): the name, `#coach-maskin`, never the id | 40,000 | `slack_send_message({ object_id })` |
| `manual_message` | none (declared on the always-present custom tool server) | `to` (required): a name or a profile link; `channel` (required): where it is typed, such as `Facebook` | 100,000 | none: an agent types it through the computer, or a person sends it |
| `instagram_post` | none (declared on the always-present custom tool server) | `account` ("Posting as"), `scheduled_date`, `attachment_file_ids` (hidden, workspace file ids: the pictures or video), `author`, `headline` (the author line of the preview, not approved) | 2,200 | none: a person posts it in Instagram |
| `facebook_post` | none (declared on the always-present custom tool server) | the same fields as `instagram_post` | 63,206 | none: a person posts it in Facebook |

LinkedIn tools are served per identity, so each is prefixed `linkedin-{account}-{identity}__`.

`send_message` and `reply` send through one path when given an `object_id`: the text, the recipient and the file are read from the object, never from the call, and for an agent on Draft the send is refused until a person has approved exactly this content (and refused again once it has gone). Without an `object_id`, an agent on Full passes `recipient_urn`, `body` and `idempotency_key` (or, for `reply`, `thread_id`, `body` and `in_reply_to_message_id`) and it sends. `recipient_provider_id` and `attachment_file_id` are detail lines, so changing either withdraws the approval. `send_message` takes no `attachments`: a call that passes them gets `INVALID_INPUT`. A file is checked at send time: it must be in the caller's workspace, typed by its bytes (not its name), at most 10 MB, and not changed after the approval.

An **email with files** (a receipt to forward to an accountant) names workspace files in `attachment_file_ids`: save each with `create_file`, then `metadata: { kind: "email", to, subject, attachment_file_ids: ["<file id>", ...] }`. The ids are a detail line of the preview ("Attachments", shown as file names), so adding, removing or swapping a file changes the content hash and withdraws the approval. Both `gmail_send_email` (a multipart message) and `resend_send_email` (the Resend `attachments` field) read the files from the approved object at send time, never from the call. A send is refused, and nothing goes out or is used up, when the list is over 5 files or 20 MB, an id is not a file of this workspace, or a file was changed after the approval (an approval covers the ids and not what a file holds, so an overwritten file needs a new approval). Only the object route carries files: an approval card (`approval_comment_id`) cannot.

A LinkedIn reply is a task filed with `channel: "linkedin_dm"` (that matches the kind, so `kind` is not needed) and `to` (who it goes to; without it the card warns "To is not filed"), `thread_id` (the conversation) and `reply_to` (the message being answered, shown above the draft):

```
create_objects({ nodes: [{
  type: "task", title: "Reply to Liz Benison",
  content: "Thanks Liz, ...",
  metadata: { channel: "linkedin_dm", to: "Liz Benison", thread_id: "<conversation id>", reply_to: "<her message>" },
}] })
```

A **LinkedIn post** also previews without any `kind` when the object has `metadata.content_type = "linkedin_post"`, which is how the Copywriter files them. The content may carry a header (account, voice, angle) above the copy; the preview shows only what lies between the `--- POST ---` and `--- MEDIA ---` lines, and nothing else is treated as the post. An explicit `kind` always wins over this match.

`slack_send_message` follows the level: an agent on Full passes `channel` and `text` and it posts (to any channel the bot is in, or a DM). An agent on Draft is refused with instructions to draft and ask, and posts only a `slack_message` draft passed as `object_id` (the channel and text are read from the object, an edit withdraws the approval, and a posted draft is refused). `slack_update_message` follows the same rule: `channel`, `ts` and `text` for an agent that sends directly, or an approved `slack_message` draft passed as `object_id` together with the `ts` of the message to edit. There is no channel allowlist any more.

A **`manual_message`** is text that goes out by hand, with no integration to send it (a Facebook message an agent types through the computer, a portal form, a text). It previews like the others: recipient, channel, text and state. A person's approval is bound to the content hash, so editing the text, the recipient or the channel withdraws it. Nothing sends it from the object: the agent that types it reads the approved text and sends exactly that.

A **post** (`linkedin_post`, `instagram_post`, `facebook_post`) previews as the post the network will show: author line, the text with the network's own fold, the pictures or video, and the reaction bar. The `preview.media` list (`file_id`, `name`, `mime_type`) is read from the graph, not from the text: first the ids in `metadata.attachment_file_ids`, then the files with an `attached` relationship from the object (oldest first). Only PNG, JPEG, WebP and GIF images and video count, files of another workspace are left out, repeats are dropped and the list stops at 20. A carousel PDF is left out on purpose, because its slides are already attached as images. The ids of the pictures, in the order shown, are bound into `content_hash` (a post with no pictures hashes as its text alone), so adding, removing, swapping or reordering a picture withdraws the approval. Code that records, checks or releases an approval reads the preview through `buildApprovalPreview` so every place agrees on one hash. A picture overwritten under the same file id is not seen, like an email attachment. An `instagram_post` with no picture lists `Picture` in `missing` and cannot be approved, because Instagram cannot publish text only; LinkedIn and Facebook posts do not need one. `preview.author` (`name`, `headline`) comes from `metadata.author` and `metadata.headline`; without them the card shows the person looking at it. Both are display only. `instagram_post` and `facebook_post` also match through `metadata.content_type`, so a post filed with `content_type: instagram_post` previews with no `kind`. Nothing sends them: a person posts them in the network's own app.

A kind is declared by its provider in `deliverables` (`DeliverableKind` in `apps/dev/src/lib/integrations/types.ts`). A text field with no `slot` shows as a labelled line in the preview (`details`); `slot: "hidden"` keeps one the send tool needs (a conversation id) off the card, and `slot: "context"` fills the text shown above the draft; those lines, like the recipients, subject and text, are part of what an approval is bound to, so changing the account a post is published as withdraws the approval. Approval is recorded for every kind. Only `email` and `linkedin_message` read their text from the object when sent by object id; for the others the agent is woken by the approval and sends with its own tool. A field may also be `recommended` (a warning when empty, not a block), and a kind matches through `alsoMatches` when `metadata.kind` is absent (an explicit `kind` wins).

A new provider gets previews everywhere by adding a `deliverables` block to its `config.ts` (kind name, metadata fields, body limit, send tool), with no UI change.

## The preview

`GET /api/objects/:id`, `GET /api/objects/:id/graph`, `get_objects` and the For You feed return a `preview` for a draft, computed on read, never stored:

| Field | Meaning |
|---|---|
| `kind`, `label`, `provider` | What it is and who delivers it |
| `recipients` | `to` and `cc`, name and address |
| `subject`, `body` | Exactly what would go out. An older "Subject: ..." first line in the text is read as the subject |
| `details` | Other facts about where it goes: `[{ label, value }]`, for example the account a post is published as, or a Slack channel |
| `context` | What the draft answers (a LinkedIn reply's `reply_to`). Shown above the text; not sent, so not in `content_hash` |
| `missing` | Required fields that are empty. A draft with any cannot be approved |
| `warnings` | Things to check: an address that is not one, text over the limit |
| `content_hash` | Fingerprint of recipients, subject, detail lines and text. An approval is bound to it |
| `delivery` | `draft`, `approved` or `sent`, read from the object's `events` |

The same `ObjectPreviewMeta` block renders it in chat, For You and the Claude card.

## The card on For You

The For You list is the Chief of Staff's. An agent that needs a person to decide posts a `create_comment` on the draft's task, @mentioning the Chief of Staff, with a `decision` (see `for-you-format`). For a message to be sent, the decision carries:

- `draft: { object_id, label, to }`. `object_id` is the draft object; the feed reads its current text and its preview live, so a later edit shows on the card. Never copy the text into `body`, the summary or the ask.
- `options` with **exactly one marked `destructive: true`**: the send option. A person choosing it is what approves the draft (see below). Several messages on one card use `drafts`, each with its own `id`.

A draft with no `kind` still shows its text. It just has no recipient lines and no approval.

The draft text on the web card is a box. The chat card uses the same box and the same step (`DraftTextEditor` and `approveDraftText` in `apps/web`). Nothing is saved while the person types: taking the sending option (or **Approve draft** in chat) saves the text to the draft object (`PATCH /api/objects/:id`), then approves the hash of the saved text, in one tap; on For You the reply follows. The object is read first, and if it no longer matches what the card showed (an agent edited it meanwhile) nothing is saved or sent and the card shows the new text. For a LinkedIn post with a header only the lines between the POST and MEDIA markers change. A draft whose message cannot be told from the rest of its text stays read only. If the server refuses the approval because the draft changed (409), the card shows the new text and sends nothing. Taking any other option (Hold, Skip) saves nothing.

A card can also be about a **file** instead of text: `draft: { file_id, label }`. The feed returns the file's name, type and size as `draft.file`, and the card draws the file itself, open, above the buttons (see Files). A `file_id` from another workspace, or a deleted file, shows nothing (the stored `body`, if any, is used instead).

A card disappears when its task reaches `done`, `archived`, `dismissed` or `discarded`, when the person replies, when the notification's `only_while_status` no longer holds, or when the decision's `expires_at` has passed.

`expires_at` is an optional ISO 8601 date-time on the `decision` block. Agents set it whenever an option or the ask names a date ("this week", "before Thursday"). It must be in the future when the comment is posted, or the API rejects the card, and no more than 14 days away (the lapse scans only look back 14 days). **A card an agent posts without it ends 48 hours after posting** (see "Every ask expires" below). After it passes the card is hidden from For You, the briefing and the lifecycle pushes. Cards posted before this rule have no date and are left alone.

**Default on silence.** One option can carry `default_on_silence: true`, and the card then needs `expires_at`. If the time passes and no person has replied to the card, the agent that posted it is woken once with "No answer, default is <label>" and carries that option out. Both cards (web and iOS) show the line "If nobody answers by <time>, the default is <label>." so a person who does nothing knows what happens. The API refuses a default on a card that has a `destructive` option, a `delete_agent` option or a draft (so it can never send, spend or delete on silence), on an option with `set_status`, with more than one default, or with no `expires_at`. The wake only happens for a card whose deadline passed within the last hour, so a server that was down does not act on a stale default, and it goes through the same cap, back-off and daily budget as other self-started runs.

**Every ask expires.** In every workspace, a decision card an agent posts with no `expires_at` gets one 48 hours after posting, and when the card has no destructive option, no `delete_agent` option, no draft, no done-when list and a recommended option without `set_status`, that recommended option becomes the default on silence (the card line shows it). A card that runs out with no default and no reply from any person is escalated once: a comment on the object, in the card's thread, mentions the Chief of Staff (or, when the Chief of Staff asked, the oldest person in the workspace who was not asked) and the object's driver when that is another agent, and the agent that asked is woken once through the same cap, back-off and daily budget as other self-started runs. The claim is the card's row in `for_you_withdrawals`, so it happens once. A card that only ran out within the last 7 days is escalated. The server emits `foryou_ask_escalated` (ids, a kind and a count only). `DriverWaker` does not wake for a card that ran out, so the writer is woken once. A card's end date is at most 14 days away: a later date is refused.

**No repost of a lapsed ask.** A new card by the same agent on the same object is refused when its title is at least 80 percent the same as a card of that agent that lapsed in the last 7 days (`titleSimilarity` in `packages/shared/src/schemas/comment-decision.ts`, the same content-word measure that compares a title with its summary; `apps/dev/src/lib/ask-repost.ts`). Lapsed means the end date passed with no comment by a person after it, and the card was not retired for another reason. The refusal names the lapsed card and its date and says to take a safe step or hand it to the Chief of Staff. The Chief of Staff is exempt, so an urgent ask can still go through it. Each refusal sends `ask_reposted` (workspace_id, agent_id, lapsed_card_id, days_since_lapse, similarity_percent; never text).

A decision card also drops once the object it sits on leaves the status it had when the card was posted: posting stamps that status (`status_stamp`), so an ask about work that has since moved on does not stay. Two ways to change that: `only_while_status` on the decision names the statuses the ask assumed (it replaces the stamp), and `keep_on_status_change: true` keeps the card up through a status change, for a card that must outlive the move (for example one about a task the agent moves on itself while the person still decides). A card posted before this behaviour has no stamp and stays until answered.

**The kept answer.** When a person replies under a decision card, the server adds `answer` to that reply (`data.answer`, shape in `packages/shared/src/schemas/card-answer.ts`): `card_event_id`, `via` (`tap` when the reply text is an option's label, `typed` otherwise), `option_label` and `option_position` (counting from 1, both null for a typed reply), `answered_at`, and `reason` once the person gives the one-tap reason for a Skip or Hold. Only the first reply from a person is the answer, an agent's reply never is, and a request body cannot set the field. A card that ends with no reply carries the record itself: `via: "default"` with the option when the default on silence was carried out, `via: "lapsed"` when a driver was woken for an unanswered card. The asking agent can report how it turned out with a follow-up comment in the card's thread whose `metadata` has `outcome` (`worked`, `did_not_work` or `unknown`) and optionally `outcome_note` (one line, 300 characters at most); the server copies it onto `answer.outcome`. Anything else in a follow-up's metadata is ignored, and so is an outcome from any agent other than the one that wrote the card. Read it with `get_comments` on the object, or across cards with `get_events` and `has_answer: true`. `apps/dev/scripts/backfill-card-answers.ts` gives old answers the record where the reply text proves the option (dry run unless `--apply`).

## In chat

A message that links an object (`/objects/<id>`) or a file (`/files/<id>`) shows a card for **things a person acts on or can change**: a draft with a preview, a previewable file, or any work object with text (a task, an event, a bet, an insight). A contact or a company stays an ordinary link in the text. An object that is not a draft has no Approve: its card folds to the title (a task starts open), opens to its text, which is edited in place and saved when you click away, and has a button to move it to the next status of its type. Both tell the agent behind the chat.

- **Where.** A link that stands alone as a paragraph or a list item (a short lead-in ending in ":" is fine) is replaced by its card in place, so the message reads once. A link inside a sentence stays a link, and its card is added under the message. For an object that is not a draft, only the first object linked in the message gets that card under it; the other links in sentences stay chips, so a message that mentions many objects does not grow many cards. A card is never drawn twice for one link.
- **A link never vanishes.** The original link stays while the object loads, if it fails, if the object is missing or in another workspace, or if it does not deserve a card. Only a resolved card replaces it. Links inside code are not links.
- **The card.** Contracted to its title, a click opens it. A draft names its kind ("Email", "LinkedIn post"), shows recipients and detail lines and the text, and ends in **Approve draft**. A draft of about 12 lines or fewer shows all its text and can be approved at once. A longer one shows its first 12 lines with **Show all**, and its button reads **Read full draft to approve**: the first tap opens the full text and sends nothing, then the button reads **Approve draft** and the next tap approves. If the draft changes afterwards, or the text is folded again, it is clamped again. So nobody approves text they did not see, and no part of the card scrolls on its own. Approving records the same `approved` event as answering a For You card, for exactly the text on screen, and tells the agent what was approved. Then it reads "Approved, waiting for send", and "Sent" after a send. A draft that carries a header (a LinkedIn post) shows only the text that goes out, and edits only that part.
- **The drawer.** The chat's Overview drawer (right rail on desktop, bottom sheet on small screens) has a **Linked** tab listing every object and file the conversation links, newest first, with who linked it and a jump to that message. Drafts and files are full cards there; every other object is the same reference card the transcript draws for a link on its own line. "Show in panel" on a card in the transcript opens the drawer on that item.
- **Native apps.** The iOS and iPad apps draw the same cards in chat (in place or under the message), approve from them, and have a Linked sheet from the chat toolbar. The For You card shows the preview's recipients, subject, detail lines, approval state and files. The For You card and the chat draft card let the person change the text (an email's subject too) before approving: Approve saves the edit, then approves the text as saved, in one tap. Both go through one save-then-approve path (`DraftSaveAndApprove` in `MaskinCore`): a draft that changed under the person is not saved over or approved, and a LinkedIn post with a header changes only the text between the markers.

## Files

A file (`create_file`) previews as a card wherever it is linked or attached, by its type:

| Type | Drawn as |
|---|---|
| `text/html` | The page, in a sandboxed frame (`sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"`, no same-origin access, no top navigation, the platform CSP). Scripts run; they cannot reach the app. A plain click on a `target="_blank"` link opens a new tab, and the opened page is not sandboxed |
| `text/markdown` | Formatted markdown |
| `image/png`, `jpeg`, `gif`, `webp` and other images the browser cannot execute | The picture, open without a click |
| `text/plain`, JSON, YAML, XML | Preformatted text |
| SVG, JavaScript | Text only, never rendered |
| anything else (PDF, video, archives) | A header with the name, size and a link to the viewer |

Three places draw them: a chat message that links `/files/<id>`, a file attached to a comment or message, and a For You card with `draft.file_id`. Past 1.5 MB (8 MB for a picture) the card says the file is too large and links to the viewer. A file that is missing, or in another workspace, shows nothing.

### A receipt in Gmail, sent on as a file

Google's hosted Gmail tools return no attachment bytes, so an attachment in a mail takes two steps before it can go out on an email draft:

1. **Save the attachment.** `gmail_save_attachment({ message_id, attachment_id, part_id })` reads that one attachment of the connected account (`POST /api/integrations/gmail/save-attachment`) and stores it as a workspace file. The name and type come from the message part, not from the call. It needs Read or Read & write access to Gmail, refuses an attachment over 20 MB, and returns `file_id`, `name`, `mime_type`, `size_bytes` and `url`. Attachment ids change on every read, so pass `part_id` (the `partId` the Gmail read tool lists next to the attachment): the attachment is matched by it first, then by attachment id, and a message with one attachment needs neither.
2. **List it on the draft.** Put the returned `file_id` in `attachment_file_ids` on the email object (see the table above), then get a person to approve it and send as usual.

The call uses the `gmail.readonly` and `gmail.modify` scopes, which are already in the connect scopes, so no install needs to reconnect.

## Approve, then send

1. A person approves in one of two ways, and both leave the same `approved` event:
   - **Answering the card.** Choosing the send option on a decision card (or "Send: ... (id)" on one message of a stack) approves the draft behind it. The server reads this from the reply itself (`POST /api/events` with `parent_event_id`), in the same transaction as the reply, so every client approves without a second call and the agent the reply wakes already finds the approval. The approval covers the text as it reads when the reply arrives. Replies from an agent, or sent through MCP (`X-Client-Source: mcp`, where a model holds the person's key), never approve.
   - **The Approve button** (`POST /api/objects/:id/approval`, used by the chat card, the Claude card, and by web before it replies on For You). Only a person can: an agent gets 403. The body may carry the `content_hash` the person saw; if the draft changed since, the answer is 409. This is the stricter path, because it is bound to the exact text shown.
   - **A person's yes in a chat** (any kind that has a send tool: email, the LinkedIn kinds, Slack messages; `POST /api/objects/:id/chat-approval`, the `approve_draft_from_chat` tool). An agent shows the draft by linking it in the chat, the person answers, and the agent passes the draft's `object_id` and the `message_id` of the answer. The server reads the message itself and records the approval only if a person with write access wrote it (never an agent), in a chat the agent is in, as their newest message there, after the draft's last edit, and after an earlier message in that chat linked the draft (also after the last edit). The approval is recorded under the person's actor with `via: "chat"`, `chat_message_id`, `conversation_id` and `requested_by_agent_id`. A showing message that was edited after the person's reply does not count. It proves who wrote the words and that they saw the current text, not that the words mean yes. Known limit: chat messages carry no marker for how they were posted, so a message sent through a person's own AI tool (where a model holds their key) looks the same as one they typed; the replies on a card do refuse that route. A kind with no send tool (`manual_message`) is refused.
   - **A person's no in a chat** (`POST /api/objects/:id/chat-rejection`, the `reject_draft_from_chat` tool). The same message checks as the yes, with the same ids. It records a `rejected` event on the draft under the person's actor (`via: "chat"`, `content_hash`, `kind`, `chat_message_id`, `conversation_id`, `requested_by_agent_id`, and the optional one-tap `reason`: `not_now`, `not_needed`, `wrong_ask` or `you_decide`). The same message again adds nothing. It is a record for the rejection history only: nothing reads it to decide a send, and an approval is withdrawn only by an edit, as before. The owner-of-the-account check is not applied, because a no cannot cause a send.
2. The approval is an `approved` event on the object carrying the hash. **Editing the recipients, subject or text changes the hash, which withdraws the approval.**
3. The agent sends. For an email: `gmail_send_email({ object_id })`. It needs Draft or Full access, and for an agent on Draft a current approval: nothing is sent without a person's yes. One approval sends once (the same claim a decision card uses, keyed on the approval event). A send records a `delivered` event on the object and, when the object is a task, moves it to `done`, so nothing still says "to do" for an email that went out.
   For LinkedIn it is `reply({ object_id })` on the identity's tools: the text sent is the text read from the object (a `body` is refused), it is refused until a person has approved that exact text (for an agent on Draft), refused once sent, and the conversation is the `thread_id` on the object or one the agent passes. An agent that asks first has no direct path: `reply`, `send_message`, `send_connection_request`, `send_inmail`, `publish_post`, `comment_on_post`, `reply_to_comment` and `edit_post` refuse a call without `object_id` (`INVALID_INPUT`, "waits for a person"), and nothing is sent.

In chat, the card for a linked draft ends in **Approve draft**: it approves the text as it reads in the card (an edit made there is what is approved), then tells the agent, naming the object id to send. The approval is not the send, so the card reads "Approved, waiting for send" until the send is recorded, and then "Sent".

In Claude, the Approve button calls `approve_object_draft`, an MCP tool with `visibility: ['app']`: hidden from the model, so a model cannot approve its own draft.

To have an agent send the moment a person approves (for example from the Claude card, where no reply comment wakes it), create an `event` [trigger](./notifications.md) on `entity_type` of the draft's type with `action: "approved"`.

## LinkedIn sends

The LinkedIn send tools (`send_message`, `reply`, `send_connection_request`, `publish_post`, `comment_on_post`, `reply_to_comment`, `edit_post`, `send_inmail`) take an optional `object_id`: the task or draft the send carries out. An agent on **Full** sends by passing the text and the recipient (`recipient_urn` and `body` for `send_message`; `text` for `publish_post`; `post_id` and `text` for `comment_on_post`; `comment_id` and `text` for `reply_to_comment`; `post_id` and `text` for `edit_post`; `user_id` and `message` for `send_connection_request`; `recipient_provider_id`, `body` and a required `idempotency_key` for `send_inmail`, which spends a credit). An agent on **Draft** must pass `object_id`: a call without it is refused with `INVALID_INPUT` ("waits for a person") and nothing goes out. With `object_id` the text, the person and any file or images are read from the object, never from the call; passing them next to `object_id` is refused. A setting of **deny** refuses every call. The server checks the object before sending and ends it after:

- The object must exist in the workspace, be a draft of the kind the tool sends (`linkedin_message` for `send_message` and `reply`, `linkedin_connection_request`, `linkedin_post`, `linkedin_comment`, `linkedin_comment_reply`, `linkedin_post_edit`, `linkedin_inmail`), be complete, and for an agent on Draft carry a person's approval of exactly its current content. An edit withdraws the approval.
- A draft that was already sent is refused with `INVALID_INPUT` and nothing goes out. Create a new task for a new message.
- Once LinkedIn accepts the send, a `delivered` event is written on the object and a task moves to `done` (a `status_changed` event records it). A task already `done`, `validated` or `discarded` is left alone, and other object types get the event only.
- The tool's result carries `object: { id, delivered, task_closed }`, so the agent can see what happened and does not update the task itself.
- A failure to write the record never turns into an error: the send is gone, so the tool still reports success with `delivered: false`, and the failure is logged.

`delete_post` and `react_to_post` stay direct by decision. `edit_post` changes the text only: who may comment on the post is not part of a held edit. The post, the comment and the comment answered are detail lines on the draft, so changing one withdraws the approval. There is no HTTP route that comments or replies to a comment either; those go out only through the MCP tools.

## Older paths

A `create_comment` `decision` with `draft` / `drafts` and `gmail_send_email({ approval_comment_id })` still work. A draft whose object carries `metadata.kind` gets the richer preview on its card either way.
