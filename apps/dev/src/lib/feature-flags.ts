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
	 * Gates "Email me a link" on the sign-up and login pages (bet
	 * [Social and passkey sign-in](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/e6d0f0e1-6af1-4b3b-b51a-713ed3aa3b73)).
	 * Sign-up scoped, not actor scoped: a signed-out visitor has no actor, so the flag is read from
	 * FF_SIGNUP_FEATURES with isSignupFlagEnabled. Read in one place on the server
	 * (routes/auth.ts, GET /api/auth/methods and both link routes, which answer 404 when off) and
	 * once on the web, in the one component that draws the button. Off means neither page changes
	 * and the link routes do not exist. Retire once the link is on for everyone.
	 */
	EMAIL_LINK_SIGNIN: 'email-link-signin',
	/**
	 * Gates passkeys: Sign in with a passkey on the login page, email plus a new passkey on sign-up,
	 * and Add a passkey in Settings (bet [Social and passkey sign-in](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/e6d0f0e1-6af1-4b3b-b51a-713ed3aa3b73)).
	 * Read from FF_SIGNUP_FEATURES, not the tester list: a person on the login page has no actor
	 * yet. The passkey routes answer 404 and GET /api/auth/passkeys/config says off while it is off.
	 * Scope: signed-out visitors and signed-in people alike (one switch for the whole feature).
	 * Retire once passkeys are on for everyone.
	 */
	PASSKEY_SIGN_IN: 'passkey-sign-in',
	/**
	 * Gates the Readme section under a connected integration in Settings, Integrations (task: Show a
	 * readme on each integration). Frontend only: the connected row reads it once. Off means the card
	 * looks as it does today. The endpoint behind it (GET /api/integrations/:id/readme) is additive and
	 * read-only. Retire once the readme is on for everyone.
	 */
	INTEGRATION_README: 'integration-readme',
	/**
	 * Gates the owner and access card in chat (an agent posts it after an integration is connected,
	 * the person picks the owner agent and each agent's access) and the owner row on an integration
	 * in Settings. Actor-scoped, frontend only: the message bubble and the integration row read it
	 * with useFeatureFlag. Off means the card shows as its plain text and Settings looks as it does
	 * today. The owner column and routes behind it are additive and inert until someone picks an
	 * owner. Retire once the card is on for everyone.
	 */
	INTEGRATION_OWNER_CARD: 'integration-owner-card',
	/**
	 * Gates the 0 to 10 recommend question (bet
	 * [Product analytics for web and iPhone](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/c190a11a-ca7f-4927-8a39-4dc066b0f4f7)).
	 * Frontend only: read once, in the workspace layout. Off means the browser never sends
	 * nps_survey_due, which is the only thing that makes the PostHog survey appear. The survey
	 * itself lives in PostHog (rating only, shown once, signed up 14+ days ago, not our team).
	 * Retire once the question is on for everyone.
	 */
	NPS_SURVEY: 'nps-survey',
	/**
	 * Gates waking a driver when something it drives changes (bet [Agents take the lead](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/1a8c343f-7fda-4940-8d73-750f307984ef),
	 * rule 4): its child tasks all close, a blocker clears, its own object is moved by someone
	 * else, or a decision card it posted expires. Backend only, workspace-scoped: read with
	 * isFlagEnabledForWorkspace in services/driver-wake.ts. Off means no wake is started and
	 * nothing is recorded. Turn on only after the self-start limits (cap, back-off and daily
	 * budget) are live, because they are the only brake on a wake. Retire once the wake is on for
	 * everyone.
	 */
	DRIVER_WAKE: 'driver-wake',
	/**
	 * Gates the sweep for overdue or missing next steps (bet [Agents take the lead](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/1a8c343f-7fda-4940-8d73-750f307984ef),
	 * rule 4, fallback half). Backend only, workspace-scoped: read with isFlagEnabledForWorkspace
	 * in services/next-step-sweep.ts, and the sweep only visits workspaces named in
	 * FF_WORKSPACE_FEATURES. On means the sweep runs in RECORD-ONLY mode: it writes what it would
	 * have woken and starts nothing. Off (the default) means the sweep does not look at the
	 * workspace and writes nothing. Nothing here starts a run until NEXT_STEP_SWEEP_WAKE is on too.
	 */
	NEXT_STEP_SWEEP: 'next-step-sweep',
	/**
	 * Lets the sweep start runs. Needs NEXT_STEP_SWEEP on for the workspace, and the sweep must
	 * have been recording for at least 3 days (the first-run flood guard). Turn on only after the
	 * would-wake list was compared with what is really stuck and the self-start limits are live.
	 */
	NEXT_STEP_SWEEP_WAKE: 'next-step-sweep-wake',
	/**
	 * Gates the default on silence for decision cards (bet [Agents take the lead](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/1a8c343f-7fda-4940-8d73-750f307984ef),
	 * task [Let decision cards carry a default on silence](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/bcfed848-7a51-418e-a5d0-172999385c9c)).
	 * Backend only, workspace-scoped: read with isFlagEnabledForWorkspace in routes/events.ts
	 * (off means a card that names a default is refused, so no agent is promised a wake that
	 * never comes) and in services/decision-default-wake.ts (off means no wake is started). The
	 * card line on web and iOS only draws for a card that names a default. Turn on only after the
	 * self-start limits (cap, back-off and daily budget) are live, because the wake goes through
	 * them. Retire once it is on for everyone.
	 */
	DECISION_DEFAULT: 'decision-default',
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
	 * Gates the agents in the top row of the iOS share sheet (task [Agents show as people in the iOS share sheet](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/e7484a53-3495-4654-b7c3-bded62fb9348)).
	 * iOS app only, actor-scoped: read by AppRuntime before the app donates an agent to iOS. Off
	 * means nothing new is donated and the row shows what it shows today. Retire once the row is
	 * on for everyone.
	 */
	IOS_SHARE_SUGGESTIONS: 'ios-share-suggestions',
	/**
	 * Gates the Model field in the trigger form (bet Choose the model per trigger and session,
	 * task Let a trigger carry a model). Frontend only: the form reads it once. Off means the form
	 * looks as it does today. The config field, the save check, the launch order and the MCP tools
	 * behind it are additive and inert until a trigger names a model. Retire once the field is on
	 * for everyone.
	 */
	TRIGGER_MODEL: 'trigger-model',
	/**
	 * Gates the optional one-tap reason after a Skip or Hold on a decision card in For You (bet
	 * [Mandates, autonomy and trace for every actor](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/a19a6c18-9859-462b-bea9-dbe369d51eb1),
	 * task Settle asks by rule first). Frontend only: read once, in the For You route. Off means the
	 * receipt after a Skip or Hold looks as it does today. The endpoint behind it is additive and
	 * safe with the flag off. Retire once the reasons are on for everyone.
	 */
	DECISION_REASON: 'decision-reason',
	/**
	 * Gates the Why page (bet [Mandates, autonomy and trace for every actor](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/a19a6c18-9859-462b-bea9-dbe369d51eb1),
	 * task [Build the Why page](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/998db28b-a970-4cdf-a5e0-384216465d8b)):
	 * the screen that shows what started a gate decision, which rule applied, the checks, who
	 * decided and the result, with Replay and the Nobody watching filter. Web and iOS, actor-scoped:
	 * the two web routes read it once each, and the iOS app reads it before it shows the screen.
	 * Off means no page opens. The three routes behind it are read only and safe with the flag off.
	 * Retire once the page is on for everyone.
	 */
	WHY_PAGE: 'why-page',
	/**
	 * Gates the one autonomy page in Settings (bet [Mandates, autonomy and trace for every actor](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/a19a6c18-9859-462b-bea9-dbe369d51eb1),
	 * task [Build one page for the ladder](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/67df0b05-8ad6-4e19-8caf-9bf87d364287)):
	 * the ladder per tool group, every exception row with its effective answer, the floors, the
	 * checker's agreement per kind, the standing-rule offers and the pilot cap. Web, actor-scoped:
	 * the route and the Settings nav read it once. Off means no page and no nav item. The routes
	 * behind it are additive: a read, a row write, a revoke and a read-only preview. Retire once the
	 * page is on for everyone.
	 */
	MANDATES_PAGE: 'mandates-page',
	/**
	 * Caps the pushes an agent causes at 5 a day for the person (bet Mandates, autonomy and trace
	 * for every actor, task 5). Ask cards (needs_you) and a person's own messages are never
	 * counted or held back. Backend only, actor-scoped on the person the push is for: read once per
	 * notification in services/notification-push.ts and passed into evaluatePush. Off means the
	 * pushes behave exactly as before. A held push stays in the app. Retire once it is on for
	 * everyone.
	 */
	PUSH_DAY_CAP: 'push-day-cap',
	/**
	 * Gates the startup checklist for a newly created agent (bet [Onboarding checklist on
	 * install](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/f5e28544-4ef2-4810-8748-0d9295f69400)):
	 * after the hello, one parent task and six child tasks are made with the new agent as driver
	 * and the agent is started on them, and its own opener replaces the scanned steps message.
	 * Backend only, workspace-scoped: read with isFlagEnabledForWorkspace in
	 * services/agent-intro.ts. Off means the hello and the scan follow-up work as they do today.
	 * Retire once it is on for everyone.
	 */
	AGENT_STARTUP_CHECKLIST: 'agent-startup-checklist',
	/**
	 * Gates the Filter button and editable filter pills on the Items page, and the slimmer Display
	 * panel that goes with them (bet: Items filter bar). Actor-scoped, frontend only: the Items
	 * route reads it once. Off means Items looks as it does today, with filters inside Display.
	 * Retire once it is on for everyone.
	 */
	ITEMS_FILTER_BAR: 'items-filter-bar',
	/**
	 * Gates the description length warning in the skill editor and the token count on each row of
	 * Settings, Skills (task Cap skill description length and show cost). Actor-scoped, frontend
	 * only: the skills page reads it once. Off means the page looks as it does today. Nothing is
	 * blocked and no stored skill changes. Retire once it is on for everyone.
	 */
	SKILL_DESCRIPTION_COST: 'skill-description-cost',
	/**
	 * Gates the on-demand MCP tool loader on the workspace custom_llm route (task Tool loader for
	 * workspace custom LLM route). Backend only, workspace-scoped: read with
	 * isFlagEnabledForWorkspace in lib/llm-routing.ts when the custom route's env is built. On
	 * means the session gets MASKIN_TOOL_LOADER=1 and sends MCP tools by name, with load_tool to
	 * bring in a definition. Off means the custom route env is exactly what it was. The funded
	 * route keeps its own switch (MASKIN_FALLBACK_TOOL_LOADER). Retire once the loader is on for
	 * every custom route workspace.
	 */
	CUSTOM_LLM_TOOL_LOADER: 'custom-llm-tool-loader',
	/**
	 * Gates the EU-only toggle (and its AWS region and Bedrock token fields) in the custom model
	 * endpoint card in Settings, Keys. Actor-scoped, frontend only: the card reads it with
	 * useFeatureFlag. A workspace that already has EU-only saved always sees the toggle, whatever
	 * this says. Off means the card looks as it does today. The setting behind it (custom_llm.eu_only)
	 * is additive and does nothing until an admin of an enterprise workspace switches it on. Retire
	 * once the toggle is on for everyone.
	 */
	EU_ONLY_MODEL_ROUTE: 'eu-only-model-route',
	/**
	 * Gates the possible-duplicate notice on the item page (bet [Warn about duplicates when creating](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/3a3da1cc-783b-4329-85bb-7db5730ce31f)):
	 * a line under the title with the other item and Confirm and Remove buttons. Actor-scoped,
	 * frontend only: the item page reads it once, in the shell. Off means the page looks as it does
	 * today. The endpoint behind it (POST /api/relationships/:id/confirm) is additive and does
	 * nothing until a duplicates link carries the pending flag. Retire once the notice is on for
	 * everyone.
	 */
	CONFIRM_DUPLICATE: 'confirm-duplicate',
	/**
	 * Gates Continue with Google on the sign-up and login pages (bet [Social and passkey sign-in](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/e6d0f0e1-6af1-4b3b-b51a-713ed3aa3b73),
	 * task Let people sign in with Google). Signed-out scope: nobody is signed in when the page
	 * decides, so it is read with isSignupFlagEnabled (FF_SIGNUP_FEATURES), once, in
	 * routes/auth-google.ts. The web pages ask GET /api/auth/google/config and the start and
	 * callback routes answer 404 while it is off. Off means both pages look as they do today. The
	 * identity table behind it is the groundwork task's and is inert until a Google sign-in links a
	 * row. Needs GOOGLE_SIGNIN_CLIENT_ID and GOOGLE_SIGNIN_CLIENT_SECRET too. Retire once Google
	 * sign-in is on for everyone.
	 */
	GOOGLE_SIGN_IN: 'google-sign-in',
	/**
	 * Gates Continue with Microsoft on the sign-up and login pages (bet [Social and passkey sign-in](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/e6d0f0e1-6af1-4b3b-b51a-713ed3aa3b73),
	 * task Let people sign in with Microsoft). Signed-out scope, same as google-sign-in: read with
	 * isSignupFlagEnabled (FF_SIGNUP_FEATURES), once, in routes/auth-microsoft.ts. The web pages ask
	 * GET /api/auth/microsoft/config and the start and callback routes answer 404 while it is off.
	 * Off means both pages look as they do today. Needs MICROSOFT_SIGNIN_CLIENT_ID and
	 * MICROSOFT_SIGNIN_CLIENT_SECRET too, and the app registration must add the xms_edov optional
	 * claim to the ID token: without it no Microsoft email counts as verified, so nobody can sign up
	 * or join an account. Retire once Microsoft sign-in is on for everyone.
	 */
	MICROSOFT_SIGN_IN: 'microsoft-sign-in',
	/**
	 * Gates Continue with Apple on the sign-up and login pages (bet [Social and passkey sign-in](https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/e6d0f0e1-6af1-4b3b-b51a-713ed3aa3b73),
	 * task Let people sign in with Apple). Signed-out scope, like google-sign-in: read with
	 * isSignupFlagEnabled (FF_SIGNUP_FEATURES), once, in routes/auth-apple.ts. The web pages ask
	 * GET /api/auth/apple/config and the start and callback routes answer 404 while it is off. Off
	 * means both pages look as they do today. Needs APPLE_SIGNIN_SERVICES_ID, APPLE_SIGNIN_TEAM_ID,
	 * APPLE_SIGNIN_KEY_ID and APPLE_SIGNIN_PRIVATE_KEY too. Retire once Apple sign-in is on for
	 * everyone.
	 */
	APPLE_SIGN_IN: 'apple-sign-in',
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
