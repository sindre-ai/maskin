/**
 * Platform-owned catalog of the models an agent may be set to. Stored in code,
 * not per workspace: adding a model is a reviewed change, because the choice
 * decides which outside provider sees an agent's prompts and, on the funded
 * route, which models spend Maskin's OpenRouter key.
 *
 * Each entry belongs to one route kind:
 *   - subscription: a Claude model, run through the workspace's Claude
 *     subscription (enterprise workspaces only).
 *   - openrouter: a model served by Maskin's funded OpenRouter account
 *     (never reachable from an enterprise workspace — the billing guard in
 *     llm-routing.ts stays as it is).
 *   - device: a model on a person's own machine, reached through the workspace's
 *     custom endpoint. Never part of a tier default and never picked by the
 *     routing order: a session gets it only by naming it, and only from an agent
 *     on the workspace's allow list (see device-route.ts).
 *
 * Tiers are aliases into the catalog: one entry per tier and route kind.
 */

export const MODEL_TIERS = ['smartest', 'standard', 'fast', 'efficient'] as const
export type ModelTier = (typeof MODEL_TIERS)[number]

/** The tier an agent runs on when it names no model. */
export const DEFAULT_MODEL_TIER: ModelTier = 'standard'

export type CatalogRoute = 'subscription' | 'openrouter' | 'device'

export interface CatalogModel {
	/** The id sent as ANTHROPIC_MODEL, and the value stored in llm_config.model. */
	id: string
	displayName: string
	route: CatalogRoute
	/**
	 * The tier this entry backs on its route kind. Unset for a candidate that is
	 * reachable by id only: the tier lookup returns one entry per tier and route,
	 * so an entry with no tier can never collide with another.
	 */
	tier?: ModelTier
	/** True only where Maskin has seen the model complete real tool-use sessions. */
	toolUseProven: boolean
	/** Who sees the agent's prompts, in one plain sentence. */
	dataHandling: string
	/** Where the price comes from, so a cost question has a place to start. */
	priceSource: string
	/** The model for the CLI's background calls. Set together with the main model. */
	smallFastModel: string
	/** Passed to the CLI as --effort. Unset leaves the CLI default. Open models set it on their profile. */
	effort?: Effort
	/** Send MAX_THINKING_TOKENS=0 for an entry with no profile (the laptop entry). An open model sets it on its profile. */
	thinkingOff?: boolean
	/** Funded route: restrict serving to MASKIN_FALLBACK_PROVIDER_ONLY hosts. */
	providerAllowList?: boolean
	/**
	 * Funded route: the only OpenRouter hosts that may serve this entry, sent as
	 * provider.only. Wins over providerAllowList and over MASKIN_FALLBACK_PROVIDER_ONLY,
	 * because a replay pass on one host does not carry over to another (hosts differ in
	 * quantization and settings): the host is part of the evidence. A tagged slug such
	 * as deepinfra/fp8 pins the quantization too.
	 */
	providerOnly?: readonly string[]
	/** How to talk to this model. Set on every open model, never on a Claude model. */
	profile?: ModelProfile
	/**
	 * Left out of the model picker and of the "models this workspace can run" list
	 * while the model is a candidate. The entry stays reachable by id (the replays
	 * and the refusal check use the id lookup). Drop the marker when a replay run
	 * passes the bar. Not the same as toolUseProven: Claude entries are not marked
	 * proven and must still show.
	 */
	hiddenFromPicker?: boolean
	/**
	 * Where the model runs, in plain words, for a route kind that is not Maskin's
	 * to host ("your machine"). The session record shows it as "ran on your machine".
	 */
	location?: string
	/**
	 * The context window the model server must run with, and the one the session is
	 * told, so Claude Code compacts there and not at the size it assumes for an id it
	 * does not know.
	 */
	contextWindow?: number
}

export type Effort = 'low' | 'medium' | 'high'

/**
 * How one open model must be driven. Open models fail in small, model-specific
 * ways (a call printed as text, an argument in the wrong field, an image the
 * model cannot read), so each one carries its own profile instead of the code
 * keeping separate lists per quirk.
 */
export interface ModelProfile {
	/**
	 * Lowercase fragment of the model id. Matched on a fragment so OpenRouter ids
	 * ("deepseek/deepseek-v4.1-flash") and bare ids on a bring-your-own endpoint
	 * ("deepseek-v4-flash") both resolve to the same profile.
	 */
	idMatch: string
	/** True when the model cannot read images: the proxy swaps each image for a text note. */
	textOnly: boolean
	/** Passed to the CLI as --effort. Unset leaves the CLI default. */
	effort?: Effort
	/** Send MAX_THINKING_TOKENS=0 (drops the thinking field from the request). */
	thinkingOff?: boolean
	/** The model's own context window in tokens, as the host serves it. */
	contextWindow: number
	/**
	 * How many MCP tool definitions the model may be given at session start.
	 * 0 means none: the on-demand tool loader sends names only, which is how the
	 * funded route runs today. A higher number lets that many definitions go up
	 * front and sends the rest through the loader.
	 */
	toolListSize: number
	/** Which agent runtime drives the model. Only claude-code is wired in Maskin today. */
	runtime: 'claude-code'
	/** Known tool-call failures of this model, each with what to do about it. */
	toolCallQuirks: readonly string[]
	/** The repair step for bad tool arguments (docker/agent-base/tool-arg-repair.js). */
	repair: { enabled: boolean; maxRetriesPerCall: number }
	/** Only for a model we run ourselves. A hosted model has no server to set. */
	selfHosted?: SelfHostedSettings
}

/** What the model server must be set to for a model we run ourselves. */
export interface SelfHostedSettings {
	/** The least context the server must be set to, in tokens. Less cuts the tool list silently. */
	minServerContextTokens: number
	/** The quantization the replays ran on. Another quantization is another test. */
	quantization: string
	/** KV cache type: the server default. q4_0 only if a run at that setting passes the same bar. */
	kvCache: string
	/** Request slots: extra slots split the context between them. */
	requestSlots: number
	/** Flags per runtime. */
	runtimes: {
		llamaCpp: string
		vllm: string
		sglang: string
		lmStudio: string
	}
	/** Anything else the person running the server must do. */
	notes: readonly string[]
}

/** The repair of bad tool arguments, as the Qwen profiles use it. DeepSeek keeps it off. */
const DEFAULT_REPAIR = { enabled: true, maxRetriesPerCall: 3 } as const

/** Server flags shared by the two hosted-first Qwen profiles; written down, to be checked on the first self-hosted run. */
const QWEN_SELF_HOSTED: SelfHostedSettings = {
	minServerContextTokens: 65_536,
	quantization:
		"4-bit GGUF (Q4_K_M); the hosted run is the host's own precision, so a laptop run is its own test",
	kvCache: 'server default (f16); q4_0 only if a run at that setting passes the same bar',
	requestSlots: 1,
	runtimes: {
		llamaCpp:
			'llama-server --jinja -c 65536 -np 1, built after the 14 Nov 2026 fix for tool calls inside the thinking block',
		vllm: '--enable-auto-tool-choice --tool-call-parser qwen3_coder --max-model-len 65536',
		sglang: '--tool-call-parser qwen3_coder --context-length 65536',
		lmStudio: 'LM Studio 0.3.6 or later, context length 65536',
	},
	notes: [
		'Ollama defaults to a 2,048-token context and silently cuts the tool list: set it to 65536 or more and pin the exact version.',
		'With thinking on, Qwen3.5 and 3.6 write tool calls inside the thinking block and stop (llama.cpp issue 20837, fixed 14 Nov 2026): update llama.cpp past the fix, or turn thinking off.',
		'Parser names for vLLM and SGLang are written from the model family, not run here: confirm them on the first self-hosted run.',
	],
}

const CLAUDE_SMALL_FAST_MODEL = 'claude-haiku-4-5-20251001'

export const FUNDED_DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash'

export const MODEL_CATALOG: readonly CatalogModel[] = [
	{
		id: 'claude-opus-5-5',
		displayName: 'Claude Opus 5.5',
		route: 'subscription',
		tier: 'smartest',
		toolUseProven: false,
		dataHandling: "Sent to Anthropic under the workspace's own Claude subscription.",
		priceSource: "Covered by the workspace's Claude subscription; the CLI reports list price.",
		smallFastModel: CLAUDE_SMALL_FAST_MODEL,
		effort: 'high',
	},
	{
		id: 'claude-sonnet-5-5',
		displayName: 'Claude Sonnet 5.5',
		route: 'subscription',
		tier: 'standard',
		toolUseProven: true,
		dataHandling: "Sent to Anthropic under the workspace's own Claude subscription.",
		priceSource: "Covered by the workspace's Claude subscription; the CLI reports list price.",
		smallFastModel: CLAUDE_SMALL_FAST_MODEL,
		effort: 'high',
	},
	{
		id: CLAUDE_SMALL_FAST_MODEL,
		displayName: 'Claude Haiku 4.5',
		route: 'subscription',
		tier: 'fast',
		toolUseProven: false,
		dataHandling: "Sent to Anthropic under the workspace's own Claude subscription.",
		priceSource: "Covered by the workspace's Claude subscription; the CLI reports list price.",
		smallFastModel: CLAUDE_SMALL_FAST_MODEL,
	},
	{
		id: FUNDED_DEFAULT_MODEL,
		displayName: 'DeepSeek V4.1 Flash',
		route: 'openrouter',
		tier: 'standard',
		toolUseProven: true,
		dataHandling:
			"Sent through Maskin's OpenRouter account to the hosts in MASKIN_FALLBACK_PROVIDER_ONLY.",
		priceSource: 'OpenRouter models list (prompt and completion price per token).',
		smallFastModel: FUNDED_DEFAULT_MODEL,
		providerAllowList: true,
		profile: {
			idMatch: 'deepseek-v4',
			textOnly: true,
			// With the CLI default, about 70% of a session's output was hidden
			// reasoning (Claude: about 30%), one think ran 2m37s with nothing on screen.
			// Effort alone does not fix that: DeepSeek maps low and medium to high, and
			// the CLI still asks for adaptive thinking. MAX_THINKING_TOKENS=0 drops the
			// thinking field from the request, which is what stops the reasoning. Low
			// effort stays as the secondary setting.
			effort: 'low',
			thinkingOff: true,
			contextWindow: 1_000_000,
			toolListSize: 0,
			runtime: 'claude-code',
			toolCallQuirks: [],
			// Off: DeepSeek moved onto its profile with no change in behaviour.
			repair: { enabled: false, maxRetriesPerCall: 3 },
		},
	},
	{
		// Not proven: no independent tool-use score exists for Qwen3.6, so the
		// 30 replays and the tool checks are the only evidence. Marked proven only
		// after a run at 28 of 30 or more, every tool check and zero fake calls.
		id: 'qwen/qwen3.6-35b-a3b',
		displayName: 'Qwen3.6 35B A3B',
		route: 'openrouter',
		// The tier lookup returns one entry per tier and route. DeepSeek holds
		// standard, so this takes efficient, which nothing else on the route uses.
		tier: 'efficient',
		toolUseProven: false,
		hiddenFromPicker: true,
		dataHandling:
			"Sent through Maskin's OpenRouter account to one host only, DeepInfra (fp8 endpoint), the host the replays run on. OpenRouter is asked for no other host and may not fall back to one.",
		priceSource: 'OpenRouter models list (prompt and completion price per token).',
		smallFastModel: 'qwen/qwen3.6-35b-a3b',
		providerOnly: ['deepinfra/fp8'],
		profile: {
			idMatch: 'qwen3.6-35b-a3b',
			textOnly: false,
			// Thinking stays off: with it on, Qwen3.5 and 3.6 can write tool calls inside
			// the thinking block and stop. Effort is left at the CLI default: no run has
			// said what suits this model, so none is guessed (ASSUMED until the replays).
			thinkingOff: true,
			contextWindow: 262_144,
			toolListSize: 0,
			runtime: 'claude-code',
			toolCallQuirks: [
				'With thinking on, a tool call can land inside the thinking block and the turn stops (llama.cpp issue 20837, fixed 14 Nov 2026). Thinking stays off, and a self-hosted server must be built past the fix.',
				'Ollama has been reported to put a tool call in the content field (Hermes issue 5867, fix proposed, not confirmed). The replays check for it.',
				'Arguments can arrive as a string where the tool wants an object or array: the repair step handles it and writes each change to the result file.',
			],
			repair: DEFAULT_REPAIR,
			selfHosted: QWEN_SELF_HOSTED,
		},
	},
	{
		// Candidate, not the pick. It has no tool-use score and no Qwen4 tool-call
		// bug report was found, which is absence and not a pass. It has no tier, so
		// it is reachable by id only and never collides with a tier alias. It never
		// changes the pass bar or the pinned Qwen3.6 stack.
		id: 'qwen/qwen4-35b-a3b',
		displayName: 'Qwen4 35B A3B',
		route: 'openrouter',
		toolUseProven: false,
		hiddenFromPicker: true,
		dataHandling:
			"Sent through Maskin's OpenRouter account to one host only, PrimeIntellect (fp8 endpoint), the host the replays run on. OpenRouter is asked for no other host and may not fall back to one.",
		priceSource: 'OpenRouter models list (prompt and completion price per token).',
		smallFastModel: 'qwen/qwen4-35b-a3b',
		providerOnly: ['primeintellect/fp8'],
		profile: {
			idMatch: 'qwen4-35b-a3b',
			textOnly: false,
			// Same settings as Qwen3.6 until a run says otherwise (ASSUMED).
			thinkingOff: true,
			contextWindow: 1_048_576,
			toolListSize: 0,
			runtime: 'claude-code',
			toolCallQuirks: [
				'No Qwen4 tool-call bug report was found. That is absence, not a pass: the replays are the only evidence.',
				'On a 24 GB GPU it fits only with its 11.5 GB n-gram table kept in system RAM, and 64k context is unmeasured. It is not offered to a 32 GB Mac.',
			],
			repair: DEFAULT_REPAIR,
			selfHosted: QWEN_SELF_HOSTED,
		},
	},
	{
		// The laptop model (slice 2 of the open models bet). The server, quantization and
		// runtime are pinned and written down by the laptop test, not here: this entry says
		// how Maskin reaches the model, not which build of it a lender runs.
		id: 'qwen3.6-35b-a3b',
		displayName: 'Qwen3.6 35B A3B (your machine)',
		route: 'device',
		// One entry per tier and route kind. No other entry has the device kind, so this
		// cannot collide with the funded DeepSeek entry at standard.
		tier: 'efficient',
		// Not proven until the laptop test passes (task: run the laptop test and record the route).
		toolUseProven: false,
		dataHandling:
			"Sent through the workspace's own tunnel to a machine a person owns. Prompts and tool results sit on that machine and pass through the tunnel provider.",
		priceSource: 'No price: it runs on hardware the workspace owns.',
		smallFastModel: 'qwen3.6-35b-a3b',
		location: 'your machine',
		// The least context the model server must be set to (spec, slice 1 profile).
		contextWindow: 65_536,
		thinkingOff: true,
	},
]

/**
 * The profile for a model id, matched on the profile's id fragment. The Claude
 * CLI only knows the windows of Claude models: for any other id it assumes
 * 200,000 tokens, so a 1M-token model compacts five times too early. Matched on
 * a fragment so OpenRouter ids ("deepseek/deepseek-v4.1-flash") and bare ids on
 * a bring-your-own endpoint ("deepseek-v4-flash") both resolve.
 */
export function profileForModelId(id: string | null | undefined): ModelProfile | undefined {
	if (!id) return undefined
	const lower = id.toLowerCase()
	return MODEL_CATALOG.find((m) => m.profile && lower.includes(m.profile.idMatch))?.profile
}

/** The effort a catalog entry runs at: its profile for an open model, else its own setting. */
export function effortFor(entry: CatalogModel): Effort | undefined {
	return entry.profile ? entry.profile.effort : entry.effort
}

/** True when thinking is off for the entry (MAX_THINKING_TOKENS=0): its profile for an open model, else its own setting. */
export function thinkingOffFor(entry: CatalogModel): boolean {
	return (entry.profile ? entry.profile.thinkingOff : entry.thinkingOff) === true
}

/** The CLI window for a model it does not know; 1M is only reached with the [1m] suffix. */
export const EXTENDED_CONTEXT_TOKENS = 1_000_000

/** The context window Maskin knows for a model id, or undefined when it does not. */
export function knownContextWindow(id: string | null | undefined): number | undefined {
	if (!id) return undefined
	const entryWindow = getCatalogModel(id)?.contextWindow
	if (entryWindow) return entryWindow
	return profileForModelId(id)?.contextWindow
}

/**
 * The value to send as ANTHROPIC_MODEL. The CLI reads a trailing "[1m]" as
 * "this model has a 1M-token window" and strips it before the request goes
 * out, so the provider still sees the plain id. Only the main model gets it:
 * the name stamped on the session and priced stays the plain id.
 */
export function withContextWindow(id: string): string {
	const tokens = knownContextWindow(id)
	if (!tokens || tokens < EXTENDED_CONTEXT_TOKENS || /\[1m\]$/i.test(id)) return id
	return `${id}[1m]`
}

export function getCatalogModel(id: string | null | undefined): CatalogModel | undefined {
	if (!id) return undefined
	return MODEL_CATALOG.find((m) => m.id === id)
}

/** The entry a tier points at on a route kind. */
export function tierModel(tier: ModelTier, route: CatalogRoute): CatalogModel | undefined {
	return MODEL_CATALOG.find((m) => m.tier === tier && m.route === route)
}

/** The catalog entry for a model id when it is a device (laptop) model, else undefined. */
export function deviceModel(id: string | null | undefined): CatalogModel | undefined {
	const entry = getCatalogModel(id)
	return entry?.route === 'device' ? entry : undefined
}

/**
 * The route kind a workspace can reach by default: enterprise never reaches the funded route.
 * A device model is reachable only by name (deviceModel above), so it is in neither kind.
 */
export function routeKindFor(enterprise: boolean): 'subscription' | 'openrouter' {
	return enterprise ? 'subscription' : 'openrouter'
}

export function listRoutableModels(enterprise: boolean): CatalogModel[] {
	const kind = routeKindFor(enterprise)
	return MODEL_CATALOG.filter((m) => m.route === kind)
}

/** What the model picker and the error messages offer: routable models minus hidden candidates. */
export function listPickerModels(enterprise: boolean): CatalogModel[] {
	return listRoutableModels(enterprise).filter((m) => !m.hiddenFromPicker)
}
