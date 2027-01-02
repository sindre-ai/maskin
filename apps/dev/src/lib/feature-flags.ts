// Backend-driven feature flags. Config lives in the apps/dev environment and is
// read at runtime, so turning a feature on for testers (or taking it back
// away) is an env change + restart — never a frontend rebuild. All three vars
// are optional and default to empty, which means every flag is off for
// everyone.
//
//   FF_TESTER_ACTOR_IDS=<uuid>,<uuid>          actors who see tester features
//   FF_TESTER_FEATURES=some-flag,other-flag    flag ids on for those tester actors
//   FF_WORKSPACE_FEATURES=<uuid>:<flag>,...    workspace-scoped flag entries
//   FF_SIGNUP_FEATURES=some-flag,other-flag    flag ids on for every NEW sign-up
//
// A flag has exactly two states: off, or on for the tester actors / listed
// workspaces. There is deliberately no "on for everyone" setting — shipping a
// feature to everyone means deleting its flag (drop the boundary, delete any
// legacy branch, remove the id from FLAGS below and from the env lists), not
// parking it in a list that only ever grows.
//
// Workspace-scoped entries exist alongside the per-actor pair for backend
// surfaces whose off-state is workspace-wide. `isFlagEnabled`
// stays actor-scoped; `isFlagEnabledForWorkspace` OR-combines workspace-scoped
// enables with an optional actor-scoped fallback.
//
// These are deliberately NOT VITE_-prefixed: tester actor ids and
// workspace-scoped entries stay server-side and never reach the browser.

// Every known flag id. Ids absent from this registry always resolve to false,
// so a typo in FF_TESTER_FEATURES can't invent a flag. Add an entry here as the
// first step of introducing a new flag.
export const FLAGS = {
	/**
	 * Gates asking the billing owner when a member cannot change the plan (task [Add Ask billing owner for blocked members](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/6e230ccd-e57f-4e2c-b46a-3d2fd6aacca9)).
	 * Workspace-scoped: read with isFlagEnabledForWorkspace in routes/billing.ts and
	 * services/plan-limit-email.ts. Off means the usage read carries no ask_owner field, so the
	 * banners keep the plan button; POST /api/billing/ask-owner answers 404; and the plan-used-up mail
	 * goes to exactly the people it goes to today (the billing owner, or up to five owners). On means
	 * a plain member sees Ask <owner>, and that mail also reaches every other human owner and admin
	 * (at most ten people, one mail per address). Retire once it is on for everyone.
	 */
	ASK_BILLING_OWNER: 'ask-billing-owner',
	/**
	 * Gates the Lock switch on the agent, trigger, item and flow pages (bet [Lock items against agent
	 * changes](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/0805df38-055d-4057-88ed-9553e6ef9b83)).
	 * Actor-scoped, frontend only: read once, in the toggle component. Off means no switch is drawn
	 * and the pages look as they do today. The guard behind it is backend and needs no flag: nothing
	 * is locked until a person switches Lock on, so it is inert for everyone else. Retire once the
	 * switch is on for everyone.
	 */
	ITEM_LOCK: 'item-lock',
	/**
	 * Gates the "via Claude" mark next to a person's name on what an outside tool wrote through MCP
	 * (task [Show which outside tool wrote via MCP](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/26a7b927-ccef-4af9-bff8-3d1f832bc16d)).
	 * Actor-scoped, frontend only: one chip component reads it with useFeatureFlag. Off means
	 * comments, changes and chat messages look as they do today. The tool name is saved with every
	 * such write whatever the flag says (in existing free-form event data and message metadata, no
	 * migration), so turning the flag on also shows the mark on writes made while it was off.
	 * Retire once the mark is on for everyone.
	 */
	MCP_VIA_LABEL: 'mcp-via-label',
	/**
	 * Gates an expiry on every ask to a person (task [Give every ask to a person an expiry](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/de089cd1-19df-4c51-a1e8-8f177883243b),
	 * bet Agents drive goals between messages). Backend only, workspace-scoped: read with
	 * isFlagEnabledForWorkspace in routes/events.ts (a decision card an agent posts with no
	 * expires_at gets one 48 hours out, and a default on silence when the card could not send,
	 * spend, delete or move a status), in
	 * services/ask-escalation.ts (a card that runs out with no answer and no default escalates once
	 * and wakes its driver) and in services/driver-wake.ts (which then leaves those cards to the
	 * escalation, so the driver is woken once). Off means cards behave as before. Retire once it is
	 * on for everyone.
	 */
	ASK_EXPIRY: 'ask-expiry',
	/**
	 * Gates the mail to the billing owner when a workspace uses up its plan (task [Email when a
	 * workspace uses up its plan](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/456ff70b-5c4a-4e2a-80c6-fded357ea84a)).
	 * Backend only, workspace-scoped: read with isFlagEnabledForWorkspace in
	 * services/plan-limit-email.ts before anything is stored or sent. Off means no mail and no
	 * row, so a workspace that is already over its limit when this ships is not mailed; only a
	 * refusal or stop after the flag is on counts. Turned on by a person after the wording is
	 * approved. Retire once it is on for everyone.
	 */
	PLAN_LIMIT_EMAIL: 'plan-limit-email',
	/**
	 * Gates "Buy usage credits" on every screen, toast and mail that stops work for lack of budget
	 * (task [Offer top-up on every stop screen](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/2bea7f72-9bba-4131-af86-4888bdaefdef)):
	 * the amber bar at 100%, its plan dialog, the composer notice, the stop toast and the expired
	 * trial dialog on web, and the plan-used-up mail. Actor-scoped for the web screens
	 * (useTopUpOffer); the mail reads it per workspace with isFlagEnabledForWorkspace. Off means
	 * every screen and the mail say what they say today. No data, API or checkout change: the
	 * top-up itself already exists on the Billing page. Retire once it is on for everyone.
	 */
	STOP_SCREEN_TOPUP: 'stop-screen-topup',
	/**
	/**
	 * Gates the work-state surfaces on bets (bet [People can't tell whether agents are working on a bet](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/d33b109b-4113-4b8e-9373-8a98d2c4eb98)):
	 * the done-of-total progress bar and "4/9" on bet rows in the Objects list, and the Progress card
	 * on the bet page. Actor-scoped, frontend only: the Objects route and the item page shell each
	 * read it once. Off means rows and the bet page look as they do today. It reads data the pages
	 * already load, so there is no endpoint or schema change. Every task of the bet reuses this one flag
	 * (roll-up state, popover, timeline, progress). Retire once the bet is on for everyone.
	 */
	WORK_STATE_ROLL_UP: 'work-state-roll-up',
	/**
	 * Gates the state of a GitHub pull request or issue in chat on the web (bet [GitHub links in chat show state and owner](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/37a0f65a-a666-4af9-aa64-03015f39a025)):
	 * a state dot on the chip and, alone on its line, a card with author, branches and updated time.
	 * Actor-scoped, frontend only: the message bubble reads it once. Off means a GitHub link is the
	 * plain chip it is today and the browser never asks the server for its state. The route behind
	 * it is additive and read-only. Retire once the card is on for everyone.
	 */
	GITHUB_LINK_CARDS: 'github-link-cards',
	/**
	 * Gates hidden saved keys (bet [Keys stay outside the agent's box](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/a2f5a413-0d97-4ce4-b588-55707d13d773),
	 * task [Hide saved keys behind allowed sites](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/228ab175-e1eb-4e84-ae26-3da29d8b2181)).
	 * Workspace-scoped, read with isFlagEnabledForWorkspace in services/session-manager.ts at launch:
	 * on means a session's box holds a stand-in for each saved key, and for each token named in a
	 * tool server's settings, that has allowed sites; the sandbox engine puts the real value in only on
	 * https calls to those sites. A key with no sites keeps working as today. Off means a session
	 * launches exactly as before. Also read (actor-scoped) in the saved-key screen, which shows the
	 * allowed-sites field and the "needs sites" mark only when on. The field behind it
	 * (config.allowed_sites on a saved key) is additive and inert while the switch is off. Retire once
	 * it is on for everyone.
	 */
	HIDDEN_SAVED_KEYS: 'hidden-saved-keys',
	/**
	 * Gates the decision trail page and its export (bet
	 * [Protokol decision record](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/d40d4b21-e47b-4896-821a-c20226e6b93b),
	 * task [Show the trail page and export it](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/0ab6e64b-c8d1-4348-beb8-ed7c8aa30fa4)):
	 * one page listing every decision record with who decided, the outcome, the actions that follow
	 * and the source, and an export (markdown or CSV) made after a preview. Web, actor-scoped: the
	 * route reads it once. Off means no page opens. The two routes behind it (GET and POST under
	 * /api/decision-trail) are additive and safe with the flag off: the first reads, the second
	 * returns text and writes nothing. Retire once the page is on for everyone.
	 */
	DECISION_TRAIL: 'decision-trail',
	/**
	 * Gates colour in the send gate (bet [Protokol decision record](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/d40d4b21-e47b-4896-821a-c20226e6b93b),
	 * task [Let trail and gate read decision pages](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/4bc648ea-4ad5-4f67-b3d2-c703d1ec6ada)):
	 * the strictest colour among the Protokol decision pages that inform the object being sent
	 * makes the answer stricter. Red raises Allow and Check to Ask, amber raises Allow to Check,
	 * green changes nothing, and a Refuse or a hard floor is never moved. Backend only,
	 * workspace-scoped: read once with isFlagEnabledForWorkspace in lib/mandates/send-rules.ts
	 * before any page is read. Off means the gate ignores colour and no lookup is made. Turning it
	 * on changes what goes out in a person's name, so it waits for Sebastian's yes. Not on any
	 * tester list. Retire once colour is on for everyone.
	 */
	DECISION_COLOUR_GATE: 'decision-colour-gate',
	/**
	 * Gates the heartbeat running on quiet days when its owner drives open work (bet [Agents drive
	 * goals between messages](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/d0eba8a3-c185-471d-a264-db8cfa3b0c4f),
	 * task [Heartbeat runs while an agent drives work](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/8579b46b-a367-403f-898b-05052fdb255c)).
	 * Backend only, workspace-scoped: read with isFlagEnabledForWorkspace in the trigger runner, once
	 * per heartbeat tick, before the open-work lookup. Off means today's behaviour: the idle guard
	 * applies, a quiet day is skipped, and the wake names no bet. On means a heartbeat whose owner
	 * drives an active bet or a task in progress runs anyway and names that object. Retire once it
	 * is on for everyone.
	 */
	DRIVER_HEARTBEAT_OPEN_WORK: 'driver-heartbeat-open-work',
	/**
	 * Gates the result card and chat message of a new outside workspace's first routine, and the
	 * Send this to a colleague page they link to (bet New owners never form a weekly habit). Actor-
	 * scoped: services/first-routine-result.ts reads it for the workspace owner before it writes the
	 * card and the chat, and the page reads it once with useFeatureFlag. Off means no card, no chat
	 * and the page answers as not found. The optional conversationId on POST /api/invites and the
	 * participant add on accept are additive and inert without it. Retire once the card is on for
	 * everyone.
	 */
	SEND_TO_COLLEAGUE: 'send-to-colleague',
} as const

export type FlagId = (typeof FLAGS)[keyof typeof FLAGS]

export interface FeatureFlagConfig {
	/** Lowercased for case-insensitive UUID comparison. */
	testerActorIds: Set<string>
	testerFlags: Set<string>
	/**
	 * Workspace-scoped enables sourced from `FF_WORKSPACE_FEATURES`. Each entry
	 * is the literal `${workspaceId}:${flagId}` pair, both sides lowercased for
	 * case-insensitive comparison. A workspace absent from this set has every
	 * flag off from the workspace-scoped resolver — the actor-scoped path stays
	 * independent, so an actor listed in `FF_TESTER_ACTOR_IDS` still gets tester
	 * behaviour on the frontend regardless of whether their workspace is in
	 * this set.
	 */
	workspaceFeatures: Set<string>
	/**
	 * Flag ids on for every new sign-up, sourced from `FF_SIGNUP_FEATURES`. A person who has not
	 * signed up yet cannot be named in `FF_TESTER_ACTOR_IDS`, so a sign-up-time feature (the card
	 * step) needs a list that is not keyed by actor. Read only by `isSignupFlagEnabled`.
	 */
	signupFeatures: Set<string>
}

function parseList(raw: string | undefined): string[] {
	if (!raw) return []
	return raw
		.split(',')
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
}

// Format: `<workspaceId>:<flagId>` per entry. Entries missing the delimiter or
// with an empty half are dropped rather than throwing — a malformed value must
// not white-screen the app on boot.
function parseWorkspaceFeatures(raw: string | undefined): Set<string> {
	const out = new Set<string>()
	for (const entry of parseList(raw)) {
		const colon = entry.indexOf(':')
		if (colon <= 0 || colon === entry.length - 1) continue
		const workspaceId = entry.slice(0, colon).trim().toLowerCase()
		const flagId = entry.slice(colon + 1).trim()
		if (!workspaceId || !flagId) continue
		out.add(`${workspaceId}:${flagId}`)
	}
	return out
}

// `env` is injected so tests never have to mutate process.env — same shape as
// readFallbackConfig() in ./llm-routing.ts.
export function parseFeatureFlagConfig(env: NodeJS.ProcessEnv = process.env): FeatureFlagConfig {
	return {
		testerActorIds: new Set(parseList(env.FF_TESTER_ACTOR_IDS).map((id) => id.toLowerCase())),
		testerFlags: new Set(parseList(env.FF_TESTER_FEATURES)),
		workspaceFeatures: parseWorkspaceFeatures(env.FF_WORKSPACE_FEATURES),
		signupFeatures: new Set(parseList(env.FF_SIGNUP_FEATURES)),
	}
}

// Resolves every registered flag for one actor: true only when the flag is
// listed in FF_TESTER_FEATURES and this actor is listed in FF_TESTER_ACTOR_IDS.
export function resolveFlags(
	actorId: string,
	config: FeatureFlagConfig,
	// Injected so the registry can be exercised in tests while FLAGS is empty.
	registry: Record<string, string> = FLAGS,
): Record<string, boolean> {
	const isTester = config.testerActorIds.has(actorId.trim().toLowerCase())
	const resolved: Record<string, boolean> = {}
	for (const flagId of Object.values(registry)) {
		resolved[flagId] = config.testerFlags.has(flagId) && isTester
	}
	return resolved
}

// Whether a specific flag is on for a specific actor. Same rule as resolveFlags
// but for a single lookup — used at server-side call sites (e.g. the trigger
// route deciding whether to fire the Slack setup service post-commit).
export function isFlagEnabled(
	actorId: string,
	flagId: string,
	config: FeatureFlagConfig = getFeatureFlagConfig(),
	registry: Record<string, string> = FLAGS,
): boolean {
	if (!Object.values(registry).includes(flagId)) return false
	if (!config.testerFlags.has(flagId)) return false
	return config.testerActorIds.has(actorId.trim().toLowerCase())
}

/**
 * Whether a specific flag is on for a specific workspace, with optional
 * OR-fallback to actor-scoped resolution. Backend surfaces whose off-state is
 * workspace-wide (persistent cooldown store, hold-and-replay queue) read this
 * — one workspace can flip while its neighbours stay off, without every
 * tester in the workspace needing to be listed individually.
 *
 * OR-semantics: a workspace-scoped enable in `FF_WORKSPACE_FEATURES` returns
 * true; if `config.actorId` is supplied AND that actor is a tester for
 * `flagId`, returns true. Otherwise false. Unknown flag ids (typos, ids not
 * in the registry) always resolve to false.
 *
 * `config.flagConfig` is a test seam — normal callers omit it and let the
 * memoized `getFeatureFlagConfig()` supply the env-parsed config, matching
 * `isFlagEnabled`'s default behaviour.
 */
export function isFlagEnabledForWorkspace(
	workspaceId: string,
	flagId: string,
	config?: { actorId?: string; flagConfig?: FeatureFlagConfig },
	registry: Record<string, string> = FLAGS,
): boolean {
	if (!Object.values(registry).includes(flagId)) return false
	const flagConfig = config?.flagConfig ?? getFeatureFlagConfig()
	const target = `${workspaceId.trim().toLowerCase()}:${flagId}`
	if (flagConfig.workspaceFeatures.has(target)) return true
	if (config?.actorId && isFlagEnabled(config.actorId, flagId, flagConfig, registry)) return true
	return false
}

/**
 * Whether a flag is on for the sign-up happening right now. Not tied to an actor or a workspace:
 * the person does not exist yet when the sign-up route decides. Unknown flag ids (typos, ids not
 * in the registry) always resolve to false.
 */
export function isSignupFlagEnabled(
	flagId: string,
	flagConfig: FeatureFlagConfig = getFeatureFlagConfig(),
	registry: Record<string, string> = FLAGS,
): boolean {
	if (!Object.values(registry).includes(flagId)) return false
	return flagConfig.signupFeatures.has(flagId)
}

let _config: FeatureFlagConfig | null = null

// Parsed once and memoized — env cannot change without a process restart.
// Lazy rather than top-of-module so test import order can't freeze a stale read.
export function getFeatureFlagConfig(): FeatureFlagConfig {
	if (_config === null) _config = parseFeatureFlagConfig()
	return _config
}

// Test-only: re-parse after env changes.
export function _resetFeatureFlagConfig(): void {
	_config = null
}
