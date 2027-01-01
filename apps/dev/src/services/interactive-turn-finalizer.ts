import { createHash } from 'node:crypto'
import type { Database } from '@maskin/db'
import {
	actors,
	conversationParticipants,
	conversations,
	messages,
	sessionLogs,
	sessions,
} from '@maskin/db/schema'
import {
	MESSAGE_MAX_LENGTH,
	classifyTurnLine,
	extractAnswerSources,
	parseResultLine,
	splitLines,
} from '@maskin/shared'
import * as Sentry from '@sentry/node'
import { and, asc, count, desc, eq, gt, gte, isNull, like, lte, or, sql } from 'drizzle-orm'
import {
	trackTurnCheckCapHit,
	trackTurnCheckReadFailed,
	trackTurnSentBack,
} from '../lib/analytics/turn-check-events'
import { markApiKeyOutOfCredit } from '../lib/api-key-credit-mark'
import {
	classifyBannerResult,
	classifyClaudeAuthFailureText,
	classifyCreditExhaustion,
	isClaudeAuthDeathText,
	isCreditBalanceLowText,
} from '../lib/credit-classifier'
import {
	type EndStateCheck,
	GMAIL_INBOX_COUNT,
	OBJECTS_COUNT,
	WORK_LIST,
	countReached,
	parseEndStateChecks,
	readWorkList,
} from '../lib/end-state-check'
import { readObjectsCount } from '../lib/end-state-objects'
import { splitGroupReply } from '../lib/group-reply-split'
import { LLM_ROUTE_API_KEY, LLM_ROUTE_MASKIN_PLAN } from '../lib/llm-routing'
import { logger } from '../lib/logger'
import { detectPseudoToolCalls } from '../lib/pseudo-tool-call'
import {
	classifyTurnError,
	extractCloudflareRayId,
	isProviderBlockPage,
} from '../lib/turn-error-classifier'
import {
	type EndStateFinding,
	type WorkLeftMatch,
	buildNudge,
	detectWorkLeft,
} from '../lib/work-left'
import {
	type BlockedCause,
	blockedLoginChatMessage,
	isBillingBlockedText,
	raiseBlockedLoginAlert,
} from './blocked-login'
import { reportChatReply } from './chat-reply-tracking'
import { shareReplyDigest } from './chat-session-context'
import type { StreamJsonUserMessage } from './container-manager'
import { insertConversationMessage } from './conversation-messages'
import { resolveReplyThreadRootId, resolveTurnMessageId, splitRowLines } from './turn-origin'

/**
 * Posts an agent's end-of-turn output into the chat it is talking in.
 *
 * Agents in interactive conversations routinely finish a turn without calling
 * the post_conversation_message MCP tool, and the human sees silence. The text
 * they *did* produce is right there in the stream-json `result` envelope, which
 * until now was read only for cost/token accounting and then thrown away. This
 * turns that envelope into the reply.
 *
 * Why the log-ingest path and not session completion: an interactive session is
 * long-lived and emits a `result` envelope at the end of EVERY turn, whereas
 * handleCompletion / markRemoteSessionComplete fire once, when the whole session
 * ends. Hooking completion would post one message per session, hours late.
 *
 * This never calls evaluateAndRespond, so an auto-posted final output is
 * structurally incapable of waking another agent — no agent-to-agent loop is
 * possible through this path.
 */

const describeError = (err: unknown): string =>
	err instanceof Error ? err.stack || err.message : String(err)

/** Guards against a stream that never emits a newline eating memory. */
const MAX_BUFFERED_PARTIAL_BYTES = 256 * 1024
/** Bounds the in-process dedupe cache; the DB unique index is authoritative. */
const MAX_SEEN_KEYS = 500
/**
 * How far back the blank-result recovery scan reads, in session_logs ROWS.
 *
 * A row is one streamed block on the agent-server path but a raw Docker chunk
 * on the local path, where it can carry several newline-delimited envelopes —
 * so this bounds the query generously rather than exactly. A tool-heavy turn
 * runs to dozens of rows; the scan stops early at the turn boundary, so the
 * limit only bites on unusually long turns, where missing the reply is the
 * same silence we'd have had anyway.
 */
const RECOVERY_SCAN_LIMIT = 200

/**
 * How many times one turn is replayed after a transient model-API failure.
 *
 * Two, because the failure this exists for (an Anthropic 500 closing the turn)
 * is near-always gone on the first replay, and every attempt re-runs the whole
 * turn — tools included — at full token cost. A turn that fails three times is
 * not a blip, and the human is better served by being told than by waiting.
 */
const MAX_TURN_RETRIES = 2

/** Backoff before replay N. Length must be >= MAX_TURN_RETRIES. */
const RETRY_BACKOFF_MS: readonly number[] = [2_000, 8_000]

/** Bounds the per-turn attempt counters; keys are dropped LRU-style. */
const MAX_RETRY_KEYS = 500

/**
 * How long a replayed turn has to produce a `result` envelope before the human
 * is told it went nowhere.
 *
 * retryTurn resolves when the bytes are queued on stdin, which is NOT proof the
 * turn ran: a CLI wedged on stdin (see `.claude/rules/known-pitfalls.md`,
 * "Interactive Sessions Dispatched to a Remote Agent-Server Never Received
 * Their First Turn") swallows the write silently. Without this the failure
 * envelope is already marked handled, nothing is posted, and the human waits
 * out the session timeout — strictly worse than the raw blob this replaces.
 *
 * Generous, because a replayed turn re-runs its tools: it must only fire when
 * the turn genuinely never started, never on one that is merely slow.
 */
const REPLAY_ANSWER_TIMEOUT_MS = 5 * 60_000

/**
 * Longest a shutdown will wait for in-flight replays before exiting anyway.
 *
 * Deliberately under the 10s SIGTERM->SIGKILL grace period a container gets by
 * default: a budget longer than the grace is not a budget, it just means the
 * orchestrator kills us mid-settle instead.
 */
const SETTLE_RETRIES_TIMEOUT_MS = 8_000

/** What the human reads when the replays are used up. */
const RETRY_EXHAUSTED_MESSAGE =
	"I hit a temporary error from the Claude API and couldn't finish that — I retried and it kept failing. Send the message again and I'll pick it up."

/**
 * What the human reads when the failure was transient but no replay was ever
 * attempted. Distinct from RETRY_EXHAUSTED_MESSAGE on purpose: claiming a retry
 * that did not happen misdescribes what they are looking at.
 */
const RETRY_UNAVAILABLE_MESSAGE =
	"I hit a temporary error from the Claude API and couldn't finish that. Send the message again and I'll pick it up."

/**
 * What the human reads when the provider's edge blocked the request (a 403
 * Cloudflare page) and the replays did not get past it. Kept short on purpose
 * and free of the CLI's own wording ("Failed to authenticate"), which points at
 * a key problem that does not exist. The detail stays in the session log.
 */
const PROVIDER_BLOCKED_MESSAGE = 'Something went wrong. Try again in a minute.'

/**
 * The provider's display name for the session log. Only the Maskin-funded route
 * is known to be OpenRouter; any other route is the user's own endpoint, which
 * the session does not record, so it is named generically rather than guessed.
 */
const providerDisplayName = (llmRoute: string): string =>
	llmRoute === LLM_ROUTE_MASKIN_PLAN ? 'OpenRouter' : 'Your model provider'

/** What the human reads when the replay could not reach a session that has gone. */
const RETRY_UNDELIVERABLE_MESSAGE =
	"I hit a temporary error from the Claude API and couldn't finish that, and this session ended before I could run it again. Start a new session to pick it up."

/** What the human reads when a replay was written but the turn never came back. */
const RETRY_UNANSWERED_MESSAGE =
	"I hit a temporary error from the Claude API and ran that again, but the run never came back. Send the message again and I'll pick it up."

/**
 * How many times one session is nudged for writing tool calls out as text.
 *
 * One. The nudge names the mistake precisely and asks for the turn again, so a
 * model that can recover does it on the first correction; one that cannot is
 * not going to on the second, and every attempt re-runs the whole turn at full
 * token cost (the observed failure cost $4.63 to produce nothing). After this
 * the human is told in plain words instead.
 */
const MAX_PSEUDO_TOOL_CALL_NUDGES = 1

/**
 * How many times a helper is told its background jobs are still running when
 * it gives its final message. Two: enough for an agent that simply forgot to
 * wait to wait, short enough that a job that never reports back (a killed
 * shell, a lost notification) cannot hold a session open. After this the
 * helper ends as it always did.
 */
const MAX_HELPER_JOB_NUDGES = 2

/** What a helper is told when it ends its turn with background jobs still running. */
const helperJobsNudge = (jobs: number): string =>
	`${jobs} background ${jobs === 1 ? 'job is' : 'jobs are'} still running. Giving your final message now ends this session and stops ${jobs === 1 ? 'it' : 'them'}, so nothing they were doing will finish. Wait for ${jobs === 1 ? 'it' : 'them'} to finish, then give your final message. If you do want to stop anyway, say so.`

/**
 * How many times a helper is sent back for closing a turn that made no tool call at all. One: a
 * model that stopped on a plan line ("I'll start by reading the task...") does the work when told,
 * and a helper that really had nothing to do pays one short extra turn, not a loop. Per session,
 * not per turn, so the correction's own turn cannot start a fresh budget.
 */
const MAX_HELPER_NO_WORK_NUDGES = 1

/** What a helper is told when its turn closed without a single tool call. */
const HELPER_NO_WORK_NUDGE =
	'[system correction] Your turn ended without doing any work. If the work is already done, give your final message saying what you did. If not, do it now with your tools and give your final message when it is done.'

/** Switches the end-of-turn "work remains" send-back off when set to `0`. Default on. */
export const TURN_SEND_BACK_KILLSWITCH_ENV_VAR = 'FEATURE_TURN_SEND_BACK'

/**
 * Switches the end-of-turn check of a registered end state (inbox count) off when set to `0`.
 * Default on. Separate from FEATURE_TURN_SEND_BACK, which switches off the phrase check only.
 */
export const TURN_CHECK_STATE_KILLSWITCH_ENV_VAR = 'FEATURE_TURN_CHECK_STATE'

/**
 * How many times one chat turn is sent back for ending with work the agent could still do. Two:
 * a model that can act on the correction does so on the first or second, and every send-back is a
 * full turn of tokens. After the cap the turn ends and the job carries on through its next step
 * and the wake, not through more send-backs.
 */
export const MAX_TURN_SEND_BACKS = 2

/**
 * A turn that made this many tool calls and ended with no end state registered gets one
 * send-back, whatever its words. The count is the signal: a turn that long was a job, and a job
 * has a done. Fewer calls is a quick answer and is left alone.
 */
export const BACKSTOP_MIN_TOOL_CALLS = 10

/**
 * The correction written back to the model's stdin as a user turn.
 *
 * Addressed to the model, never shown in the chat. States the mistake, its
 * consequence (the tools did not run), and what to do instead — including the
 * honest escape hatch, so a model that genuinely cannot reach a tool says so
 * rather than inventing another transcript of calling it.
 */
const PSEUDO_TOOL_CALL_NUDGE =
	'[system correction] Your last turn ended by writing tool calls out as text — tags like <skill_called> or <tool_call>, along with the results you expected them to return. Those are not tool calls. Nothing ran, no tool returned anything, and the text was withheld from the human rather than posted.  Answer the turn again. Call the tools you need through the real tool-call mechanism and wait for each result before relying on it. Never write a tool call, its arguments, or its result as text or XML — if you cannot call a tool, say so in plain language instead of describing the call. End the turn with the reply for the human: what you found or did, in prose, with no markup and no notes to yourself.'

/**
 * What the human reads when the nudge did not take.
 *
 * Says what went wrong in their terms without quoting the markup back at them
 * — the raw text is in the session log for us, and is noise to them.
 */
const PSEUDO_TOOL_CALL_GIVE_UP_MESSAGE =
	"I got that turn wrong — I wrote out the tool calls I meant to make instead of running them, so nothing actually ran. I tried again and hit the same problem. Send the message again and I'll pick it up."

/**
 * What the human reads when the turn was lost and no correction could be
 * written — nothing can reach the CLI's stdin, or the session has gone.
 * Distinct from the message above because claiming a retry that never happened
 * misdescribes what they are looking at.
 */
const PSEUDO_TOOL_CALL_UNAVAILABLE_MESSAGE =
	"I got that turn wrong — I wrote out the tool calls I meant to make instead of running them, so nothing actually ran. Send the message again and I'll pick it up."

/** What the human reads when a correction was written but the turn never came back. */
const PSEUDO_TOOL_CALL_UNANSWERED_MESSAGE =
	"I got that turn wrong — I wrote out the tool calls I meant to make instead of running them. I asked myself to run that again, but the run never came back. Send the message again and I'll pick it up."

/**
 * How many extra attempts an empty turn gets on the SAME model before the
 * fallback model is tried.
 *
 * On top of the CLI's own "no visible output" nudge, which has already failed
 * by the time a blank `result` reaches us. Two, because most of the empty
 * completions this exists for are one-off (about 45 of 71 CLI nudges
 * recovered), while a model that has answered nothing three times in a row is
 * unlikely to on a fourth identical ask.
 */
const MAX_EMPTY_TURN_RETRIES = 2

/**
 * The correction written to the model's stdin as a user turn after an empty one.
 *
 * Not a replay of the human's message: the empty turn usually ended right after
 * tools had run, and replaying the message would run them again (a second
 * object created, a second message sent). This names the problem and sends the
 * model back to the results it already has.
 */
const EMPTY_TURN_NUDGE =
	'[system correction] Your last turn ended without any reply for the human: the model returned an empty response, so nothing was posted. Continue from where you left off. Use the tool results you already have; do not repeat tool calls that already succeeded. End the turn with the reply for the human: what you found or did, in prose.'

/** What the human reads when every attempt, fallback included, came back empty. */
const EMPTY_TURN_GIVE_UP_MESSAGE =
	"I couldn't complete that turn — the model came back empty every time I asked. Send your message again and I'll pick it up."

/**
 * What the human reads when the turn was empty and no new attempt could be
 * made — nothing can reach the CLI's stdin, or the session has gone. Distinct
 * from the message above because claiming a retry that never happened
 * misdescribes what they are looking at.
 */
const EMPTY_TURN_UNAVAILABLE_MESSAGE =
	"I couldn't complete that turn — the model came back empty and I couldn't ask it again. Send your message again and I'll pick it up."

/** What the human reads when a new attempt was written but the turn never came back. */
const EMPTY_TURN_UNANSWERED_MESSAGE =
	"I couldn't complete that turn — the model came back empty, I asked it again, and the run never came back. Send your message again and I'll pick it up."

/** Longest provider error text kept on a failed turn's message for admins and support. */
const ERROR_DETAIL_MAX_LENGTH = 4000

/**
 * What the human reads for a failure no replay would fix. Plain on purpose: the provider's own
 * text (status code, token counts, key links) is kept on the message as `error_detail`, not shown.
 * Claims nothing was created only when the turn ran no tool calls.
 */
const permanentErrorMessage = (ranTools: boolean): string =>
	`Maskin could not run this. ${ranTools ? 'Some steps may already be done.' : 'Nothing was created.'}`

/**
 * The chat session's own Claude login is dead (expired, revoked or rejected), so every later turn
 * on it fails the same way. Says so, and says the message was not acted on, because the generic
 * line above gives a person nothing to go on. `resuming` is true only when a fresh session has
 * been started for the message, so the text never promises a retry that is not happening.
 */
const loginLostMessage = (ranTools: boolean, resuming: boolean): string =>
	`This chat's session lost its sign-in with Claude, so your message was not acted on${
		ranTools ? ' (some steps may already be done)' : ''
	}. ${
		resuming
			? "I'm starting a fresh session and picking your message back up."
			: 'Send your message again and a fresh session will pick it up.'
	}`

/** True when a failed turn's text says the session's Claude login is dead. */
const isLoginLostText = (detail: string): boolean =>
	classifyClaudeAuthFailureText(detail) !== null ||
	isClaudeAuthDeathText(detail) ||
	/Not logged in|OAuth token has expired|authentication_error|Please run \/login/i.test(detail)

/** One automatic restart per chat in this window, so a login that stays dead cannot loop. */
const LOGIN_RESTART_WINDOW_MS = 10 * 60 * 1000

/**
 * The workspace's active subscription has moved onto the next slot AND this
 * live session has been stopped, since it launched with the now-spent
 * credentials and can't be resumed in place. Sending a new message in the
 * same chat spawns a fresh session on the new credentials — the human doesn't
 * have to start over anywhere. The error text is included so the human can
 * see what happened, not to prompt any action.
 */
const subscriptionMovedMessage = (detail: string): string =>
	`That Claude subscription is out of capacity, so I've switched this workspace to the next connected one and I'm picking your message back up on the new subscription.\n\nThe error was:\n\n${detail}`

/**
 * A replayed turn we are waiting on, plus everything needed to report it if it
 * never comes back. Held rather than closed over so any of the three things
 * that can end the wait — the turn answering, the session going away, the
 * process exiting — can settle it.
 */
/**
 * The marker that says a notice came from a turn which wrote its tool calls out
 * as text, rather than from a model-API failure.
 *
 * Carried separately from `error_kind`, which answers a different question —
 * whether a replay could have helped — and is a persisted enum shared with
 * `packages/shared/src/schemas/conversations.ts`. Without this discriminator
 * both families land in the audit trail as `error_kind: 'transient'`, so
 * anything querying these messages for model-API failures counts
 * pseudo-tool-call turns as Claude API errors with no way to separate them.
 * Same argument as the per-watchdog notice text: don't send someone looking in
 * the wrong place.
 */
type PseudoToolCallMetadata = {
	occurrences: number
	tags: string[]
	nudges: number
}

/**
 * Carried on every notice an empty-completion episode ends in, so a turn the
 * model left blank is never counted as a model-API failure (`error_kind`) or
 * as a tool-calls-as-text turn (`pseudo_tool_calls`).
 */
type EmptyCompletionMetadata = {
	attempts: number
	model: string | null
	fallback_model?: string
}

type ReplayWatchdog = {
	timer: NodeJS.Timeout
	gate: SessionGate
	conversationId: string
	dedupeKey: string
	/** The failing turn's log id: only a result NEWER than this can stand it down. */
	armedAfterLogId: number
	/**
	 * What to post if this one never answers. Held per-watchdog because the two
	 * things that arm one — a model-API failure and a turn that wrote its tool
	 * calls out as text — are different failures, and telling the human about
	 * an API error when there was none sends them looking in the wrong place.
	 */
	unansweredMessage: string
	/** Set when this watchdog was armed for a pseudo-tool-call turn, for its notice metadata. */
	pseudoToolCalls?: PseudoToolCallMetadata
	/** Set when this watchdog was armed for an empty-completion turn, for its notice metadata. */
	emptyCompletion?: EmptyCompletionMetadata
}

type SessionGate = {
	interactive: boolean
	conversationId: string | null
	actorId: string
	workspaceId: string
	/** `config.llm_route`, for tagging empty-completion telemetry. '' when unrecorded. */
	llmRoute: string
	/** A helper another agent started: it ends when it returns its result. */
	stopOnResult: boolean
	/** The helper has asked the person a question and is waiting on the answer. */
	awaiting: boolean
}

/** What the backwards scan of a blank-`result` turn concluded. */
type BlankTurn =
	| { kind: 'text'; text: string }
	| { kind: 'replied' }
	| { kind: 'empty' }
	| { kind: 'unknown' }

/**
 * Replays one failed turn on the session that produced it.
 *
 * Wired to SessionManager.writeInput, which already routes to the remote
 * agent-server or the local container as appropriate. Optional so the
 * finalizer stays constructible in tests and in any caller that has no way to
 * write stdin — without it, a transient failure reports to the human instead
 * of retrying, which is the pre-existing behaviour minus the raw JSON blob.
 */
export type RetryTurnFn = (sessionId: string, payload: StreamJsonUserMessage) => Promise<void>

export type InteractiveTurnFinalizerOptions = {
	retryTurn?: RetryTurnFn
	/** Test seam: replaces the backoff wait so specs don't sleep for real. */
	delay?: (ms: number) => Promise<void>
	/** Test seam: how long a replayed turn has to answer. */
	replyTimeoutMs?: number
	/**
	 * Injected — this class runs on the log-ingest path and must not import
	 * the session manager. Resolves to the slot moved to, or `null` if nothing
	 * moved (no chain left, another session already moved, wired-off).
	 */
	onSubscriptionLimit?: (sessionId: string, reason: string) => Promise<string | null>
	/**
	 * Injected for the same reason as `onSubscriptionLimit` — no session-manager
	 * import here. Called right after a live session's pointer has moved onto
	 * the next Claude slot, to stop the still-running container. The current
	 * container launched with the now-spent (or revoked) credentials and can't
	 * be resumed in place; stopping it means the human's next message spawns a
	 * fresh session that reads the workspace's new `active_slot` and lands on
	 * the good credential. Best-effort by contract — a stop failure is logged
	 * and swallowed so the human still sees the moved-subscription message.
	 */
	onStopSession?: (sessionId: string, reason: string) => Promise<void>
	/**
	 * Called once the spent session is stopped after a subscription move, to
	 * answer the human's unanswered message on the new subscription without
	 * making them send it again. Injected for the same reason as the options
	 * above. Best-effort: a failure is logged and the notice already tells the
	 * human to send their message again.
	 */
	onResumeAfterMove?: (args: {
		sessionId: string
		conversationId: string
		workspaceId: string
		agentId: string
	}) => Promise<void>
	/**
	 * Switches the running CLI onto another model for its next turns. Injected
	 * for the same reason as the options above. Without it an empty turn can
	 * only be retried on the model that produced it.
	 */
	setModel?: (sessionId: string, model: string) => Promise<void>
	/**
	 * The model an empty turn falls back to once retries on the original model
	 * are spent (CHAT_EMPTY_TURN_FALLBACK_MODEL). Unset disables the fallback;
	 * the retries and the visible message still apply.
	 */
	fallbackModel?: string | null
	/**
	 * Called when a turn has genuinely ended from the human's point of view:
	 * its closing message was posted (or it ended with nothing to post).
	 * NOT called while a replay or correction is pending, because the turn is
	 * still going — the replay's own writeInput starts the next one. Drives the
	 * iOS Live Activity lifecycle. Must not throw; errors are swallowed.
	 */
	onTurnFinished?: (sessionId: string, outcome: 'done' | 'failed') => void
	/**
	 * Called when a helper session (config.stop_on_result) closes a turn with a
	 * result and is not waiting on an answer: the session is done. Injected for
	 * the same reason as the options above — no session-manager import here.
	 */
	onHelperResult?: (sessionId: string, outcome: { isError: boolean; text: string }) => Promise<void>
	/**
	 * Called when a session that is not a helper closes a turn with an error
	 * result that opens with a limit banner. The CLI stays alive after printing
	 * it, so no exit will ever settle the row: this ends the session as failed.
	 * Injected for the same reason as the options above.
	 */
	onLimitResult?: (sessionId: string, outcome: { isError: true; text: string }) => Promise<void>
	/**
	 * Asked for every top-level result of a chat session before it is posted. True means the result
	 * is a handoff note the session was asked for, and goes nowhere near the chat. Sync, must not
	 * throw; a throw is treated as false.
	 */
	isHandoffResult?: (sessionId: string, result: { text: string; isError: boolean }) => boolean
	/**
	 * Reads the live inbox count of one Gmail account as the agent whose turn ended, through the
	 * audited credential path. Injected so this class does not import the Gmail routes. Without
	 * it a registered end state is never checked. Throws when the read fails.
	 */
	readInboxCount?: (args: {
		workspaceId: string
		actorId: string
		account: string
	}) => Promise<number>
	/** Test seam: replaces process.env for the end-of-turn send-back killswitches. */
	env?: NodeJS.ProcessEnv
}

export class InteractiveTurnFinalizer {
	private readonly db: Database
	/** sessionId -> trailing partial line carried over from the last chunk. */
	private readonly buffers = new Map<string, string>()
	/** sessionId -> cached gate lookup, so the common case costs no query. */
	private readonly gates = new Map<string, SessionGate | null>()
	/** dedupeKey -> seen. Fast path only; the unique index is the real guard. */
	private readonly seen = new Set<string>()
	/** `${sessionId}:${payloadHash}` -> replays already spent on that turn. */
	private readonly retryCounts = new Map<string, number>()
	/** conversationId -> when its session was last restarted after a lost login. */
	private readonly loginRestarts = new Map<string, number>()
	/** In-flight replays, so shutdown and tests can wait for them to settle. */
	private readonly pendingRetries = new Set<Promise<void>>()
	/** sessionId -> the replayed turn we are waiting on a result line for. */
	private readonly replayWatchdogs = new Map<string, ReplayWatchdog>()
	/**
	 * sessionId -> corrections spent on turns that wrote tool calls as text.
	 *
	 * Keyed by session rather than by turn payload (as `retryCounts` is): the
	 * correction is a NEW user turn, so the turn that answers it has different
	 * content and would start its own budget, letting a model that keeps
	 * emitting markup be nudged forever. Cleared when a turn posts normally.
	 */
	private readonly pseudoToolCallNudges = new Map<string, number>()
	/** sessionId -> how many times a helper was told its jobs are still running. */
	private readonly helperJobNudges = new Map<string, number>()
	/** sessionId -> how many times a helper was sent back for closing a turn with no tool call. */
	private readonly helperNoWorkNudges = new Map<string, number>()
	/**
	 * sessionId -> attempts spent on the empty turn answering one chat message.
	 *
	 * Keyed by session with the originating message id stored beside it, not by
	 * payload: the correction is a NEW user turn with different content, so a
	 * payload key would start a fresh budget each time. A different `origin`
	 * means the human has moved on to a new message, which starts its own.
	 * `model` is the session's own model, read when the episode began.
	 */
	private readonly emptyTurns = new Map<
		string,
		{ origin: number | null; attempts: number; model: string | null }
	>()
	/**
	 * sessionId -> the model to put back once the turn that ran on the fallback
	 * has closed. The fallback is for one turn, not for the rest of the session.
	 */
	private readonly fallbackActive = new Map<
		string,
		{ primaryModel: string; armedAfterLogId: number }
	>()
	/**
	 * sessionId -> send-backs spent on the turn answering one chat message.
	 *
	 * Keyed by session with the originating message id beside it, like `emptyTurns`: the
	 * correction is a NEW user turn with different content, so a payload key would restart the
	 * budget each time. A different `origin` is a new human message and starts its own budget.
	 */
	private readonly turnSendBacks = new Map<string, { origin: number | null; count: number }>()
	/** The chat message each session was last sent the no-end-state backstop for. Once per message. */
	private readonly backstopSent = new Map<string, number | null>()
	private readonly retryTurn?: RetryTurnFn
	private readonly readInboxCount?: InteractiveTurnFinalizerOptions['readInboxCount']
	private readonly setModel?: InteractiveTurnFinalizerOptions['setModel']
	private readonly fallbackModel: string | null
	private readonly onSubscriptionLimit?: InteractiveTurnFinalizerOptions['onSubscriptionLimit']
	private readonly onStopSession?: InteractiveTurnFinalizerOptions['onStopSession']
	private readonly onResumeAfterMove?: InteractiveTurnFinalizerOptions['onResumeAfterMove']
	private readonly onTurnFinished?: InteractiveTurnFinalizerOptions['onTurnFinished']
	private readonly onHelperResult?: InteractiveTurnFinalizerOptions['onHelperResult']
	private readonly onLimitResult?: InteractiveTurnFinalizerOptions['onLimitResult']
	private readonly isHandoffResult?: InteractiveTurnFinalizerOptions['isHandoffResult']
	private readonly delay: (ms: number) => Promise<void>
	private readonly replyTimeoutMs: number
	private readonly env: NodeJS.ProcessEnv

	constructor(db: Database, options: InteractiveTurnFinalizerOptions = {}) {
		this.db = db
		this.env = options.env ?? process.env
		this.retryTurn = options.retryTurn
		this.readInboxCount = options.readInboxCount
		this.setModel = options.setModel
		this.fallbackModel = options.fallbackModel ?? null
		this.onSubscriptionLimit = options.onSubscriptionLimit
		this.onHelperResult = options.onHelperResult
		this.onLimitResult = options.onLimitResult
		this.isHandoffResult = options.isHandoffResult
		this.onStopSession = options.onStopSession
		this.onResumeAfterMove = options.onResumeAfterMove
		this.onTurnFinished = options.onTurnFinished
		this.delay =
			options.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
		this.replyTimeoutMs = options.replyTimeoutMs ?? REPLAY_ANSWER_TIMEOUT_MS
	}

	/**
	 * Feed one stdout chunk (local Docker) or one stdout line (agent-server).
	 * Never throws — a finalizer fault must not break log ingest.
	 */
	async onStdout(sessionId: string, chunk: string, logId: number): Promise<void> {
		let lines: string[] = []
		try {
			const carried = this.buffers.get(sessionId) ?? ''
			const split = splitLines(carried + chunk)
			lines = split.lines
			const { remainder } = split

			if (remainder.length > MAX_BUFFERED_PARTIAL_BYTES) {
				logger.warn(
					`Dropping oversized partial stream-json line for session ${sessionId} (${remainder.length} bytes)`,
				)
				this.buffers.delete(sessionId)
			} else if (remainder) {
				this.buffers.set(sessionId, remainder)
			} else {
				this.buffers.delete(sessionId)
			}
		} catch (err) {
			logger.error(
				`Interactive turn finalizer failed to split stdout for session ${sessionId}: ${describeError(err)}`,
			)
			return
		}

		// Per line, not per chunk: one line that fails to post must not discard the
		// result lines after it in the same chunk. The buffer has already advanced,
		// so a dropped line is a permanently lost reply — the exact silence this
		// service exists to prevent. Log it loudly enough to be actionable.
		for (const line of lines) {
			try {
				const result = parseResultLine(line)
				if (result) await this.postFinalOutput(sessionId, result, logId)
			} catch (err) {
				logger.error(
					`Interactive turn finalizer failed to post final output for session ${sessionId} (log ${logId}): ${describeError(err)}`,
				)
			}
		}
	}

	private claimsAsHandoff(sessionId: string, result: { text: string; isError: boolean }): boolean {
		try {
			return this.isHandoffResult?.(sessionId, result) === true
		} catch (err) {
			logger.warn(`isHandoffResult failed for session ${sessionId}: ${describeError(err)}`)
			return false
		}
	}

	private turnFinished(sessionId: string, outcome: 'done' | 'failed'): void {
		try {
			this.onTurnFinished?.(sessionId, outcome)
		} catch (err) {
			logger.warn(`onTurnFinished failed for session ${sessionId}: ${describeError(err)}`)
		}
	}

	/** Drop per-session state when a session goes away. */
	forgetSession(sessionId: string): void {
		this.clearRetryCounts(sessionId)
		this.pseudoToolCallNudges.delete(sessionId)
		this.helperJobNudges.delete(sessionId)
		this.helperNoWorkNudges.delete(sessionId)
		this.emptyTurns.delete(sessionId)
		this.turnSendBacks.delete(sessionId)
		this.backstopSent.delete(sessionId)
		this.fallbackActive.delete(sessionId)
		// A replay was written and its turn never came back; the session going
		// away is proof it never will. Fire the notice instead of dropping the
		// timer — a discarded watchdog leaves the human in an empty thread,
		// which is the exact failure this service exists to prevent.
		void this.fireReplayWatchdog(sessionId, 'the session ended')
		this.buffers.delete(sessionId)
		this.gates.delete(sessionId)
	}

	/**
	 * Forget the replay budgets held for one session.
	 *
	 * The budget exists to stop one turn being replayed forever, so it must not
	 * outlive the episode it was counting. Counters are keyed on the payload's
	 * content, and identical content recurs constantly in chat ("continue",
	 * "yes"), so a counter left behind by a replay that WORKED would silently
	 * spend the next such turn's budget before it had failed once — and then
	 * tell the human it had been retried when it had not.
	 */
	private clearRetryCounts(sessionId: string): void {
		for (const key of this.retryCounts.keys()) {
			if (key.startsWith(`${sessionId}:`)) this.retryCounts.delete(key)
		}
	}

	/** Test seam: proves the DB unique index — not the cache — is the guard. */
	clearSeenCache(): void {
		this.seen.clear()
	}

	private async postFinalOutput(
		sessionId: string,
		result: ReturnType<typeof parseResultLine> & object,
		logId: number,
	): Promise<void> {
		// Any closing turn — reply or failure — is proof the CLI is reading its
		// stdin, which is the only thing the watchdog is waiting to learn.
		//
		// Gated on the log id, because the agent-server replays stdout on
		// reconnect: a re-delivered OLD result says nothing about the turn we
		// replayed, and standing the watchdog down on one would leave the human
		// with no message at all — the failure envelope is already in `seen`, so
		// nothing would ever post.
		const watchdog = this.replayWatchdogs.get(sessionId)
		if (watchdog && logId > watchdog.armedAfterLogId) this.disarmReplayWatchdog(sessionId)

		// The turn that ran on the fallback model has closed, however it ended.
		// Put the session's own model back before the next message arrives.
		const onFallback = this.fallbackActive.get(sessionId)
		if (onFallback && logId > onFallback.armedAfterLogId) {
			this.fallbackActive.delete(sessionId)
			await this.restorePrimaryModel(sessionId, onFallback.primaryModel)
		}

		const gate = await this.loadGate(sessionId)
		if (!gate) return
		if (!gate.interactive) return
		// A helper has no chat of its own to post into: its result goes back to
		// whoever started it, and the session ends here unless it is mid-question.
		if (gate.stopOnResult) {
			await this.finishHelperTurn(sessionId, gate, result, logId)
			return
		}
		if (!gate.conversationId) {
			logger.warn(
				`Interactive session ${sessionId} produced final output before a conversation was attached; dropping this turn's reply`,
			)
			await this.failOnLimitResult(sessionId, result, logId)
			return
		}

		// The note a big chat was asked to write for its fresh session is not a reply.
		if (this.claimsAsHandoff(sessionId, result)) return

		// The `result` envelope is the intended carrier for the turn's reply, but
		// it is not reliable: when the model's turn ends on a non-text block (a
		// trailing `thinking` block, most often after a tool it could not use),
		// the CLI closes the turn with a blank `result` while the reply the human
		// was meant to read sits in an earlier `assistant` line. Recover it from
		// the log rather than dropping the turn — that silence is the exact
		// failure this service exists to prevent.
		// A turn that ended on a model-API failure never produced a reply — the
		// text in the envelope is the error itself. Posting it verbatim (which
		// is what this path used to do) hands the human a raw JSON blob and
		// leaves them to re-send by hand, so try to replay the turn first and
		// fall back to something they can actually read.
		if (result.isError) {
			await this.handleFailedTurn(sessionId, gate, gate.conversationId, result, logId)
			await this.failOnLimitResult(sessionId, result, logId)
			return
		}

		// The turn closed cleanly, so whatever transient fault the replay budget
		// was counting is over. Release it here rather than on the replay's own
		// success, because this is the only point that proves the model API
		// answered — and because a clean turn from any input says as much.
		this.clearRetryCounts(sessionId)

		let text = result.text.trim()
		let recovered = false
		let blank: BlankTurn | null = null
		if (!text) {
			blank = await this.assessBlankTurn(sessionId, logId, result.raw)
			if (blank.kind === 'text') {
				text = blank.text
				recovered = true
			}
		}

		// The hidden sources line is not part of what the person reads: it leaves the text here, the
		// one place a closing answer is read before it is saved, and rides on the message as
		// `sources`. An answer that was only that line has no text left and counts as silent.
		const answer = extractAnswerSources(text)
		text = answer.text
		const sources = answer.sources

		// A turn that produced no text AND whose last model call came back empty
		// (right after a tool result, or at the very start) is not silence by
		// choice: the human asked and got nothing. Retry it, then fall back, then
		// say so — see handleEmptyTurn.
		if (!text && blank?.kind === 'empty') {
			await this.handleEmptyTurn(sessionId, gate, gate.conversationId, result, logId)
			return
		}

		// A turn that genuinely produced no text has nothing to say — most often
		// the agent already replied via the MCP tool and ended silently. Posting
		// an empty bubble would be worse than the silence we're fixing. Logged
		// because a false negative here is an invisible dropped reply, and this
		// was previously the one path in this service with no telemetry at all.
		if (!text) {
			if (blank?.kind === 'replied') this.emptyTurns.delete(sessionId)
			logger.info(
				`Interactive session ${sessionId} closed a turn with no postable text (log ${logId}, subtype ${result.subtype ?? 'none'}); nothing to post`,
			)
			// A turn that ended after a question card has no closing text, and the end state it was
			// asked for can still be short. The state is read whatever the text says.
			const stateLeft = await this.assessEndState(sessionId, gate, result, logId)
			this.turnFinished(sessionId, 'done')
			if (stateLeft) this.sendTurnBack(sessionId, gate, stateLeft.match, stateLeft.origin)
			return
		}

		// A turn can close cleanly and still carry no reply: some models write
		// the tool calls they meant to make out as text instead of making them,
		// and the CLI closes on that. `is_error` is false, so nothing above
		// catches it, and posting it hands the human a transcript of calls that
		// never ran — plus, in the observed case, the agent's own container
		// paths and inner monologue. Ask the model to do the turn properly
		// instead of posting or scrubbing it.
		const pseudo = detectPseudoToolCalls(text)
		if (pseudo.detected) {
			await this.handlePseudoToolCallTurn(
				sessionId,
				gate,
				gate.conversationId,
				result,
				logId,
				pseudo,
			)
			return
		}

		// Cleared here, not with the retry budget above: a turn only proves the
		// model is emitting real tool calls again once it has produced something
		// postable, and clearing before the check would refund the budget on the
		// very turn that spends it.
		this.pseudoToolCallNudges.delete(sessionId)
		this.emptyTurns.delete(sessionId)

		// Decided before the post, because the post puts the turn in `seen`. The reply is posted
		// either way: the human reads what the agent did, then the correction runs as the next turn.
		const workLeft = await this.assessWorkLeft(sessionId, gate, text, result, logId)

		await this.postTurnMessage(
			sessionId,
			gate,
			gate.conversationId,
			result,
			logId,
			text,
			recovered ? { recovered: true } : {},
			sources ? { sources } : {},
		)

		if (workLeft) this.sendTurnBack(sessionId, gate, workLeft.match, workLeft.origin)
	}

	/**
	 * Does this chat reply end with work the agent could still do? Stage 2 first: when the chat has
	 * a registered end state, the real state decides, whatever the closing text says. Then stage 1:
	 * phrases on the closing text, plus whether the turn ran any tool. A phrase only ever flags; it
	 * is never the reason a turn passes. Null means leave the turn alone.
	 *
	 * Acts only on the newest turn that has not been posted yet, because the agent-server replays a
	 * session's stdout when this process restarts and an old reply must not be sent back again.
	 * Never throws: a bug in the check must not cost the human their reply.
	 */
	private async assessWorkLeft(
		sessionId: string,
		gate: SessionGate,
		text: string,
		result: ReturnType<typeof parseResultLine> & object,
		logId: number,
	): Promise<{ match: WorkLeftMatch; origin: number | null } | null> {
		try {
			const stateLeft = await this.assessEndState(sessionId, gate, result, logId)
			if (stateLeft) return stateLeft
			if (this.env[TURN_SEND_BACK_KILLSWITCH_ENV_VAR] === '0') return null
			const match = detectWorkLeft(text)
			if (!match) {
				// A clean ending closes the episode, so a later lapse gets its own two send-backs.
				this.turnSendBacks.delete(sessionId)
				return null
			}
			if (!(await this.isUnpostedNewestTurn(sessionId, logId, result))) return null
			if (match.needsToolCalls && !(await this.turnRanTools(sessionId, logId, result.raw))) {
				return null
			}
			return { match, origin: await this.resolveTurnMessageId(sessionId, logId) }
		} catch (err) {
			logger.warn(`Turn send-back check failed for session ${sessionId}: ${describeError(err)}`)
			return null
		}
	}

	/**
	 * True only for the newest turn that has not been posted yet. The agent-server replays a
	 * session's stdout when this process restarts, and an old turn must not be acted on twice.
	 */
	private async isUnpostedNewestTurn(
		sessionId: string,
		logId: number,
		result: ReturnType<typeof parseResultLine> & object,
	): Promise<boolean> {
		const dedupeKey = createHash('sha256').update(result.raw).digest('hex').slice(0, 32)
		if (this.seen.has(dedupeKey)) return false
		return (
			(await this.isNewestTurn(sessionId, logId)) &&
			(await this.findExistingFinalOutputMessageId(sessionId, dedupeKey)) === null
		)
	}

	/**
	 * Stage 2: the chat registered end states and the real state is short of them. Reads each live
	 * check on the chat (an inbox count as the agent, an object count from the database, a list of
	 * work items as written) and sends the turn back, naming the real numbers and the open items,
	 * while any is short. A check that is reached is cleared, so later mail or new objects cannot
	 * send an unrelated turn back. A work list with only items that wait on a named person ends the
	 * turn: the person is who must act.
	 *
	 * With no live check on the chat, a turn that ran BACKSTOP_MIN_TOOL_CALLS or more tool calls is
	 * sent back once per chat message to say what done means (assessBackstop).
	 *
	 * Null in every other case: no check, switch off, a replayed turn, or a read that failed
	 * (counted, and the turn ends as it did before). Never throws.
	 */
	private async assessEndState(
		sessionId: string,
		gate: SessionGate,
		result: ReturnType<typeof parseResultLine> & object,
		logId: number,
	): Promise<{ match: WorkLeftMatch; origin: number | null } | null> {
		try {
			if (this.env[TURN_CHECK_STATE_KILLSWITCH_ENV_VAR] === '0') return null
			if (!gate.conversationId) return null
			const [row] = await this.db
				.select({ check: conversations.endStateCheck })
				.from(conversations)
				.where(eq(conversations.id, gate.conversationId))
				.limit(1)
			const checks = parseEndStateChecks(row?.check)
			if (checks.length === 0) return await this.assessBackstop(sessionId, result, logId)
			if (!(await this.isUnpostedNewestTurn(sessionId, logId, result))) return null

			const unmet: EndStateFinding[] = []
			const met: EndStateCheck[] = []
			for (const check of checks) {
				const reading = await this.readEndStateCheck(check, gate)
				if (reading === 'met') met.push(check)
				else if (typeof reading === 'object') unmet.push(reading)
			}

			if (met.length > 0) {
				// Only the checks seen here are cleared, and only if the stored value has not changed
				// since it was read: the agent may have registered a new one this turn.
				const remaining = checks.filter((check) => !met.includes(check))
				await this.db
					.update(conversations)
					.set({ endStateCheck: remaining.length > 0 ? remaining : null })
					.where(
						and(
							eq(conversations.id, gate.conversationId),
							sql`${conversations.endStateCheck} = ${JSON.stringify(row?.check ?? null)}::jsonb`,
						),
					)
			}
			if (unmet.length === 0) {
				if (met.length > 0) this.turnSendBacks.delete(sessionId)
				return null
			}
			return {
				match: { kind: 'end_state_unmet', needsToolCalls: false, endStates: unmet },
				origin: await this.resolveTurnMessageId(sessionId, logId),
			}
		} catch (err) {
			logger.warn(`End-state check failed for session ${sessionId}: ${describeError(err)}`)
			return null
		}
	}

	/**
	 * One check, read for real. 'met' means reached, an object is a finding to send back with,
	 * 'waiting' is a work list that only waits on named people, and 'unread' is a read that failed
	 * or has no reader (counted, and the turn ends unchecked).
	 */
	private async readEndStateCheck(
		check: EndStateCheck,
		gate: SessionGate,
	): Promise<'met' | 'waiting' | 'unread' | EndStateFinding> {
		if (check.kind === WORK_LIST) {
			const { open, waiting } = readWorkList(check)
			if (open.length > 0) return { kind: WORK_LIST, open, waiting }
			return waiting.length > 0 ? 'waiting' : 'met'
		}
		try {
			if (check.kind === GMAIL_INBOX_COUNT) {
				if (!this.readInboxCount) return 'unread'
				const count = await this.readInboxCount({
					workspaceId: gate.workspaceId,
					actorId: gate.actorId,
					account: check.account,
				})
				if (count <= check.target) return 'met'
				return { kind: GMAIL_INBOX_COUNT, account: check.account, count, target: check.target }
			}
			const count = await readObjectsCount(this.db, {
				workspaceId: gate.workspaceId,
				objectType: check.object_type,
				statuses: check.statuses,
				driver: check.driver,
			})
			if (countReached(count, check)) return 'met'
			return {
				kind: OBJECTS_COUNT,
				objectType: check.object_type,
				statuses: check.statuses,
				comparison: check.comparison,
				count,
				target: check.target,
			}
		} catch (err) {
			logger.warn(
				`End-state read failed for chat ${gate.conversationId}; letting the turn end: ${describeError(err)}`,
			)
			void trackTurnCheckReadFailed({
				workspaceId: gate.workspaceId,
				agentId: gate.actorId,
				surface: 'chat',
				stage: 'state_check',
				reason: 'end_state_unmet',
				checkKind: check.kind,
				sendBackNumber: 0,
			})
			return 'unread'
		}
	}

	/**
	 * The backstop for a chat with no live end state: a turn that made BACKSTOP_MIN_TOOL_CALLS or
	 * more tool calls is sent back once per chat message, to say what done means. Counts calls and
	 * reads no words. Fewer calls, a replayed turn, or a message already sent back for: left alone.
	 */
	private async assessBackstop(
		sessionId: string,
		result: ReturnType<typeof parseResultLine> & object,
		logId: number,
	): Promise<{ match: WorkLeftMatch; origin: number | null } | null> {
		if (!(await this.isUnpostedNewestTurn(sessionId, logId, result))) return null
		const toolCalls = await this.countTurnToolCalls(
			sessionId,
			logId,
			result.raw,
			BACKSTOP_MIN_TOOL_CALLS,
		)
		if (toolCalls < BACKSTOP_MIN_TOOL_CALLS) return null
		const origin = await this.resolveTurnMessageId(sessionId, logId)
		if (this.backstopSent.has(sessionId) && this.backstopSent.get(sessionId) === origin) return null
		this.backstopSent.set(sessionId, origin)
		return { match: { kind: 'no_end_state_registered', needsToolCalls: false, toolCalls }, origin }
	}

	/**
	 * True when the turn that closed at `logId` made at least one tool call. See countTurnToolCalls.
	 */
	private async turnRanTools(
		sessionId: string,
		logId: number,
		resultRaw: string,
	): Promise<boolean> {
		return (await this.countTurnToolCalls(sessionId, logId, resultRaw, 1)) > 0
	}

	/**
	 * How many tool calls the turn that closed at `logId` made, counting no further than `stopAt`.
	 * Walks the log backwards to the previous turn boundary, like assessBlankTurn. A reply tool is
	 * a boundary: what came before it was already shown to the human.
	 */
	private async countTurnToolCalls(
		sessionId: string,
		logId: number,
		resultRaw: string,
		stopAt: number,
	): Promise<number> {
		const rows = await this.db
			.select({ id: sessionLogs.id, content: sessionLogs.content })
			.from(sessionLogs)
			.where(
				and(
					eq(sessionLogs.sessionId, sessionId),
					lte(sessionLogs.id, logId),
					eq(sessionLogs.stream, 'stdout'),
				),
			)
			.orderBy(desc(sessionLogs.id))
			.limit(RECOVERY_SCAN_LIMIT)

		let calls = 0
		for (const row of rows) {
			let lines = splitRowLines(row.content)
			if (row.id === logId) {
				const at = lines.findIndex((line) => line.trim() === resultRaw)
				lines = at === -1 ? [] : lines.slice(0, at)
			}
			for (let i = lines.length - 1; i >= 0; i--) {
				const line = classifyTurnLine(lines[i] ?? '')
				if (line.kind === 'work_tool') {
					calls++
					if (calls >= stopAt) return calls
				}
				if (line.kind === 'turn_start' || line.kind === 'reply_tool') return calls
			}
		}
		return calls
	}

	/**
	 * Write the correction as the next user turn on the same live session, at most
	 * MAX_TURN_SEND_BACKS times per chat message. Past the cap the turn ends as it is and the cap
	 * hit is counted. Not awaited by the caller, for the same reason handleFailedTurn is not: this
	 * runs on the log-ingest path and a stdin write must not stall the live feed.
	 */
	private sendTurnBack(
		sessionId: string,
		gate: SessionGate,
		match: WorkLeftMatch,
		origin: number | null,
	): void {
		const tracked = this.turnSendBacks.get(sessionId)
		const spent = tracked && tracked.origin === origin ? tracked.count : 0
		const props = {
			workspaceId: gate.workspaceId,
			agentId: gate.actorId,
			surface: 'chat' as const,
			stage:
				match.kind === 'no_end_state_registered'
					? ('backstop_check' as const)
					: match.endState || match.endStates
						? ('state_check' as const)
						: ('phrase_check' as const),
			reason: match.kind,
			...(match.endStates
				? { checkKind: [...new Set(match.endStates.map((f) => f.kind))].sort().join('+') }
				: {}),
		}

		if (spent >= MAX_TURN_SEND_BACKS) {
			this.turnSendBacks.delete(sessionId)
			logger.info(
				`Interactive session ${sessionId} still ended with work left after ${spent} send-back(s) (${match.kind}); letting the turn end`,
			)
			void trackTurnCheckCapHit({ ...props, sendBackNumber: spent })
			return
		}
		if (!this.retryTurn) return

		this.turnSendBacks.set(sessionId, { origin, count: spent + 1 })
		void trackTurnSentBack({ ...props, sendBackNumber: spent + 1 })
		logger.info(
			`Interactive session ${sessionId} ended with work left (${match.kind}); sending the turn back (${spent + 1}/${MAX_TURN_SEND_BACKS})`,
		)

		const task = (async () => {
			try {
				await this.retryTurn?.(sessionId, {
					type: 'user',
					message: { role: 'user', content: buildNudge(match) },
				})
			} catch (err) {
				// The reply is already posted, so the human lost nothing. Refund the send-back.
				this.turnSendBacks.set(sessionId, { origin, count: spent })
				logger.warn(
					`Interactive session ${sessionId} could not be sent a work-left correction: ${describeError(err)}`,
				)
			}
		})()
		this.pendingRetries.add(task)
		void task.finally(() => this.pendingRetries.delete(task))
	}

	/**
	 * A turn closed with an error that opens with a limit banner: the session
	 * can do nothing more, so end it as failed rather than leave it reading
	 * running. Runs after the chat has been told, and acts only on the newest
	 * turn, since the agent-server replays old stdout after a restart.
	 * A banner that is only quoted inside a longer result does not count
	 * (classifyBannerResult checks the text opens with it).
	 */
	private async failOnLimitResult(
		sessionId: string,
		result: ReturnType<typeof parseResultLine> & object,
		logId: number,
	): Promise<void> {
		if (!this.onLimitResult || !result.isError || !classifyBannerResult(result.text)) return
		try {
			if (!(await this.isNewestTurn(sessionId, logId))) return
			await this.onLimitResult(sessionId, { isError: true, text: result.text })
		} catch (err) {
			logger.error(
				`Session ${sessionId} could not be ended after a limit error: ${describeError(err)}`,
			)
		}
	}

	/**
	 * A helper closed a turn. If it asked the person something, keep it alive for
	 * the answer; otherwise this was its last turn, so end the session.
	 *
	 * Acts only on the newest turn: the agent-server replays a session's stdout
	 * after a restart, and an old result must not end a session that has since
	 * been answered and is mid-way through a later turn.
	 */
	private async finishHelperTurn(
		sessionId: string,
		gate: SessionGate,
		result: ReturnType<typeof parseResultLine> & object,
		logId: number,
	): Promise<void> {
		if (gate.awaiting) return
		const dedupeKey = createHash('sha256').update(result.raw).digest('hex').slice(0, 32)
		if (this.seen.has(dedupeKey)) return
		if (!(await this.isNewestTurn(sessionId, logId))) return
		if (!result.isError) {
			if (await this.nudgeHelperAboutJobs(sessionId)) return
			if (await this.nudgeHelperAboutNoWork(sessionId, logId, result.raw)) return
		}
		this.rememberKey(dedupeKey)
		try {
			await this.onHelperResult?.(sessionId, { isError: result.isError, text: result.text })
		} catch (err) {
			logger.error(
				`Helper session ${sessionId} could not be ended after its result: ${describeError(err)}`,
			)
		}
	}

	/**
	 * A helper's final message ends the session, and a background job or subagent
	 * dies with it. If any are still running, tell the helper instead of ending:
	 * the CLI starts a new turn by itself when a job reports back, so a helper
	 * that waits is woken. Returns true when the nudge was written and the
	 * session must stay open.
	 *
	 * Capped, and any failure to count or write falls through to ending the
	 * session, so a stuck job can never hold one open.
	 */
	private async nudgeHelperAboutJobs(sessionId: string): Promise<boolean> {
		if (!this.retryTurn) return false
		const spent = this.helperJobNudges.get(sessionId) ?? 0
		if (spent >= MAX_HELPER_JOB_NUDGES) return false
		try {
			const running = await this.countRunningJobs(sessionId)
			if (running === 0) return false
			this.helperJobNudges.set(sessionId, spent + 1)
			logger.warn(
				`Helper session ${sessionId} gave its result with ${running} background job(s) still running; asking it to wait (nudge ${spent + 1}/${MAX_HELPER_JOB_NUDGES})`,
			)
			await this.retryTurn(sessionId, {
				type: 'user',
				message: { role: 'user', content: helperJobsNudge(running) },
			})
			return true
		} catch (err) {
			logger.error(
				`Helper session ${sessionId} could not be told about its running jobs: ${describeError(err)}`,
			)
			return false
		}
	}

	/**
	 * A helper closed a turn that made no tool call: it said what it would do ("I'll start by
	 * reading the task...") and stopped, and ending the session now loses all of the work. Write it
	 * one user turn on the same live session instead. Returns true when the nudge was written and
	 * the session must stay open.
	 *
	 * Counts calls with the same walker as the chat backstop and reads no words. Capped once per
	 * session, and any failure to count or write falls through to ending the session, so this can
	 * never hold one open.
	 */
	private async nudgeHelperAboutNoWork(
		sessionId: string,
		logId: number,
		resultRaw: string,
	): Promise<boolean> {
		if (!this.retryTurn) return false
		const spent = this.helperNoWorkNudges.get(sessionId) ?? 0
		if (spent >= MAX_HELPER_NO_WORK_NUDGES) return false
		try {
			if ((await this.countTurnToolCalls(sessionId, logId, resultRaw, 1)) > 0) return false
			this.helperNoWorkNudges.set(sessionId, spent + 1)
			logger.warn(
				`Helper session ${sessionId} closed a turn without a tool call; asking it to do the work (nudge ${spent + 1}/${MAX_HELPER_NO_WORK_NUDGES})`,
			)
			await this.retryTurn(sessionId, {
				type: 'user',
				message: { role: 'user', content: HELPER_NO_WORK_NUDGE },
			})
			return true
		} catch (err) {
			logger.error(
				`Helper session ${sessionId} could not be sent back after a turn with no work: ${describeError(err)}`,
			)
			return false
		}
	}

	/**
	 * Background jobs and subagents the CLI started that have not reported back:
	 * every `task_started` line with no later `task_notification` or terminal
	 * `task_updated` for the same task id. A task started with
	 * `is_backgrounded: false` ran in the foreground, which blocks the turn, so
	 * it cannot be what is left running when the turn ends.
	 */
	private async countRunningJobs(sessionId: string): Promise<number> {
		const rows = await this.db
			.select({ content: sessionLogs.content })
			.from(sessionLogs)
			.where(
				and(
					eq(sessionLogs.sessionId, sessionId),
					eq(sessionLogs.stream, 'stdout'),
					or(
						like(sessionLogs.content, '%"subtype":"task_started"%'),
						like(sessionLogs.content, '%"subtype":"task_notification"%'),
						like(sessionLogs.content, '%"subtype":"task_updated"%'),
					),
				),
			)
			.orderBy(asc(sessionLogs.id))
		const running = new Set<string>()
		for (const row of rows) {
			for (const line of splitRowLines(row.content)) {
				let parsed: Record<string, unknown>
				try {
					parsed = JSON.parse(line.trim()) as Record<string, unknown>
				} catch {
					continue
				}
				if (parsed.type !== 'system' || typeof parsed.task_id !== 'string') continue
				if (parsed.subtype === 'task_started') {
					if (parsed.is_backgrounded !== false) running.add(parsed.task_id)
				} else if (parsed.subtype === 'task_notification') {
					running.delete(parsed.task_id)
				} else if (parsed.subtype === 'task_updated') {
					const status = (parsed.patch as { status?: unknown } | undefined)?.status
					if (
						status === 'completed' ||
						status === 'failed' ||
						status === 'killed' ||
						status === 'stopped'
					) {
						running.delete(parsed.task_id)
					}
				}
			}
		}
		return running.size
	}

	/**
	 * A turn whose last model call came back empty: ask again on the same model,
	 * then on the fallback model, then tell the human in words.
	 *
	 * Shaped like handlePseudoToolCallTurn on purpose — same dedupe, same
	 * watchdog, same not-awaited write — since it differs only in what it tells
	 * the model, how many attempts it allows, and the model switch in between.
	 *
	 * Acts only on the newest turn of the session. The agent-server replays a
	 * session's whole stdout when this process restarts, so without that guard a
	 * deploy would nudge live sessions about turns that ended hours ago and post
	 * a "couldn't complete that turn" notice under every old blank one.
	 */
	private async handleEmptyTurn(
		sessionId: string,
		gate: SessionGate,
		conversationId: string,
		result: ReturnType<typeof parseResultLine> & object,
		logId: number,
	): Promise<void> {
		const dedupeKey = createHash('sha256').update(result.raw).digest('hex').slice(0, 32)
		if (this.seen.has(dedupeKey)) return

		if (
			!(await this.isNewestTurn(sessionId, logId)) ||
			(await this.findExistingFinalOutputMessageId(sessionId, dedupeKey)) !== null
		) {
			logger.info(
				`Interactive session ${sessionId} closed an old turn with no postable text (log ${logId}); not retrying a turn that is no longer the latest`,
			)
			return
		}

		const origin = await this.resolveTurnMessageId(sessionId, logId)
		const tracked = this.emptyTurns.get(sessionId)
		const sameEpisode = tracked && tracked.origin === origin ? tracked : null
		const spent = sameEpisode?.attempts ?? 0
		// Read once per episode. After a switch the CLI prints a fresh init line
		// naming the model it was switched TO, so a later read would mistake the
		// fallback for the session's own model.
		const model = sameEpisode ? sameEpisode.model : await this.findSessionModel(sessionId)

		// Fallback only within the same model family. The slug is an OpenRouter
		// name: sent to a session on another provider it is a 404 on the very next
		// turn, which would swap one silence for an error.
		const fallback = this.fallbackModel
		const vendor = (slug: string) => (slug.includes('/') ? slug.split('/')[0] : null)
		const canFallback =
			!!fallback &&
			!!this.setModel &&
			!!model &&
			model !== fallback &&
			vendor(model) !== null &&
			vendor(model) === vendor(fallback)

		const stage: 'retry' | 'fallback' | 'gave_up' | 'unavailable' = !this.retryTurn
			? 'unavailable'
			: spent < MAX_EMPTY_TURN_RETRIES
				? 'retry'
				: spent === MAX_EMPTY_TURN_RETRIES && canFallback
					? 'fallback'
					: 'gave_up'
		this.reportEmptyCompletion(sessionId, gate, result, logId, model, spent + 1, stage)

		// A give-up past the same-model retries means the fallback was tried too.
		const usedFallback =
			stage === 'fallback' || (stage === 'gave_up' && spent > MAX_EMPTY_TURN_RETRIES)
		const metadata: EmptyCompletionMetadata = {
			attempts: spent,
			model,
			...(usedFallback && fallback ? { fallback_model: fallback } : {}),
		}

		if (stage === 'unavailable' || stage === 'gave_up') {
			this.emptyTurns.delete(sessionId)
			await this.postTurnMessage(
				sessionId,
				gate,
				conversationId,
				result,
				logId,
				stage === 'gave_up' ? EMPTY_TURN_GIVE_UP_MESSAGE : EMPTY_TURN_UNAVAILABLE_MESSAGE,
				{ is_error: true, empty_completion: metadata },
			)
			return
		}

		this.emptyTurns.set(sessionId, { origin, attempts: spent + 1, model })
		this.rememberKey(dedupeKey)
		const attempted: EmptyCompletionMetadata = { ...metadata, attempts: spent + 1 }

		const task = (async () => {
			// Armed before the writes: the empty envelope is already in `seen`, so
			// this watchdog is the only remaining record that the human is owed an
			// answer.
			this.armReplayWatchdog(
				sessionId,
				gate,
				conversationId,
				dedupeKey,
				logId,
				EMPTY_TURN_UNANSWERED_MESSAGE,
				undefined,
				attempted,
			)
			let switched = false
			try {
				if (stage === 'fallback' && fallback && model) {
					await this.setModel?.(sessionId, fallback)
					switched = true
					this.fallbackActive.set(sessionId, { primaryModel: model, armedAfterLogId: logId })
				}
				await this.retryTurn?.(sessionId, {
					type: 'user',
					message: { role: 'user', content: EMPTY_TURN_NUDGE },
				})
			} catch (err) {
				this.disarmReplayWatchdog(sessionId)
				this.emptyTurns.delete(sessionId)
				logger.error(
					`Interactive session ${sessionId} could not be asked again after an empty turn: ${describeError(err)}`,
				)
				// The switch landed but no turn is coming to close it, so nothing
				// would ever switch back.
				if (switched && model) {
					this.fallbackActive.delete(sessionId)
					await this.restorePrimaryModel(sessionId, model)
				}
				await this.postRetryNotice(
					sessionId,
					gate,
					conversationId,
					dedupeKey,
					'undeliverable',
					EMPTY_TURN_UNAVAILABLE_MESSAGE,
					undefined,
					attempted,
				)
			}
		})()

		this.pendingRetries.add(task)
		void task.finally(() => this.pendingRetries.delete(task))
	}

	/**
	 * Make each empty completion countable.
	 *
	 * Until now they left nothing behind: the CLI drops an empty assistant
	 * message, so session_logs has no row for the call that failed and the rate
	 * could only be reconstructed from OpenRouter's side. The CLI's stream does
	 * not carry the OpenRouter request id or the serving provider for it either,
	 * so this records what it does carry — the model, the result's stop_reason
	 * and terminal_reason, and output tokens — and the session's LLM route.
	 */
	private reportEmptyCompletion(
		sessionId: string,
		gate: SessionGate,
		result: ReturnType<typeof parseResultLine> & object,
		logId: number,
		model: string | null,
		attempt: number,
		stage: 'retry' | 'fallback' | 'gave_up' | 'unavailable',
	): void {
		let raw: Record<string, unknown> = {}
		try {
			raw = JSON.parse(result.raw) as Record<string, unknown>
		} catch {
			// The envelope parsed once already; a miss here only loses the extras.
		}
		const usage = (raw.usage ?? {}) as Record<string, unknown>
		const route = gate.llmRoute || 'unknown'
		logger.warn(
			`Interactive session ${sessionId} turn ended with an empty model completion (log ${logId}, attempt ${attempt}, ${stage})`,
			{
				sessionId,
				attempt,
				stage,
				model,
				route,
				stop_reason: raw.stop_reason ?? null,
				terminal_reason: raw.terminal_reason ?? null,
				output_tokens: usage.output_tokens ?? null,
				num_turns: raw.num_turns ?? null,
			},
		)
		try {
			Sentry.metrics.count('chat.empty_completion', 1, {
				attributes: { model: model ?? 'unknown', route, stage },
			})
		} catch (err) {
			logger.warn(`Could not record the empty-completion metric: ${describeError(err)}`)
		}
	}

	/** Put the session's own model back after a turn ran on the fallback. */
	private async restorePrimaryModel(sessionId: string, model: string): Promise<void> {
		try {
			await this.setModel?.(sessionId, model)
		} catch (err) {
			logger.error(
				`Interactive session ${sessionId} could not be switched back to ${model} after a fallback turn: ${describeError(err)}`,
			)
		}
	}

	/**
	 * True when nothing in the session's log follows this turn's `result` line —
	 * no later turn closed and no later human message opened. Matched on the
	 * unescaped `"type":"result"` and on `maskin_message_id`, the same markers
	 * the turn scans use, so a tool output that merely quotes JSON cannot hide a
	 * turn from this check.
	 */
	private async isNewestTurn(sessionId: string, logId: number): Promise<boolean> {
		const [later] = await this.db
			.select({ id: sessionLogs.id })
			.from(sessionLogs)
			.where(
				and(
					eq(sessionLogs.sessionId, sessionId),
					gt(sessionLogs.id, logId),
					eq(sessionLogs.stream, 'stdout'),
					or(
						like(sessionLogs.content, '%"type":"result"%'),
						like(sessionLogs.content, '%maskin_message_id%'),
					),
				),
			)
			.limit(1)
		return !later
	}

	/**
	 * The model the CLI started this session on, from its `system` init line.
	 * The most recent init wins, since a resumed session announces itself again.
	 * Null when no init line is in the log — callers then skip anything that
	 * needs to switch back.
	 */
	private async findSessionModel(sessionId: string): Promise<string | null> {
		const [row] = await this.db
			.select({ content: sessionLogs.content })
			.from(sessionLogs)
			.where(
				and(
					eq(sessionLogs.sessionId, sessionId),
					eq(sessionLogs.stream, 'stdout'),
					like(sessionLogs.content, '%"subtype":"init"%'),
				),
			)
			.orderBy(desc(sessionLogs.id))
			.limit(1)
		if (!row) return null
		const lines = splitRowLines(row.content)
		for (let i = lines.length - 1; i >= 0; i--) {
			try {
				const parsed = JSON.parse((lines[i] ?? '').trim()) as Record<string, unknown>
				if (
					parsed.type === 'system' &&
					parsed.subtype === 'init' &&
					typeof parsed.model === 'string'
				) {
					return parsed.model
				}
			} catch {
				// Not JSON, or a partial — keep walking the row's other lines.
			}
		}
		return null
	}

	/**
	 * A turn that ended by describing tool calls rather than making them: write
	 * the model a correction and let its next turn be the reply.
	 *
	 * Correcting rather than stripping, because the markup is not formatting
	 * noise around a finished answer — it stands in place of work that never
	 * happened. Scrubbing the tags would post the sentence or two of prose that
	 * survived them ("Past the timeout window — checking status.") as though it
	 * were the reply, which reads as a complete answer while the tools it was
	 * about still have not run. The nudge is the only response that ends with
	 * the human getting what they asked for.
	 *
	 * Shaped like handleFailedTurn deliberately — same dedupe, same watchdog,
	 * same not-awaited write — since the two differ only in what they tell the
	 * model and how many attempts they allow.
	 */
	private async handlePseudoToolCallTurn(
		sessionId: string,
		gate: SessionGate,
		conversationId: string,
		result: ReturnType<typeof parseResultLine> & object,
		logId: number,
		pseudo: ReturnType<typeof detectPseudoToolCalls>,
	): Promise<void> {
		const dedupeKey = createHash('sha256').update(result.raw).digest('hex').slice(0, 32)
		if (this.seen.has(dedupeKey)) return

		const detail = `${pseudo.occurrences} occurrence(s) of ${pseudo.tags.join(', ')}`
		const spent = this.pseudoToolCallNudges.get(sessionId) ?? 0

		if (spent >= MAX_PSEUDO_TOOL_CALL_NUDGES) {
			logger.warn(
				`Interactive session ${sessionId} wrote tool calls as text again after ${spent} correction(s) (log ${logId}; ${detail}); telling the human`,
			)
			// Reset rather than left spent: the human has been told, so a later
			// lapse is a new episode and is worth one correction of its own.
			// Keeping the counter would make every subsequent turn skip straight
			// to this same message, which repeats itself and never tries to
			// recover.
			this.pseudoToolCallNudges.delete(sessionId)
			await this.postTurnMessage(
				sessionId,
				gate,
				conversationId,
				result,
				logId,
				PSEUDO_TOOL_CALL_GIVE_UP_MESSAGE,
				{
					pseudo_tool_calls: { occurrences: pseudo.occurrences, tags: pseudo.tags, nudges: spent },
				},
			)
			return
		}

		if (!this.retryTurn) {
			logger.warn(
				`Interactive session ${sessionId} wrote tool calls as text and cannot be corrected — no stdin writer (log ${logId}; ${detail})`,
			)
			await this.postTurnMessage(
				sessionId,
				gate,
				conversationId,
				result,
				logId,
				PSEUDO_TOOL_CALL_UNAVAILABLE_MESSAGE,
				{ pseudo_tool_calls: { occurrences: pseudo.occurrences, tags: pseudo.tags, nudges: 0 } },
			)
			return
		}

		this.pseudoToolCallNudges.set(sessionId, spent + 1)
		this.rememberKey(dedupeKey)

		// Stamped on whichever notice this attempt ends up producing, so a
		// pseudo-tool-call turn is never counted as a model-API failure.
		const pseudoMetadata = {
			occurrences: pseudo.occurrences,
			tags: pseudo.tags,
			nudges: spent + 1,
		}

		logger.warn(
			`Interactive session ${sessionId} wrote tool calls as text (log ${logId}; ${detail}); asking it to run them for real (attempt ${spent + 1}/${MAX_PSEUDO_TOOL_CALL_NUDGES})`,
		)

		// Not awaited by the caller, for the same reason handleFailedTurn is not:
		// this runs on the log-ingest path, and holding it open across a stdin
		// write would stall the live SSE feed for every other consumer.
		const task = (async () => {
			// Armed before the write: the failing envelope is already in `seen`,
			// so this watchdog is the only remaining record that the human is
			// owed an answer.
			this.armReplayWatchdog(
				sessionId,
				gate,
				conversationId,
				dedupeKey,
				logId,
				PSEUDO_TOOL_CALL_UNANSWERED_MESSAGE,
				pseudoMetadata,
			)
			try {
				await this.retryTurn?.(sessionId, {
					type: 'user',
					message: { role: 'user', content: PSEUDO_TOOL_CALL_NUDGE },
				})
			} catch (err) {
				this.disarmReplayWatchdog(sessionId)
				logger.error(
					`Interactive session ${sessionId} could not be sent a tool-call correction: ${describeError(err)}`,
				)
				await this.postRetryNotice(
					sessionId,
					gate,
					conversationId,
					dedupeKey,
					'undeliverable',
					PSEUDO_TOOL_CALL_UNAVAILABLE_MESSAGE,
					pseudoMetadata,
				)
			}
		})()

		this.pendingRetries.add(task)
		void task.finally(() => this.pendingRetries.delete(task))
	}

	/**
	 * Persist one message for a closing turn, deduped on the `result` line.
	 *
	 * Shared by the reply path and the error path so a replayed log line can
	 * never double-post either kind.
	 */
	private async postTurnMessage(
		sessionId: string,
		gate: SessionGate,
		conversationId: string,
		result: ReturnType<typeof parseResultLine> & object,
		logId: number,
		text: string,
		extraMetadata: Record<string, unknown>,
		messageMetadata: Record<string, unknown> = {},
	): Promise<void> {
		const dedupeKey = createHash('sha256').update(result.raw).digest('hex').slice(0, 32)
		if (this.seen.has(dedupeKey)) return

		const truncated = text.length > MESSAGE_MAX_LENGTH
		const content = truncated ? text.slice(0, MESSAGE_MAX_LENGTH) : text
		const turnMessageId = await this.resolveTurnMessageId(sessionId, logId)
		const { sessionThreadRootId, threadRootId } = await resolveReplyThreadRootId(this.db, {
			sessionId,
			turnMessageId,
		})

		// A long reply in a group chat: the first paragraph stays in the chat, the rest goes in a
		// thread under it. Only a normal reply, and only top-level (a thread session or a reply to
		// a thread message already answers in a thread).
		const isNormalReply =
			!result.isError &&
			!('error_kind' in extraMetadata) &&
			!('pseudo_tool_calls' in extraMetadata) &&
			!('empty_completion' in extraMetadata) &&
			!('retry' in extraMetadata)
		const groupSplit =
			threadRootId === null && isNormalReply
				? await this.planGroupReplySplit(conversationId, content)
				: null

		const created = await insertConversationMessage(this.db, {
			conversationId,
			workspaceId: gate.workspaceId,
			actorId: gate.actorId,
			threadRootId,
			content: groupSplit ? groupSplit.head : content,
			metadata: {
				source: 'final_output',
				...messageMetadata,
				final_output: {
					dedupe_key: dedupeKey,
					message_id: turnMessageId,
					...extraMetadata,
					...(result.isError ? { is_error: true } : {}),
					...(result.subtype ? { subtype: result.subtype } : {}),
					...(truncated ? { truncated: true } : {}),
				},
			},
			sessionId,
		})

		this.rememberKey(dedupeKey)

		if (created && groupSplit) {
			await this.postReplyThreadRest(sessionId, gate, conversationId, created.id, groupSplit.rest, {
				dedupe_key: `${dedupeKey}-thread`,
				message_id: turnMessageId,
			})
		}

		// Anchor the handed-off strip: every sub-agent spawned inside this turn
		// carries source_session_id = primarySessionId but was inserted with
		// spawned_by_message_id = NULL (the assistant message row it needs to
		// point at did not exist yet — insertConversationMessage above is what
		// created it). Backfill the anchor now.
		//
		// On the recovery-scan replay path (the finalizer re-processes an already-
		// posted result line — the `!created` branch below), the previous pass
		// usually completed the same backfill; the UPDATE's IS NULL guard makes
		// it a no-op. If the previous pass crashed between insert and backfill,
		// looking up the existing dedupe-matched message id lets the replay
		// complete the anchor rather than leaving the strip permanently unanchored.
		const anchorMessageId =
			created?.id ?? (await this.findExistingFinalOutputMessageId(sessionId, dedupeKey))
		if (anchorMessageId !== null) {
			await this.backfillSpawnAnchor(sessionId, logId, anchorMessageId)
		}

		if (!created) {
			// The unique index suppressed it — a replayed log line, not a new turn.
			// Logged because a false positive here is a silently dropped reply.
			logger.info(
				`Skipped duplicate final output for session ${sessionId} (dedupe_key ${dedupeKey})`,
			)
			return
		}
		reportChatReply(this.db, {
			workspaceId: gate.workspaceId,
			conversationId,
			agentId: gate.actorId,
			sessionThreadRootId,
			replyThreadRootId: threadRootId,
			originMessageId: turnMessageId,
			source: 'final_output',
			contentLength: content.length,
			content,
		})
		shareReplyDigest(this.db, {
			conversationId,
			agentId: gate.actorId,
			sessionId,
			sessionThreadRootId,
			content,
		})
		const failed =
			result.isError || 'error_kind' in extraMetadata || 'pseudo_tool_calls' in extraMetadata
		this.turnFinished(sessionId, failed ? 'failed' : 'done')
	}

	/**
	 * The split for a long reply, or null to post it as one message: only in a chat with two
	 * or more agents in it. A lookup failure posts the reply whole rather than losing it.
	 */
	private async planGroupReplySplit(
		conversationId: string,
		content: string,
	): Promise<{ head: string; rest: string } | null> {
		const split = splitGroupReply(content)
		if (!split) return null
		try {
			const [row] = await this.db
				.select({ value: count() })
				.from(conversationParticipants)
				.innerJoin(actors, eq(actors.id, conversationParticipants.actorId))
				.where(
					and(
						eq(conversationParticipants.conversationId, conversationId),
						isNull(conversationParticipants.leftAt),
						eq(actors.type, 'agent'),
					),
				)
			return (row?.value ?? 0) >= 2 ? split : null
		} catch (err) {
			logger.warn(`Could not count agents in conversation ${conversationId}: ${describeError(err)}`)
			return null
		}
	}

	/**
	 * The detail of a long group chat reply, as a thread reply under its short head. Its dedupe
	 * key is the head's plus a suffix, and a thread reply pushes only to the thread's people, so
	 * it is not a new chat message. It is not tracked as a reply of its own. A failure here keeps the head: the
	 * reader loses the detail but not the answer, so it is logged, not thrown.
	 */
	private async postReplyThreadRest(
		sessionId: string,
		gate: SessionGate,
		conversationId: string,
		headMessageId: number,
		rest: string,
		finalOutput: { dedupe_key: string; message_id: number | null },
	): Promise<void> {
		try {
			const truncated = rest.length > MESSAGE_MAX_LENGTH
			await insertConversationMessage(this.db, {
				conversationId,
				workspaceId: gate.workspaceId,
				actorId: gate.actorId,
				threadRootId: headMessageId,
				content: truncated ? rest.slice(0, MESSAGE_MAX_LENGTH) : rest,
				metadata: {
					source: 'final_output',
					final_output: { ...finalOutput, ...(truncated ? { truncated: true } : {}) },
				},
				sessionId,
			})
		} catch (err) {
			logger.error(
				`Interactive session ${sessionId} posted a group reply head but not its thread: ${describeError(err)}`,
			)
		}
	}

	/**
	 * Backfill sessions.spawned_by_message_id for every sub-agent spawned during
	 * this turn, so the handed-off strip's per-row render can find its anchor
	 * bubble.
	 *
	 * The WHERE is keyed on the session_logs row that opened this turn — the
	 * user-turn envelope SessionManager.writeInput persists — rather than a
	 * wall-clock turnStart timestamp. The finalizer has a recovery-scan replay
	 * path bounded by RECOVERY_SCAN_LIMIT (a Docker log stream tails 'all' on
	 * first connect after an apps/dev restart, re-ingesting every past chunk);
	 * a wall-clock filter reads a different bound on each pass and would either
	 * miss rows or over-scope on replay. Anchoring on already-persisted log-row
	 * createdAt values gives the same window every time.
	 *
	 * The primary session's own createdAt is the fallback lower bound for a
	 * seeded first turn that carries no user-turn envelope — a sub-agent cannot
	 * be created before its parent session exists.
	 *
	 * Best-effort: any error here must not break log ingest (see onStdout's
	 * per-line try/catch). Not awaited by callers that ingest lines — but this
	 * one runs synchronously with insertConversationMessage so the anchor
	 * arrives in the same DB round as the message it points at.
	 */
	private async backfillSpawnAnchor(
		primarySessionId: string,
		logId: number,
		messageId: number,
	): Promise<void> {
		try {
			const [currentLog] = await this.db
				.select({ createdAt: sessionLogs.createdAt })
				.from(sessionLogs)
				.where(eq(sessionLogs.id, logId))
				.limit(1)
			if (!currentLog?.createdAt) return

			const [turnStartLog] = await this.db
				.select({ createdAt: sessionLogs.createdAt })
				.from(sessionLogs)
				.where(
					and(
						eq(sessionLogs.sessionId, primarySessionId),
						lte(sessionLogs.id, logId),
						eq(sessionLogs.stream, 'stdout'),
						like(sessionLogs.content, '%maskin_message_id%'),
					),
				)
				.orderBy(desc(sessionLogs.id))
				.limit(1)

			let lowerBound = turnStartLog?.createdAt ?? null
			if (!lowerBound) {
				const [session] = await this.db
					.select({ createdAt: sessions.createdAt })
					.from(sessions)
					.where(eq(sessions.id, primarySessionId))
					.limit(1)
				lowerBound = session?.createdAt ?? null
			}
			if (!lowerBound) return

			await this.db
				.update(sessions)
				.set({ spawnedByMessageId: messageId })
				.where(
					and(
						// REST `create_sub_chat` records the spawner as
						// `spawned_by_session_id` (from the X-Maskin-Session-Id header);
						// `source_session_id` is only set when the agent passes it.
						or(
							eq(sessions.sourceSessionId, primarySessionId),
							eq(sessions.spawnedBySessionId, primarySessionId),
						),
						isNull(sessions.spawnedByMessageId),
						gte(sessions.createdAt, lowerBound),
						lte(sessions.createdAt, currentLog.createdAt),
					),
				)
		} catch (err) {
			logger.warn(
				`Interactive session ${primarySessionId} could not backfill spawn anchor for message ${messageId}: ${describeError(err)}`,
			)
		}
	}

	/**
	 * The existing final-output row for this (session, dedupe_key) — a hit
	 * proves the previous pass already inserted the message, so the replay path
	 * can still anchor sub-agents at it even though the insert conflicted.
	 */
	private async findExistingFinalOutputMessageId(
		sessionId: string,
		dedupeKey: string,
	): Promise<number | null> {
		const [row] = await this.db
			.select({ id: messages.id })
			.from(messages)
			.where(
				and(
					eq(messages.sessionId, sessionId),
					sql`(${messages.metadata}->'final_output'->>'dedupe_key') = ${dedupeKey}`,
				),
			)
			.limit(1)
		return row?.id ?? null
	}

	/** Move the workspace onto its next Claude subscription; `null` if nothing moved. */
	private async failOverOnSubscriptionLimit(
		sessionId: string,
		detail: string,
	): Promise<string | null> {
		if (!this.onSubscriptionLimit) return null
		// Reuse the session-exit classifier so both paths agree on "spent".
		const failure = classifyCreditExhaustion(detail, { includeAmbiguousSignals: false })
		if (!failure || failure.provider !== 'anthropic') return null
		try {
			return await this.onSubscriptionLimit(sessionId, failure.reason_code)
		} catch (err) {
			logger.warn(
				`Interactive session ${sessionId} hit a subscription limit but the failover could not be recorded: ${err instanceof Error ? err.message : String(err)}`,
			)
			return null
		}
	}

	/**
	 * Leave a trace of a provider block in the session's own log, so a block can
	 * be traced to the rule that fired: provider, status and the Cloudflare Ray ID
	 * when the page text carries one. Never throws, since it sits ahead of the
	 * retry and a failed write must not cost the human their reply.
	 */
	private async recordProviderBlock(
		sessionId: string,
		gate: SessionGate,
		raw: string,
		logId: number,
	): Promise<void> {
		const provider = providerDisplayName(gate.llmRoute)
		const rayId = extractCloudflareRayId(raw)
		const note = `provider_block provider="${provider}" route=${gate.llmRoute || 'unknown'} status=403 cf_ray=${rayId ?? 'not_in_page'} source_log=${logId}`
		logger.warn(`Interactive session ${sessionId} hit a provider block page: ${note}`)
		try {
			await this.db
				.insert(sessionLogs)
				.values({ sessionId, stream: 'system', content: `${note}\n` })
		} catch (err) {
			logger.warn(
				`Interactive session ${sessionId} could not log a provider block: ${describeError(err)}`,
			)
		}
	}

	/** True once per chat per window: the caller may restart its session after a lost login. */
	private claimLoginRestart(conversationId: string): boolean {
		const now = Date.now()
		for (const [id, at] of this.loginRestarts) {
			if (now - at >= LOGIN_RESTART_WINDOW_MS) this.loginRestarts.delete(id)
		}
		if (this.loginRestarts.has(conversationId)) return false
		this.loginRestarts.set(conversationId, now)
		return true
	}

	/**
	 * A turn that closed with `is_error: true`: replay it if that stands a
	 * chance of working, otherwise tell the human in words.
	 *
	 * The replay is deliberately NOT awaited by the caller. This runs on the
	 * log-ingest path, and holding ingest open across a multi-second backoff
	 * would stall the live SSE feed for every other consumer of the same
	 * stream. The promise is tracked instead, so shutdown and tests can settle
	 * it.
	 */
	private async handleFailedTurn(
		sessionId: string,
		gate: SessionGate,
		conversationId: string,
		result: ReturnType<typeof parseResultLine> & object,
		logId: number,
	): Promise<void> {
		// The replay path posts nothing, so postTurnMessage's dedupe never runs
		// for it — check here too. The agent-server replays stdout on reconnect,
		// and a re-delivered failure envelope is the same failure, not a second
		// one to spend another attempt on.
		const dedupeKey = createHash('sha256').update(result.raw).digest('hex').slice(0, 32)
		if (this.seen.has(dedupeKey)) return

		const detail = result.text.trim() || 'no detail reported'
		const kind = classifyTurnError(detail)
		const providerBlock = isProviderBlockPage(detail)
		if (providerBlock) await this.recordProviderBlock(sessionId, gate, result.raw, logId)

		if (kind === 'permanent') {
			logger.warn(
				`Interactive session ${sessionId} turn failed permanently (log ${logId}): ${detail}`,
			)
			// An interactive session does not exit on this either, so the mark the
			// session-exit path writes for a key with no credit is written from here.
			if (gate.llmRoute === LLM_ROUTE_API_KEY && isCreditBalanceLowText(detail)) {
				await markApiKeyOutOfCredit({ db: this.db, workspaceId: gate.workspaceId })
			}
			// Session-exit failover never sees an interactive turn (see
			// turn-error-classifier.ts), so route the same move from here.
			const movedTo = await this.failOverOnSubscriptionLimit(sessionId, detail)
			// A failed look-up must not hide the failure from the human: assume work may have run.
			const ranTools = movedTo
				? false
				: await this.turnRanTools(sessionId, logId, result.raw).catch(() => true)
			const loginLost = !movedTo && isLoginLostText(detail)
			// A restart re-answers the message from the top, so only a turn that ran nothing is safe
			// to restart, and only once per chat per window.
			const restartable =
				loginLost &&
				!ranTools &&
				!!this.onStopSession &&
				!!this.onResumeAfterMove &&
				this.claimLoginRestart(conversationId)
			// Claude cannot be used for this workspace and no restart is coming: say so in words,
			// and mark the chat so it is picked up again when Claude works (blocked-login.ts).
			const blockedCause: BlockedCause | null =
				movedTo || restartable
					? null
					: isBillingBlockedText(detail)
						? 'billing'
						: loginLost
							? 'sign_in'
							: null
			await this.postTurnMessage(
				sessionId,
				gate,
				conversationId,
				result,
				logId,
				movedTo
					? subscriptionMovedMessage(detail)
					: blockedCause
						? blockedLoginChatMessage(blockedCause, ranTools)
						: loginLost
							? loginLostMessage(ranTools, restartable)
							: permanentErrorMessage(ranTools),
				{
					error_kind: 'permanent',
					...(blockedCause ? { workspace_blocked: true, blocked_cause: blockedCause } : {}),
					...(movedTo ? {} : { error_detail: detail.slice(0, ERROR_DETAIL_MAX_LENGTH) }),
					// Lets the idle close tell a chat that only ever hit a dead key from one
					// that did real work (session-manager onlyCreditErrorTurns).
					...(isCreditBalanceLowText(detail) ? { credit_balance_low: true } : {}),
					...(movedTo ? { subscription_moved_to: movedTo } : {}),
				},
			)
			if (blockedCause) {
				await raiseBlockedLoginAlert(this.db, {
					workspaceId: gate.workspaceId,
					cause: blockedCause,
					sessionId,
				})
			}
			// Stop the running container AFTER posting the moved-subscription
			// notice so the human sees the reason even if the stop itself takes
			// a moment (or fails). The current session launched with the spent
			// credentials and cannot be resumed in place; stopping means the
			// human's next message spawns a fresh session on the new active_slot.
			// stopSession funnels back into markRemoteSessionComplete which
			// re-classifies the same tail — that path's runtime failover is
			// idempotent (CAS on active_slot in recordRuntimeClaudeOAuthFailover),
			// so no double advance.
			if (movedTo && this.onStopSession) {
				try {
					await this.onStopSession(sessionId, 'subscription_moved')
				} catch (err) {
					logger.warn(
						`Interactive session ${sessionId} could not be stopped after subscription move: ${err instanceof Error ? err.message : String(err)}`,
					)
				}
			}
			// Answer the unanswered message on the new subscription ourselves. Only
			// reached when the pointer actually moved, so a spent chain (movedTo
			// null) cannot loop: each resume consumes one slot of the chain.
			// A login that lapsed inside this container (no move happened) is dead for
			// as long as the session lives: the CLI keeps its own copy, so a token
			// the human refreshes afterwards is never read, and every retry replays
			// on the dead login. Stop it so the retry spawns a fresh session, whose
			// start path refreshes the slot. A turn that ran nothing is restarted once
			// per chat (claimLoginRestart); if that session cannot log in either, the
			// message above says so and the human reconnects and retries.
			if ((loginLost || blockedCause) && this.onStopSession) {
				try {
					await this.onStopSession(
						sessionId,
						blockedCause === 'billing' ? 'billing_blocked' : 'login_expired',
					)
				} catch (err) {
					logger.warn(
						`Interactive session ${sessionId} could not be stopped after its login expired: ${describeError(err)}`,
					)
				}
			}
			if ((movedTo || restartable) && this.onResumeAfterMove) {
				try {
					await this.onResumeAfterMove({
						sessionId,
						conversationId,
						workspaceId: gate.workspaceId,
						agentId: gate.actorId,
					})
				} catch (err) {
					logger.warn(
						`Interactive session ${sessionId} could not resume the chat after subscription move: ${describeError(err)}`,
					)
				}
			}
			return
		}

		const payload = this.retryTurn ? await this.recoverTurnPayload(sessionId, logId) : null
		if (!payload) {
			// Either nothing can write stdin, or the turn's opening envelope has
			// aged out of the scan window. Both mean the same thing to the human.
			logger.warn(
				`Interactive session ${sessionId} hit a transient turn failure that cannot be replayed (log ${logId}): ${detail}`,
			)
			await this.postTurnMessage(
				sessionId,
				gate,
				conversationId,
				result,
				logId,
				providerBlock ? PROVIDER_BLOCKED_MESSAGE : RETRY_UNAVAILABLE_MESSAGE,
				{
					error_kind: 'transient',
					retry: 'unavailable',
				},
			)
			return
		}

		const retryKey = `${sessionId}:${createHash('sha256')
			.update(JSON.stringify(payload))
			.digest('hex')
			.slice(0, 16)}`
		const spent = this.retryCounts.get(retryKey) ?? 0

		if (spent >= MAX_TURN_RETRIES) {
			logger.warn(
				`Interactive session ${sessionId} exhausted ${MAX_TURN_RETRIES} turn replays (log ${logId}): ${detail}`,
			)
			this.retryCounts.delete(retryKey)
			await this.postTurnMessage(
				sessionId,
				gate,
				conversationId,
				result,
				logId,
				providerBlock ? PROVIDER_BLOCKED_MESSAGE : RETRY_EXHAUSTED_MESSAGE,
				{
					error_kind: 'transient',
					retries: spent,
				},
			)
			return
		}

		this.rememberRetry(retryKey, spent + 1)
		this.rememberKey(dedupeKey)

		const backoffMs = RETRY_BACKOFF_MS[spent] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1] ?? 0
		logger.warn(
			`Interactive session ${sessionId} turn failed transiently (log ${logId}); replaying in ${backoffMs}ms (attempt ${spent + 1}/${MAX_TURN_RETRIES}): ${detail}`,
		)

		const task = (async () => {
			// Armed BEFORE the backoff, not after it.
			//
			// The watchdog is the only record that this turn is owed an answer:
			// its failure envelope is already in `seen`, so nothing else will
			// ever post for it. Arming after the wait leaves the whole backoff
			// (up to 8s, the same budget shutdown allows) with the turn tracked
			// nowhere — a SIGTERM in that window drains `pendingRetries`, finds
			// `replayWatchdogs` empty, and exits having told the human nothing.
			//
			// Arming before the write matters for the opposite reason: writeInput
			// resolves only once the agent-server has answered and the envelope
			// has been persisted, and a fast turn can close inside that window.
			// Arming afterwards would leave a watchdog running against a turn
			// whose reply the human has already read, and fire a contradiction
			// into their chat five minutes later.
			//
			// Both are covered by arming here: the clock is generous enough
			// (REPLAY_ANSWER_TIMEOUT_MS) that folding the backoff into it cannot
			// make it fire on a turn that is merely slow.
			this.armReplayWatchdog(sessionId, gate, conversationId, dedupeKey, logId)
			try {
				await this.delay(backoffMs)
				await this.retryTurn?.(sessionId, payload)
			} catch (err) {
				// Nothing is coming: stand the watchdog down so the undeliverable
				// notice below is the only thing the human is told. Covers a
				// throwing backoff as well as a failed write — either way the
				// replay never happened, and leaving the clock running would add
				// a contradictory 'unanswered' notice on top of this one.
				this.disarmReplayWatchdog(sessionId)
				// The session may have been stopped or closed while we waited.
				// Nothing left to retry with, so say so rather than leaving the
				// human watching an empty thread.
				logger.error(
					`Interactive session ${sessionId} turn replay failed to reach the CLI: ${describeError(err)}`,
				)
				await this.postRetryNotice(
					sessionId,
					gate,
					conversationId,
					dedupeKey,
					'undeliverable',
					RETRY_UNDELIVERABLE_MESSAGE,
				)
			}
		})()

		this.pendingRetries.add(task)
		void task.finally(() => this.pendingRetries.delete(task))
	}

	/**
	 * A notice about a replay that never ran, posted outside postTurnMessage
	 * because the `result` envelope's own dedupe key is already spent — reusing
	 * it would let the unique index swallow the one message that keeps the
	 * human out of an empty thread.
	 */
	private async postRetryNotice(
		sessionId: string,
		gate: SessionGate,
		conversationId: string,
		dedupeKey: string,
		reason: 'undeliverable' | 'unanswered',
		content: string,
		pseudoToolCalls?: PseudoToolCallMetadata,
		emptyCompletion?: EmptyCompletionMetadata,
	): Promise<void> {
		try {
			// A thread session's notice belongs in its thread too. No turn-origin guess here: a
			// session with no thread posts the notice top-level, as before.
			const { sessionThreadRootId } = await resolveReplyThreadRootId(this.db, {
				sessionId,
				turnMessageId: null,
			})
			const created = await insertConversationMessage(this.db, {
				conversationId,
				workspaceId: gate.workspaceId,
				actorId: gate.actorId,
				threadRootId: sessionThreadRootId,
				content,
				metadata: {
					source: 'final_output',
					final_output: {
						dedupe_key: `${dedupeKey}-${reason}`,
						error_kind: 'transient',
						retry: reason,
						...(pseudoToolCalls ? { pseudo_tool_calls: pseudoToolCalls } : {}),
						...(emptyCompletion ? { is_error: true, empty_completion: emptyCompletion } : {}),
					},
				},
				sessionId,
			})
			if (!created) {
				// Suppressed by the unique index. Benign on a re-delivered log
				// line, but indistinguishable here from the notice going missing,
				// so leave a trace either way.
				logger.warn(
					`Interactive session ${sessionId} ${reason} notice was suppressed as a duplicate (dedupe_key ${dedupeKey}-${reason})`,
				)
			} else {
				this.turnFinished(sessionId, 'failed')
			}
		} catch (err) {
			logger.error(
				`Interactive session ${sessionId} could not report a failed turn replay: ${describeError(err)}`,
			)
		}
	}

	/**
	 * Start the clock on a replayed turn producing a `result` envelope.
	 *
	 * unref'd: this must never be the reason a process stays alive, and a
	 * shutdown that drops it loses nothing a restart would have kept anyway.
	 */
	private armReplayWatchdog(
		sessionId: string,
		gate: SessionGate,
		conversationId: string,
		dedupeKey: string,
		armedAfterLogId: number,
		unansweredMessage: string = RETRY_UNANSWERED_MESSAGE,
		pseudoToolCalls?: PseudoToolCallMetadata,
		emptyCompletion?: EmptyCompletionMetadata,
	): void {
		this.disarmReplayWatchdog(sessionId)
		const timer = setTimeout(() => {
			void this.fireReplayWatchdog(sessionId, `no result arrived within ${this.replyTimeoutMs}ms`)
		}, this.replyTimeoutMs)
		timer.unref?.()
		this.replayWatchdogs.set(sessionId, {
			timer,
			gate,
			conversationId,
			dedupeKey,
			armedAfterLogId,
			unansweredMessage,
			pseudoToolCalls,
			emptyCompletion,
		})
	}

	/**
	 * Report a replayed turn that never came back — now, rather than on the
	 * watchdog's own clock.
	 *
	 * Called both when that clock runs out and when something has made the
	 * answer impossible before it could: the session went away, or the process
	 * is exiting. In those two cases the timer would simply be discarded (it is
	 * unref'd and in-process) with the human's turn still unaccounted for. No-op
	 * when nothing is armed, so every caller can call it unconditionally.
	 */
	private async fireReplayWatchdog(sessionId: string, why: string): Promise<void> {
		const watchdog = this.replayWatchdogs.get(sessionId)
		if (!watchdog) return
		this.disarmReplayWatchdog(sessionId)
		logger.error(
			`Interactive session ${sessionId} replayed a turn but saw no result; reporting it because ${why}`,
		)
		await this.postRetryNotice(
			sessionId,
			watchdog.gate,
			watchdog.conversationId,
			watchdog.dedupeKey,
			'unanswered',
			watchdog.unansweredMessage,
			watchdog.pseudoToolCalls,
			watchdog.emptyCompletion,
		)
	}

	private disarmReplayWatchdog(sessionId: string): void {
		const watchdog = this.replayWatchdogs.get(sessionId)
		if (!watchdog) return
		clearTimeout(watchdog.timer)
		this.replayWatchdogs.delete(sessionId)
	}

	/**
	 * Waits for every in-flight turn replay to settle. Never throws, because
	 * each replay already handles its own failure.
	 *
	 * Waiting ONLY — it reports nothing. A replay still armed when this returns
	 * is a turn that may yet answer on its own clock, and the callers that use
	 * this as a barrier (tests, and the first half of shutdown) must be able to
	 * do so without a notice being posted into someone's chat as a side effect.
	 * `settleForShutdown` is the one place that turns an outstanding replay into
	 * a message, because only there is the answer known to be impossible.
	 *
	 * Bounded: a replay that finishes can start no new one, but log ingest is
	 * still running during a shutdown and could keep adding them, and an exit
	 * that waits forever is worse than one that drops a retry.
	 */
	async settlePendingRetries(timeoutMs = SETTLE_RETRIES_TIMEOUT_MS): Promise<void> {
		const deadline = Date.now() + timeoutMs
		while (this.pendingRetries.size > 0) {
			const remaining = deadline - Date.now()
			if (remaining <= 0) break
			// Raced against the deadline, not merely checked between iterations:
			// Promise.allSettled has no timeout of its own, so one replay whose
			// write hangs (writeInput's fetch to an agent-server carries no
			// AbortSignal) would make this — and the process exit that awaits it —
			// wait forever, leaving SIGKILL as the only way out.
			await Promise.race([
				Promise.allSettled([...this.pendingRetries]),
				new Promise<void>((resolve) => {
					setTimeout(resolve, remaining).unref?.()
				}),
			])
		}
		if (this.pendingRetries.size > 0) {
			logger.warn(
				`Gave up waiting for ${this.pendingRetries.size} in-flight turn replay(s) after ${timeoutMs}ms`,
			)
		}
	}

	/**
	 * Shutdown's entry point: wait for in-flight replays, then account for any
	 * turn still owed an answer.
	 *
	 * An armed watchdog is an unref'd timer holding nothing but a human's
	 * unanswered turn: exiting drops it silently, and the failing envelope is
	 * already in `seen`, so nothing would ever post for it. Report them
	 * instead. A session that survives the restart and answers afterwards makes
	 * this notice redundant, which is the better of the two mistakes.
	 *
	 * Split from settlePendingRetries so that using that as a barrier cannot
	 * post a notice about a replay that is merely still running.
	 */
	async settleForShutdown(timeoutMs = SETTLE_RETRIES_TIMEOUT_MS): Promise<void> {
		// The budget is split rather than shared: waiting is allowed to consume
		// its share and no more, because the reporting that follows is the part
		// that actually keeps a human out of an empty thread. A shared deadline
		// let the wait eat all of it and left reporting no time to write.
		const reportMs = Math.max(1, Math.round(timeoutMs / 4))
		await this.settlePendingRetries(timeoutMs - reportMs)
		// Bounded like the wait above, and for the same reason: these are DB
		// writes with no AbortSignal, so a hung connection here would hold the
		// exit open just as surely as a hung stdin write would.
		await Promise.race([
			Promise.allSettled(
				[...this.replayWatchdogs.keys()].map((id) =>
					this.fireReplayWatchdog(id, 'the server is shutting down'),
				),
			),
			new Promise<void>((resolve) => {
				setTimeout(resolve, reportMs).unref?.()
			}),
		])
	}

	/**
	 * The user-turn envelope that opened the turn now failing, ready to write
	 * back to the CLI's stdin verbatim.
	 *
	 * Walks stdout backwards for a `user` envelope whose `message.content` is a
	 * string. That shape is the discriminator: writeInput always writes a
	 * string, while the `user` envelopes the CLI itself emits mid-turn carry an
	 * ARRAY of tool_result blocks. Replaying one of those would feed the model
	 * a tool result with no matching tool call.
	 */
	private async recoverTurnPayload(
		sessionId: string,
		logId: number,
	): Promise<StreamJsonUserMessage | null> {
		const rows = await this.db
			.select({ content: sessionLogs.content })
			.from(sessionLogs)
			.where(
				and(
					eq(sessionLogs.sessionId, sessionId),
					lte(sessionLogs.id, logId),
					eq(sessionLogs.stream, 'stdout'),
				),
			)
			.orderBy(desc(sessionLogs.id))
			.limit(RECOVERY_SCAN_LIMIT)

		for (const row of rows) {
			const lines = splitRowLines(row.content)
			for (let i = lines.length - 1; i >= 0; i--) {
				let parsed: unknown
				try {
					parsed = JSON.parse((lines[i] ?? '').trim())
				} catch {
					continue
				}
				if (!parsed || typeof parsed !== 'object') continue
				const obj = parsed as Record<string, unknown>
				if (obj.type !== 'user') continue
				const message = obj.message as { role?: unknown; content?: unknown } | undefined
				if (!message || typeof message.content !== 'string') continue
				return { type: 'user', message: { role: 'user', content: message.content } }
			}
		}
		return null
	}

	/**
	 * Only conclusive lookups are cached. A missing row, or an interactive
	 * session whose conversationId has not been written yet, is a transient
	 * state — caching it would drop every subsequent final output for that
	 * session for the life of the process, with the cache entry never revisited
	 * (forgetSession is the only eviction). Re-querying costs one indexed read
	 * per result line in the rare unresolved case.
	 */
	private async loadGate(sessionId: string): Promise<SessionGate | null> {
		const cached = this.gates.get(sessionId)
		if (cached !== undefined) return cached

		const [row] = await this.db
			.select({
				interactive: sessions.interactive,
				conversationId: sessions.conversationId,
				actorId: sessions.actorId,
				workspaceId: sessions.workspaceId,
				config: sessions.config,
			})
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)

		if (!row) {
			logger.warn(
				`Interactive turn finalizer found no session row for ${sessionId}; not caching the miss`,
			)
			return null
		}

		const config = row.config as Record<string, unknown> | null
		const gate: SessionGate = {
			interactive: row.interactive,
			conversationId: row.conversationId,
			actorId: row.actorId,
			workspaceId: row.workspaceId,
			llmRoute: typeof config?.llm_route === 'string' ? config.llm_route : '',
			stopOnResult: config?.stop_on_result === true,
			awaiting: Boolean(config?.awaiting),
		}
		// Uncached: a helper's `awaiting` flips with every question and answer.
		if (gate.interactive && (!gate.conversationId || gate.stopOnResult)) return gate
		this.gates.set(sessionId, gate)
		return gate
	}

	/**
	 * Read the turn that is now closing, from a blank `result` envelope, and say
	 * whether the human was answered.
	 *
	 * Walks this session's stdout backwards from the `result` line, stopping at
	 * the turn boundary (the previous `result`, or the user turn envelope that
	 * opened this one) so it can never surface something the agent said in an
	 * earlier turn — which would re-post a reply the human already read. A call
	 * to AskUserQuestion or to the post_conversation_message MCP tool is also a
	 * boundary: both put a message on the human's screen, so anything said
	 * before one of them has already been read. See classifyTurnLine for why.
	 *
	 * Concludes one of:
	 *  - `text`: the agent's last spoken text, with no tool call after it. The
	 *    envelope blanked, but the reply is right there (a trailing thinking
	 *    block is the usual cause), so it is recovered and tagged.
	 *  - `replied`: the agent answered through a chat tool and closed silently,
	 *    the commonest way a turn legitimately ends blank.
	 *  - `empty`: nothing the human can read. Either no model output at all, or
	 *    output that a tool call followed — narration like "Almost there…" ahead
	 *    of a tool is not an answer, and the model was owed a reply to the tool's
	 *    result which came back empty. Also when a chat tool was called earlier
	 *    but other tools ran after it, since the turn then went on past the post.
	 *  - `unknown`: the scan ran out of rows before reaching a boundary, so
	 *    nothing can be said. Treated like `replied`: a missed retry is the same
	 *    silence we had before, a wrong one re-runs a turn that was fine.
	 *
	 * Rows are split into lines before classifying. A session_logs row is one
	 * envelope on the agent-server path but a raw Docker chunk on the local one
	 * (session-manager writes `chunk.data` verbatim), and classifyTurnLine parses
	 * a whole line — so a packed chunk would classify as 'other', which both loses
	 * the reply AND fails to detect a boundary buried in it. Failing to detect a
	 * boundary is the dangerous half: the scan walks into the previous turn and
	 * re-posts a reply the human already read.
	 */
	private async assessBlankTurn(
		sessionId: string,
		logId: number,
		resultRaw: string,
	): Promise<BlankTurn> {
		const rows = await this.db
			.select({ id: sessionLogs.id, content: sessionLogs.content })
			.from(sessionLogs)
			.where(
				and(
					eq(sessionLogs.sessionId, sessionId),
					// Inclusive: the reply usually shares its chunk with the blank
					// result that triggered this scan, so excluding that row would
					// skip the single most likely place the lost text is sitting.
					lte(sessionLogs.id, logId),
					eq(sessionLogs.stream, 'stdout'),
				),
			)
			.orderBy(desc(sessionLogs.id))
			.limit(RECOVERY_SCAN_LIMIT)

		let sawWorkTool = false
		for (const row of rows) {
			let lines = splitRowLines(row.content)

			if (row.id === logId) {
				// Read only what precedes the triggering result line: anything
				// after it in the same chunk belongs to the NEXT turn. If it is
				// not found the line was completed from a partial carried out of
				// an earlier chunk, so skip the row rather than risk reading
				// forward across the boundary.
				const at = lines.findIndex((line) => line.trim() === resultRaw)
				lines = at === -1 ? [] : lines.slice(0, at)
			}

			for (let i = lines.length - 1; i >= 0; i--) {
				const line = classifyTurnLine(lines[i] ?? '')
				switch (line.kind) {
					case 'turn_start':
						return { kind: 'empty' }
					case 'reply_tool':
						return sawWorkTool ? { kind: 'empty' } : { kind: 'replied' }
					case 'work_tool':
						sawWorkTool = true
						break
					case 'assistant_text':
						return sawWorkTool ? { kind: 'empty' } : { kind: 'text', text: line.text.trim() }
				}
			}
		}
		// Fewer rows than the limit means the whole log was read: this is the
		// session's first turn, which has no tagged opening envelope to stop on.
		return rows.length < RECOVERY_SCAN_LIMIT ? { kind: 'empty' } : { kind: 'unknown' }
	}

	/** The chat message whose turn produced this output; see resolveTurnMessageId. */
	private resolveTurnMessageId(sessionId: string, logId: number): Promise<number | null> {
		return resolveTurnMessageId(this.db, sessionId, logId)
	}

	private rememberRetry(retryKey: string, count: number): void {
		if (!this.retryCounts.has(retryKey) && this.retryCounts.size >= MAX_RETRY_KEYS) {
			const oldest = this.retryCounts.keys().next().value
			if (oldest !== undefined) this.retryCounts.delete(oldest)
		}
		this.retryCounts.set(retryKey, count)
	}

	private rememberKey(dedupeKey: string): void {
		if (this.seen.size >= MAX_SEEN_KEYS) {
			const oldest = this.seen.values().next().value
			if (oldest !== undefined) this.seen.delete(oldest)
		}
		this.seen.add(dedupeKey)
	}
}
