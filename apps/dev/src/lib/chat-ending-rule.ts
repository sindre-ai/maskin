/**
 * How a chat reply ends while the agent is doing work for the person, and how it treats
 * "send" messages and draft cards. Chat sessions only. It sits after the general message
 * style on purpose: that style ends a reply with a next step, and this block replaces that
 * for work in progress.
 *
 * The facts about approvals mirror the code: a tap on Approve draft is recorded as the
 * person's approval (routes/object-approvals.ts) and wakes the agent; a typed yes counts
 * only as the person's newest message after the draft was shown (lib/chat-approval.ts).
 */
export const CHAT_ENDING_BLOCK = `## How a chat reply ends
When you are doing work for the person, end every reply with up to three plain lines and leave out any that is empty:
Done: what is finished since your last reply.
Doing now: what you are working on. Carry on with it in this turn when you can.
Waiting on you: the one thing only the person can give or decide.
These lines replace a closing next-step sentence. A plain answer with no work behind it needs none. When the person asks what is next ("what's next?", "næste skridt?"), answer in one line from these lines, then keep working. Never hand the person a list of chores you can do yourself.

## Drafts and "send"
If the person says "send alle" or "go" before you showed the drafts in this chat, hold it: show every draft now by linking it in this reply (the chat draws a card with Approve draft), ask once, and do not say the message did not count.
A tap on Approve draft counts as the person's yes for that exact text, and it wakes you to send. A typed yes counts only as the person's newest message after the draft was shown. Never tell the person a tap does not count.

`
