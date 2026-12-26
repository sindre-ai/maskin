import type { Database } from '@maskin/db'
import type { InvokeTool, VoiceRealtimeTool } from '@maskin/mcp'
import WebSocket from 'ws'
import { logger } from '../lib/logger'
import { captureVoiceException } from '../lib/sentry-voice'
import { voiceCallState } from './voice-call-state'
import type { DelegateModel } from './voice-delegate'
import { VOICE_GREETING_INSTRUCTION } from './voice-instructions'
import {
	VOICE_WAIT_FOR_USER_TOOL,
	type VoiceServerMessage,
	createVoiceChannel,
} from './voice-session-channel'
import { endVoiceSession } from './voice-session-lifecycle'
import type { VoiceSessionRow } from './voice-transcript'

/**
 * Server half of a voice call's live connection (OpenAI Realtime GA, "unified
 * interface"). The browser keeps the audio path (WebRTC to OpenAI) but never
 * holds a credential: it hands its SDP offer to our authenticated route, which
 * posts it to POST /v1/realtime/calls with the operator key, then attaches a
 * server-side WebSocket to the new call (wss://.../v1/realtime?call_id=...)
 * with the same key. Tool calls, transcript lines and turn telemetry all run
 * over that socket, through the channel logic in
 * (services/voice-session-channel.ts). Tool calls run as the agent with the
 * call's workspace. Only risky tools (sends, deletes, access or credential changes,
 * starting work, tools of attached servers) are held until the person says yes out
 * loud (services/voice-write-gate.ts, isRiskyTool); ordinary workspace writes run at
 * once. There is no tool allow-list, attention cap, mentions refusal or bet refusal.
 */

export const VOICE_REALTIME_MODEL = 'gpt-realtime-2.1'
/** The voice used when MASKIN_VOICE_REALTIME_VOICE is unset or not one the vendor documents. */
export const VOICE_REALTIME_VOICE = 'verse'
/** The voices OpenAI documents for realtime sessions. A voice is fixed once the model has spoken in a call. */
export const VOICE_REALTIME_VOICES = [
	'alloy',
	'ash',
	'ballad',
	'coral',
	'echo',
	'sage',
	'shimmer',
	'verse',
	'marin',
	'cedar',
] as const

/** MASKIN_VOICE_REALTIME_VOICE picks the agent's voice for new calls; anything not documented falls back to the default. */
export function resolveRealtimeVoice(env: NodeJS.ProcessEnv = process.env): string {
	const wanted = env.MASKIN_VOICE_REALTIME_VOICE?.trim().toLowerCase()
	if (!wanted) return VOICE_REALTIME_VOICE
	if ((VOICE_REALTIME_VOICES as readonly string[]).includes(wanted)) return wanted
	logger.warn('MASKIN_VOICE_REALTIME_VOICE is not a documented voice; using the default', {
		wanted,
		default_voice: VOICE_REALTIME_VOICE,
	})
	return VOICE_REALTIME_VOICE
}
export type VoiceGreetingMode = 'off' | 'on'

let warnedGreeting = false

/** MASKIN_VOICE_GREETING: 'on' makes the agent speak first on a new call. Default off (the app plays a chime and the person speaks first). */
export function resolveVoiceGreeting(env: NodeJS.ProcessEnv = process.env): VoiceGreetingMode {
	const wanted = env.MASKIN_VOICE_GREETING?.trim().toLowerCase()
	if (!wanted || wanted === 'off') return 'off'
	if (wanted === 'on') return 'on'
	if (!warnedGreeting) {
		warnedGreeting = true
		logger.warn('MASKIN_VOICE_GREETING must be on or off; using off', { wanted })
	}
	return 'off'
}

export const VOICE_VAD_EAGERNESS_VALUES = ['low', 'medium', 'high', 'auto'] as const
export type VoiceVadEagerness = (typeof VOICE_VAD_EAGERNESS_VALUES)[number]

/** MASKIN_VOICE_VAD_EAGERNESS: how soon the model takes the turn once the person pauses. Default medium. */
export function resolveVadEagerness(env: NodeJS.ProcessEnv = process.env): VoiceVadEagerness {
	const wanted = env.MASKIN_VOICE_VAD_EAGERNESS?.trim().toLowerCase()
	if (!wanted) return 'medium'
	if ((VOICE_VAD_EAGERNESS_VALUES as readonly string[]).includes(wanted)) {
		return wanted as VoiceVadEagerness
	}
	logger.warn('MASKIN_VOICE_VAD_EAGERNESS is not low, medium, high or auto; using medium', {
		wanted,
	})
	return 'medium'
}

export const VOICE_REASONING_EFFORT_VALUES = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const
export type VoiceReasoningEffort = (typeof VOICE_REASONING_EFFORT_VALUES)[number]

/** MASKIN_VOICE_REASONING_EFFORT: the model's thinking effort per turn; 'off' (null) leaves the field out. Default low. */
export function resolveReasoningEffort(
	env: NodeJS.ProcessEnv = process.env,
): VoiceReasoningEffort | null {
	const wanted = env.MASKIN_VOICE_REASONING_EFFORT?.trim().toLowerCase()
	if (!wanted) return 'low'
	if (wanted === 'off') return null
	if ((VOICE_REASONING_EFFORT_VALUES as readonly string[]).includes(wanted)) {
		return wanted as VoiceReasoningEffort
	}
	logger.warn('MASKIN_VOICE_REASONING_EFFORT is not a documented level; using low', { wanted })
	return 'low'
}

/**
 * Set once OpenAI has rejected the reasoning field, for the life of the process, so later calls
 * leave it out at once instead of paying a failed request and a retry each time.
 */
let reasoningRejected = false

/** Test hook: forget that the vendor rejected the reasoning field. */
export function resetReasoningRejection(): void {
	reasoningRejected = false
}

/** How long the server socket may stay connecting before the call runs without tools. */
export const VOICE_CONTROL_CONNECT_TIMEOUT_MS = 5000
/** How long a call stays quiet after the agent finished before it checks in once. */
export const VOICE_IDLE_NUDGE_MS = 25_000
/** Check-ins one call may make in total. */
export const VOICE_IDLE_NUDGE_MAX = 3
export const VOICE_IDLE_NUDGE_INSTRUCTION =
	'The person has been silent for a while. Check in once with a very short, natural line. Do not repeat yourself if they stay quiet.'

/** Stored on voice_sessions.vendor_session_id while an offer is in flight, so only one offer is ever accepted. */
export const VOICE_OFFER_CLAIM = 'offer-in-flight'

/** How often an open server socket is pinged, so an idle proxy does not reap it mid-call. */
export const VOICE_SOCKET_PING_MS = 20_000
/** Waits before each re-open of a dropped server socket; its length is the number of attempts. */
export const VOICE_SOCKET_RECONNECT_DELAYS_MS = [250, 1000]
/** How many drops one call survives. A socket that keeps dropping is not worth holding the call open for. */
export const VOICE_SOCKET_MAX_RECONNECTS = 5

const DEFAULT_CALLS_URL = 'https://api.openai.com/v1/realtime/calls'

/** MASKIN_VOICE_OPENAI_REALTIME_URL, when set, replaces the calls endpoint (used to point at a fake in tests and staging). */
export function realtimeCallsUrl(env: NodeJS.ProcessEnv = process.env): string {
	return env.MASKIN_VOICE_OPENAI_REALTIME_URL?.trim() || DEFAULT_CALLS_URL
}

/** https://host/v1/realtime/calls → wss://host/v1/realtime?call_id=... */
export function realtimeSocketUrl(callId: string, callsUrl: string = realtimeCallsUrl()): string {
	const url = new URL(callsUrl)
	url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
	url.pathname = url.pathname.replace(/\/calls\/?$/, '')
	url.search = `?call_id=${encodeURIComponent(callId)}`
	return url.toString()
}

// ── Create the call ──────────────────────────────────────────────────

export interface CreateRealtimeCallInput {
	apiKey: string
	callsUrl: string
	offerSdp: string
	instructions: string
	voice: string
	model: string
	tools: VoiceRealtimeTool[]
	/** Names the caller is likely to say (caller, agent, workspace); sent to the transcription as keywords. */
	transcriptionNames?: string[]
	/** near_field for headsets and phones, far_field for a laptop mic. Absent means far_field. */
	noiseReduction?: 'near_field' | 'far_field'
}

/** The block the call falls back to when OpenAI rejects the richer transcription settings. */
export const VOICE_LEGACY_TRANSCRIPTION = { model: 'gpt-transcribe' }

const TRANSCRIPTION_KEYWORDS_MAX = 20
const TRANSCRIPTION_KEYWORD_MAX_CHARS = 60

/**
 * The input-transcription block of the call's session. Danish and English go in as expected
 * languages, a hint and not a lock, so a sentence that mixes them is not forced into one.
 * Names go in as keywords. OpenAI rejects a session that holds a field it does not know, so
 * this is the one place the block is built (createRealtimeCall retries on the legacy block).
 */
export function buildTranscriptionConfig(names: readonly string[] = []) {
	const keywords = [
		...new Set(
			names
				// OpenAI rejects a keyword with <, > or a line break.
				.map((n) => n.replace(/[<>\r\n]+/g, ' ').trim())
				.filter((n) => n.length > 0 && n.length <= TRANSCRIPTION_KEYWORD_MAX_CHARS),
		),
	].slice(0, TRANSCRIPTION_KEYWORDS_MAX)
	return {
		model: 'gpt-live-transcribe',
		languages: ['da', 'en'],
		prompt:
			'A call between a Danish-speaking team member and their AI agent about their work. They speak Danish and English and often mix the two in one sentence. Write each word in the language it was spoken in.',
		...(keywords.length > 0 ? { keywords } : {}),
	}
}

export type CreateRealtimeCallOutcome =
	| { kind: 'ok'; callId: string; answerSdp: string }
	| { kind: 'rate_limited'; retryAfterSeconds: number; vendorBody?: string }
	/** A 429 whose body says the account is out of quota or billing, not that it is going too fast. */
	| { kind: 'quota_exhausted'; vendorBody: string }
	| { kind: 'error'; status: number; body: string }

/** Test seam: contract tests drive every branch without reaching OpenAI. */
export type CreateRealtimeCallFn = (
	input: CreateRealtimeCallInput,
) => Promise<CreateRealtimeCallOutcome>

/**
 * OpenAI sends insufficient_quota (or billing_hard_limit_reached) on a 429 that waiting will not fix.
 * A bare "billing" match is too wide: plain free-tier rate limits link to the billing page.
 */
export function isQuotaBody(body: string): boolean {
	return /insufficient_quota|exceeded your current quota|billing_hard_limit/i.test(body)
}

async function defaultCreateRealtimeCall(
	input: CreateRealtimeCallInput,
): Promise<CreateRealtimeCallOutcome> {
	let reasoning = reasoningRejected ? null : resolveReasoningEffort()
	let outcome = await postRealtimeCall(
		input,
		buildTranscriptionConfig(input.transcriptionNames),
		reasoning,
	)
	// The reasoning field could not be checked against the live API, so a 400 that names it is
	// retried once without it.
	if (
		reasoning &&
		outcome.kind === 'error' &&
		outcome.status === 400 &&
		/reasoning/i.test(outcome.body)
	) {
		logger.warn('Voice vendor rejected the reasoning setting; retrying without it', {
			vendor_body: outcome.body.slice(0, 500),
		})
		reasoning = null
		reasoningRejected = true
		outcome = await postRealtimeCall(
			input,
			buildTranscriptionConfig(input.transcriptionNames),
			reasoning,
		)
	}
	// A wrong transcription field would fail every call, and only a real call can prove the
	// block right. So a 400 that names transcription is retried once on the old block.
	if (outcome.kind === 'error' && outcome.status === 400 && /transcri/i.test(outcome.body)) {
		logger.warn('Voice vendor rejected the transcription settings; retrying with the old block', {
			vendor_body: outcome.body.slice(0, 500),
		})
		return postRealtimeCall(input, VOICE_LEGACY_TRANSCRIPTION, reasoning)
	}
	return outcome
}

async function postRealtimeCall(
	input: CreateRealtimeCallInput,
	transcription: Record<string, unknown>,
	reasoning: VoiceReasoningEffort | null = null,
): Promise<CreateRealtimeCallOutcome> {
	const session = {
		type: 'realtime',
		model: input.model,
		instructions: input.instructions,
		audio: {
			input: {
				// Without this the session never emits user-turn transcripts, so
				// there is nothing to persist for the user's side of the call.
				// gpt-transcribe, not whisper-1: whisper-1 invents phrases ("Thank you
				// for watching") on near-silence, and each one was saved as a message
				// the user never said.
				transcription,
				// Filters the mic audio before voice detection and the model see it, so
				// room noise stops registering as speech. far_field suits laptop mics;
				// near_field is for headsets and phones (the browser says which).
				noise_reduction: { type: input.noiseReduction ?? 'far_field' },
				// The API default (server_vad, 0.5 threshold, 200ms of silence) cut a new
				// turn, and so a new chat message, at every short pause. semantic_vad
				// judges whether the sentence is finished; eagerness is how soon it takes
				// the turn ('low' waited too long and felt sluggish).
				turn_detection: { type: 'semantic_vad', eagerness: resolveVadEagerness() },
			},
			output: { voice: input.voice },
		},
		// Every MCP tool chat has, read from the server (see createVoiceToolkit).
		tools: input.tools,
		tool_choice: 'auto',
		...(reasoning ? { reasoning: { effort: reasoning } } : {}),
	}
	const form = new FormData()
	form.set('sdp', input.offerSdp)
	form.set('session', JSON.stringify(session))

	let res: Response
	try {
		res = await fetch(input.callsUrl, {
			method: 'POST',
			headers: { Authorization: `Bearer ${input.apiKey}` },
			body: form,
		})
	} catch (err) {
		return { kind: 'error', status: 502, body: err instanceof Error ? err.message : String(err) }
	}
	if (res.status === 429) {
		const vendorBody = await res.text().catch(() => '')
		if (isQuotaBody(vendorBody)) return { kind: 'quota_exhausted', vendorBody }
		const parsed = Number.parseInt(res.headers.get('retry-after') ?? '', 10)
		return {
			kind: 'rate_limited',
			retryAfterSeconds: Number.isFinite(parsed) && parsed > 0 ? parsed : 30,
			vendorBody,
		}
	}
	if (!res.ok) {
		return { kind: 'error', status: res.status, body: await res.text().catch(() => '') }
	}
	// The call id is only in the Location header (/v1/realtime/calls/rtc_...).
	const callId = res.headers.get('location')?.split('/').filter(Boolean).pop()
	const answerSdp = await res.text().catch(() => '')
	if (!callId || !answerSdp) {
		return { kind: 'error', status: 502, body: 'Realtime response missing Location or SDP answer' }
	}
	return { kind: 'ok', callId, answerSdp }
}

let createRealtimeCallFn: CreateRealtimeCallFn = defaultCreateRealtimeCall

export function setCreateRealtimeCallFn(fn: CreateRealtimeCallFn | null): void {
	createRealtimeCallFn = fn ?? defaultCreateRealtimeCall
}

export function createRealtimeCall(
	input: CreateRealtimeCallInput,
): Promise<CreateRealtimeCallOutcome> {
	return createRealtimeCallFn(input)
}

// ── Server socket ────────────────────────────────────────────────────

export interface RealtimeSocket {
	send(data: string): void
	close(): void
	/** Optional keepalive; sockets without it (test fakes) are simply not pinged. */
	ping?(): void
}

export interface RealtimeSocketHandlers {
	onOpen(): void
	onMessage(data: string): void
	onClose(): void
	onError(err: Error): void
}

export type OpenRealtimeSocketFn = (
	url: string,
	apiKey: string,
	handlers: RealtimeSocketHandlers,
) => RealtimeSocket

const defaultOpenSocket: OpenRealtimeSocketFn = (url, apiKey, handlers) => {
	const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` } })
	ws.on('open', handlers.onOpen)
	ws.on('message', (data: unknown, isBinary: boolean) => {
		if (!isBinary) handlers.onMessage(String(data))
	})
	ws.on('close', handlers.onClose)
	ws.on('error', (err: Error) => handlers.onError(err))
	return {
		send: (data) => ws.send(data),
		close: () => ws.close(),
		ping: () => ws.ping(),
	}
}

let openSocketFn: OpenRealtimeSocketFn = defaultOpenSocket

export function setOpenRealtimeSocketFn(fn: OpenRealtimeSocketFn | null): void {
	openSocketFn = fn ?? defaultOpenSocket
}

// ── Live connections ─────────────────────────────────────────────────

// In-process, like the live counters: a call's socket lives in the one server
// process that accepted its offer.
const liveCalls = new Map<string, { close: () => void }>()

/** Ids of the calls whose server socket this process holds. A call held by another copy of the app is not in it. */
export function heldVoiceCallIds(): string[] {
	return [...liveCalls.keys()]
}

/** Tears down the server side of a call's connection and hangs the call up at OpenAI. Failures are logged, never thrown. */
export async function closeVoiceCall(session: {
	voiceSessionId: string
	vendorSessionId: string | null
}): Promise<void> {
	const live = liveCalls.get(session.voiceSessionId)
	liveCalls.delete(session.voiceSessionId)
	live?.close()
	const callId = session.vendorSessionId
	if (!callId || callId === VOICE_OFFER_CLAIM) return
	try {
		const res = await fetch(`${realtimeCallsUrl()}/${encodeURIComponent(callId)}/hangup`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${process.env.MASKIN_VOICE_OPENAI_API_KEY ?? ''}` },
		})
		// A call the browser already closed answers 4xx; that is the expected race.
		if (!res.ok) {
			logger.debug('Voice vendor call hangup not accepted', {
				voice_session_id: session.voiceSessionId,
				status: res.status,
			})
		}
	} catch (err) {
		logger.warn('Voice vendor call hangup failed', {
			voice_session_id: session.voiceSessionId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

// ── Attach ───────────────────────────────────────────────────────────

export interface AttachVoiceCallInput {
	db: Database
	session: VoiceSessionRow
	agentName: string
	invokeTool: InvokeTool
	/** Tools that only read; every other tool waits for the person's yes. */
	readOnlyTools: ReadonlySet<string>
	/** Releases what the call's tools hold open (connections to the agent's MCP servers). */
	dispose?: () => Promise<void> | void
	/** What ask_workspace runs with (all tools and the text model); absent in full tool mode. */
	delegate?: { tools: VoiceRealtimeTool[]; model: DelegateModel }
	callId: string
	apiKey: string
	callsUrl?: string
	connectTimeoutMs?: number
	openSocket?: OpenRealtimeSocketFn
	now?: () => number
}

const normalizeSpeech = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]/gu, '')
		.replace(/\s+/g, ' ')
		.trim()

/** True when one line is the other, or the start of it: a cut-off line and its retake. */
export function sameSpeech(a: string, b: string): boolean {
	const x = normalizeSpeech(a)
	const y = normalizeSpeech(b)
	if (!x || !y) return false
	return x === y || y.startsWith(x) || x.startsWith(y)
}

interface RealtimeEvent {
	type?: string
	call_id?: string
	item_id?: string
	name?: string
	arguments?: string
	transcript?: string
	response_id?: string
	response?: { id?: string; status?: string; output?: Array<{ type?: string }> }
	error?: { code?: string; message?: string }
}

/**
 * Opens the server socket on a freshly created call and wires it to the voice
 * channel. Resolves true once the socket is open (tools available), false if
 * it did not open within the timeout or failed: the caller then tells the
 * browser, which answers every tool call with "tools are unavailable" so the
 * agent says so instead of waiting on a call nobody runs. Once open, a socket
 * that drops ends the call (and hangs it up at OpenAI) rather than leaving the
 * model waiting on tool results that can no longer arrive; before giving up
 * it re-opens the socket (the person's audio runs on a separate WebRTC
 * connection and is usually fine), keeping the call's gate, pending holds and
 * counters, which belong to the call and not to the socket.
 */
export function attachVoiceCall(input: AttachVoiceCallInput): Promise<boolean> {
	const { db, session } = input
	const now = input.now ?? Date.now
	const openSocket = input.openSocket ?? openSocketFn
	const url = realtimeSocketUrl(input.callId, input.callsUrl)

	let disposed = false
	// Ends any ask_workspace request still running when the call ends.
	const callEnded = new AbortController()
	const dispose = () => {
		if (disposed) return
		disposed = true
		callEnded.abort('aborted')
		Promise.resolve(input.dispose?.()).catch(() => {})
	}

	let socket: RealtimeSocket | null = null
	let opened = false
	let closedByUs = false
	let ended = false
	let reconnectsUsed = 0
	// Bumped per socket so late events from a replaced socket are ignored.
	let generation = 0
	let pingTimer: ReturnType<typeof setInterval> | null = null
	// Events for the model produced while the socket is down (tool results);
	// delivered once it is back, dropped if the call ends instead.
	const outbox: string[] = []
	// Tool calls received and not yet answered. Parallel calls in one response
	// each get their own output.
	let pendingCalls = 0
	// True once the response that asked for the tools has finished (response.done).
	// The model is only asked to speak when that has happened AND every call is
	// answered: tools finish in milliseconds, so answering the first call used to
	// fire response.create while the model was still streaming the rest of its
	// calls, which OpenAI rejects (conversation_already_has_active_response) and
	// leaves the model answering from a partial set of results.
	let toolResponseDone = false
	let turnIndex = 0
	let userSpeechStartedAt: number | null = null
	let userAudioMs = 0
	let agentResponseStartedAt: number | null = null
	let bargeIn = false
	// True while the tool calls of the current turn are all wait_for_user: the model stays silent.
	let turnNeedsReply = false
	let idleTimer: ReturnType<typeof setTimeout> | null = null
	// One check-in per silence period; set again when the person speaks.
	let nudgeAllowed = true
	let nudgesSent = 0

	function clearIdleTimer() {
		if (idleTimer) clearTimeout(idleTimer)
		idleTimer = null
	}

	function armIdleTimer() {
		clearIdleTimer()
		if (!nudgeAllowed || nudgesSent >= VOICE_IDLE_NUDGE_MAX || ended || closedByUs) return
		idleTimer = setTimeout(() => {
			idleTimer = null
			const busy =
				!socket ||
				ended ||
				closedByUs ||
				userSpeechStartedAt !== null ||
				agentResponseStartedAt !== null ||
				pendingCalls > 0 ||
				toolResponseDone ||
				voiceCallState(session.id).pendingHold?.() != null
			if (busy || !nudgeAllowed || nudgesSent >= VOICE_IDLE_NUDGE_MAX) return
			nudgeAllowed = false
			nudgesSent += 1
			sendToModel({
				type: 'conversation.item.create',
				item: {
					type: 'message',
					role: 'system',
					content: [{ type: 'input_text', text: VOICE_IDLE_NUDGE_INSTRUCTION }],
				},
			})
			sendToModel({ type: 'response.create' })
		}, VOICE_IDLE_NUDGE_MS)
		idleTimer.unref?.()
	}

	function sendToModel(event: unknown) {
		if (!socket) {
			if (opened && !ended && outbox.length < 50) outbox.push(JSON.stringify(event))
			return
		}
		try {
			socket.send(JSON.stringify(event))
		} catch (err) {
			logger.warn('Voice server socket send failed', {
				voice_session_id: session.id,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}

	function onChannelMessage(message: VoiceServerMessage) {
		if (message.type === 'tool_result') {
			pendingCalls = Math.max(0, pendingCalls - 1)
			sendToModel(message.event)
			askModelToSpeakIfReady()
		}
	}

	// What the agent said, held until its response is over. A response that also asks for a tool
	// is a heads-up ("Let me pull that up") before the real answer, which is noise in the chat; a
	// response cut off by the caller speaking over it is a half sentence, and the next answer
	// usually says the same thing again. Neither is written as a message of its own.
	const heldSpeech = new Map<string, string[]>()
	let heldCutOff: string | null = null
	let lastAgentLine: string | null = null

	function postAgentLine(text: string) {
		lastAgentLine = text
		feed({ type: 'transcript', role: 'assistant', text })
	}

	function postCutOff() {
		if (heldCutOff === null) return
		const text = heldCutOff
		heldCutOff = null
		postAgentLine(text)
	}

	function noteAgentSpeech(text: string) {
		if (heldCutOff !== null) {
			// The cut-off half sentence is dropped when this line carries on from it or repeats it.
			if (sameSpeech(heldCutOff, text)) heldCutOff = null
			else postCutOff()
		}
		if (lastAgentLine !== null && normalizeSpeech(lastAgentLine) === normalizeSpeech(text)) return
		postAgentLine(text)
	}

	function settleResponseSpeech(responseId: string, status: string | undefined, toolTurn: boolean) {
		const lines = [...(heldSpeech.get(responseId) ?? [])]
		heldSpeech.delete(responseId)
		if (lines.length === 0) return
		const text = lines.join(' ')
		if (toolTurn) {
			logger.info('Voice heads-up before a tool call kept out of the chat', {
				voice_session_id: session.id,
				chars: text.length,
			})
			return
		}
		if (status === 'cancelled' || status === 'incomplete') {
			postCutOff()
			heldCutOff = text
			return
		}
		noteAgentSpeech(text)
	}

	function askModelToSpeakIfReady() {
		if (!toolResponseDone || pendingCalls > 0) return
		toolResponseDone = false
		// A turn made only of wait_for_user calls ends quietly.
		if (!turnNeedsReply) {
			armIdleTimer()
			return
		}
		turnNeedsReply = false
		sendToModel({ type: 'response.create' })
	}

	const channel = createVoiceChannel({
		db,
		session,
		agentName: input.agentName,
		invokeTool: input.invokeTool,
		isReadOnlyTool: (name) => input.readOnlyTools.has(name),
		delegate: input.delegate && { ...input.delegate, signal: callEnded.signal },
		send: onChannelMessage,
		now,
	})

	function feed(frame: unknown) {
		channel.onMessage(JSON.stringify(frame)).catch((err) =>
			logger.error('Voice channel message failed', {
				voice_session_id: session.id,
				error: String(err),
			}),
		)
	}

	function handleEvent(evt: RealtimeEvent) {
		switch (evt.type) {
			case 'response.function_call_arguments.done':
				if (!evt.call_id || !evt.name) return
				pendingCalls += 1
				clearIdleTimer()
				if (evt.name !== VOICE_WAIT_FOR_USER_TOOL) turnNeedsReply = true
				feed({
					type: 'tool_call',
					call_id: evt.call_id,
					name: evt.name,
					arguments: evt.arguments ?? '{}',
				})
				return
			case 'conversation.item.input_audio_transcription.completed': {
				const text = evt.transcript?.trim()
				if (text) {
					postCutOff()
					lastAgentLine = null
					feed({ type: 'transcript', role: 'user', text, item_id: evt.item_id })
				}
				return
			}
			// GA name first; the beta name is kept so a fake or older edge still works.
			case 'response.output_audio_transcript.done':
			case 'response.audio_transcript.done': {
				const text = evt.transcript?.trim()
				if (!text) return
				const key = evt.response_id ?? ''
				heldSpeech.set(key, [...(heldSpeech.get(key) ?? []), text])
				return
			}
			case 'input_audio_buffer.speech_started':
				feed({ type: 'user_speech_started', item_id: evt.item_id })
				nudgeAllowed = true
				clearIdleTimer()
				userSpeechStartedAt = now()
				// Speaking over an agent that is mid-response is a barge-in.
				if (agentResponseStartedAt !== null) bargeIn = true
				return
			case 'input_audio_buffer.speech_stopped':
				if (userSpeechStartedAt !== null) userAudioMs += now() - userSpeechStartedAt
				userSpeechStartedAt = null
				return
			case 'response.created':
				agentResponseStartedAt = now()
				clearIdleTimer()
				return
			case 'response.done': {
				const startedAt = agentResponseStartedAt
				agentResponseStartedAt = null
				const asksForTool = evt.response?.output?.some((item) => item.type === 'function_call')
				settleResponseSpeech(evt.response?.id ?? '', evt.response?.status, asksForTool === true)
				// A response that only asked for a tool is the middle of a turn, not
				// the end: the spoken answer follows the tool result.
				if (asksForTool) {
					toolResponseDone = true
					askModelToSpeakIfReady()
					return
				}
				feed({
					type: 'turn_completed',
					turn_index: turnIndex,
					user_audio_ms: Math.round(userAudioMs),
					agent_audio_ms: startedAt === null ? 0 : Math.round(now() - startedAt),
					barge_in: bargeIn,
				})
				turnIndex += 1
				userAudioMs = 0
				bargeIn = false
				armIdleTimer()
				return
			}
			case 'error':
				// Not fatal by itself (a rejected client event is also an error); a
				// call the vendor really gave up on closes the socket.
				logger.warn('Voice vendor error event', {
					voice_session_id: session.id,
					vendor_error_code: evt.error?.code ?? 'unknown',
				})
				return
		}
	}

	function stopPing() {
		if (pingTimer) clearInterval(pingTimer)
		pingTimer = null
	}

	function startPing() {
		stopPing()
		pingTimer = setInterval(() => {
			try {
				socket?.ping?.()
			} catch {
				// A dead socket reports itself through onClose.
			}
		}, VOICE_SOCKET_PING_MS)
		pingTimer.unref?.()
	}

	function registerLive() {
		liveCalls.set(session.id, {
			close: () => {
				clearIdleTimer()
				postCutOff()
				dispose()
				closedByUs = true
				stopPing()
				socket?.close()
			},
		})
	}

	/** Gives up on the call's server socket: ends the call, which hangs it up at OpenAI. */
	function endCallAfterDrop(detail: string) {
		if (ended) return
		ended = true
		outbox.length = 0
		clearIdleTimer()
		stopPing()
		dispose()
		liveCalls.delete(session.id)
		logger.warn('Voice server socket dropped mid-call; ending the call', {
			voice_session_id: session.id,
			detail,
		})
		// endVoiceSession hangs the call up at OpenAI through closeVoiceCall, so
		// the browser's connection closes and its own recovery path takes over.
		endVoiceSession(db, { id: session.id, reason: 'network_error' }).catch((err) => {
			logger.error('Voice call end after socket drop failed', {
				voice_session_id: session.id,
				error: err instanceof Error ? err.message : String(err),
			})
			captureVoiceException(session.id, err)
		})
	}

	function reconnect(attempt: number) {
		const delay = VOICE_SOCKET_RECONNECT_DELAYS_MS[attempt]
		if (delay === undefined) {
			endCallAfterDrop(`reconnect failed after ${attempt} attempts`)
			return
		}
		setTimeout(() => {
			if (closedByUs || ended) return
			const myGen = ++generation
			let settled = false
			const next: { socket?: RealtimeSocket } = {}
			const failAttempt = (reason: string) => {
				if (settled || myGen !== generation) return
				settled = true
				clearTimeout(timeout)
				// Closing the failed socket below fires its onClose; bumping the generation makes
				// that late event stale, so it cannot be mistaken for a fresh drop and start a
				// second reconnect chain with its attempt count reset.
				generation++
				logger.warn('Voice server socket reconnect failed', {
					voice_session_id: session.id,
					attempt: attempt + 1,
					reason,
				})
				try {
					next.socket?.close()
				} catch {
					// Already closed.
				}
				reconnect(attempt + 1)
			}
			const timeout = setTimeout(
				() => failAttempt('connect timeout'),
				input.connectTimeoutMs ?? VOICE_CONTROL_CONNECT_TIMEOUT_MS,
			)
			next.socket = openSocket(url, input.apiKey, {
				onOpen: () => {
					if (settled || myGen !== generation) return
					settled = true
					clearTimeout(timeout)
					if (closedByUs || ended) {
						next.socket?.close()
						return
					}
					socket = next.socket ?? null
					logger.info('Voice server socket reconnected', {
						voice_session_id: session.id,
						attempt: attempt + 1,
					})
					const queued = outbox.splice(0)
					for (const raw of queued) {
						try {
							next.socket?.send(raw)
						} catch {
							// Lost with the socket; the next close handles it.
						}
					}
					startPing()
				},
				onMessage: (data) => onSocketMessage(myGen, data),
				onClose: () => {
					if (!settled) failAttempt('closed before open')
					else onSocketClosed(myGen)
				},
				onError: (err) => {
					if (!settled) failAttempt(err.message)
					else logSocketError(err)
				},
			})
		}, delay)
	}

	function onSocketMessage(myGen: number, data: string) {
		if (myGen !== generation) return
		let evt: RealtimeEvent
		try {
			evt = JSON.parse(data)
		} catch {
			return
		}
		handleEvent(evt)
	}

	function onSocketClosed(myGen: number) {
		if (myGen !== generation || ended) return
		if (closedByUs) {
			dispose()
			return
		}
		socket = null
		clearIdleTimer()
		stopPing()
		if (reconnectsUsed >= VOICE_SOCKET_MAX_RECONNECTS) {
			endCallAfterDrop(`dropped ${reconnectsUsed + 1} times`)
			return
		}
		reconnectsUsed += 1
		logger.warn('Voice server socket dropped mid-call; reconnecting', {
			voice_session_id: session.id,
			pending_tool_calls: pendingCalls,
		})
		reconnect(0)
	}

	function logSocketError(err: Error) {
		logger.warn('Voice server socket error', {
			voice_session_id: session.id,
			error: err.message,
		})
	}

	return new Promise<boolean>((resolve) => {
		let settled = false
		const settle = (ok: boolean) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve(ok)
		}
		const fail = (reason: string) => {
			dispose()
			closedByUs = true
			clearIdleTimer()
			try {
				socket?.close()
			} catch {
				// Already closed.
			}
			logger.warn('Voice server socket did not attach; call continues without tools', {
				voice_session_id: session.id,
				reason,
			})
			captureVoiceException(session.id, new Error(`Voice server socket: ${reason}`))
			settle(false)
		}
		const timer = setTimeout(
			() => fail('connect timeout'),
			input.connectTimeoutMs ?? VOICE_CONTROL_CONNECT_TIMEOUT_MS,
		)

		const myGen = ++generation
		socket = openSocket(url, input.apiKey, {
			onOpen: () => {
				if (settled) return
				opened = true
				registerLive()
				startPing()
				settle(true)
				// Only the first attach can greet, and only when MASKIN_VOICE_GREETING=on; a reconnect goes through the other onOpen above.
				if (resolveVoiceGreeting() !== 'on') return
				sendToModel({
					type: 'conversation.item.create',
					item: {
						type: 'message',
						role: 'system',
						content: [{ type: 'input_text', text: VOICE_GREETING_INSTRUCTION }],
					},
				})
				sendToModel({ type: 'response.create' })
			},
			onMessage: (data) => onSocketMessage(myGen, data),
			onClose: () => {
				if (!opened) {
					if (!settled) fail('closed before open')
					return
				}
				onSocketClosed(myGen)
			},
			onError: (err) => {
				if (!opened && !settled) {
					fail(err.message)
					return
				}
				logSocketError(err)
			},
		})
	})
}
