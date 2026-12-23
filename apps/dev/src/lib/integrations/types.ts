// ── Auth configs ────────────────────────────────────────────────────────────

/**
 * One extra value a customer types next to their app id, for a tool that lives at a different
 * address for every customer (a Looker instance, a Microsoft tenant). Stored in the same row as the
 * app id, not secret. The tool's sign-in, token, revoke and server addresses carry {value} where it
 * goes. Checked as a plain host name or tenant id before it is saved and before each use.
 */
export interface CustomerValueConfig {
	/** The field's label in Settings, for example "Looker instance address". */
	label: string
	placeholder: string
	help?: string
	/** host: a public host name. tenant: a Microsoft tenant id (GUID) or its domain. */
	kind: 'host' | 'tenant'
	/** host only: the vendor's own domains. A host that does not end in one of them is refused. */
	hostSuffixes?: string[]
}

export interface OAuth2Config {
	authorizationUrl: string
	tokenUrl: string
	/** Defaults to tokenUrl if not set */
	refreshUrl?: string
	revokeUrl?: string
	scopes: string[]
	/** Enable PKCE (S256 code challenge). Default: false */
	pkce?: boolean
	/**
	 * How to send client credentials on token exchange. Default: 'client_secret_post'.
	 * 'none' is a public client (PKCE, no secret): only client_id is sent and clientSecretEnv is not used.
	 */
	tokenAuthMethod?: 'client_secret_post' | 'client_secret_basic' | 'none'
	/** Extra params appended to the authorization URL (e.g. Reddit: { duration: 'permanent' }) */
	extraAuthParams?: Record<string, string>
	/** Extra params added to token exchange request body */
	extraTokenParams?: Record<string, string>
	/**
	 * The vendor lets only a customer's own admin create the sign-in app. Settings then asks the
	 * workspace to paste that app's id and secret before Connect, and every sign-in and refresh
	 * for the workspace uses it. Without it, a workspace's saved app is never read.
	 */
	customerApp?: boolean
	/**
	 * With customerApp: the tool also lives at an address that differs per customer. Settings asks
	 * for it with the app id, and {value} in this config's URLs and in mcp.server.url is replaced by
	 * it. With tokenAuthMethod 'none' the app has no secret and the form does not ask for one.
	 */
	customerValue?: CustomerValueConfig
	/**
	 * Env var name for OAuth client ID. Server-wide app. A workspace's own app (customerApp) wins
	 * over it when one is saved.
	 */
	clientIdEnv: string
	/** Env var name for OAuth client secret. Leave out when tokenAuthMethod is 'none'. */
	clientSecretEnv?: string
}

export interface ApiKeyConfig {
	headerName: string
	headerPrefix?: string
	envKeyName?: string
}

export type AuthConfig =
	| { type: 'oauth2'; config: OAuth2Config }
	| { type: 'oauth2_custom' }
	| { type: 'api_key'; config: ApiKeyConfig }
	/**
	 * No OAuth redirect and no outbound-callable API key — Maskin mints the
	 * credential handshake itself (a routing token + a place to paste a
	 * provider-generated secret) instead of consuming one from the provider.
	 * See providers/skjald for the reference implementation.
	 */
	| { type: 'manual' }

// ── Webhook config ─────────────────────────────────────────────────────────

export interface WebhookConfig {
	/** Header containing the signature (e.g. 'x-hub-signature-256') */
	signatureHeader: string
	signatureScheme: 'hmac-sha256' | 'hmac-sha1' | 'timestamp'
	/** Prefix before the hex digest (e.g. 'sha256=' for GitHub) */
	signaturePrefix?: string
	/** How the HMAC digest is written: 'hex' (default) or 'base64'. Applies to all three schemes. */
	digestEncoding?: 'hex' | 'base64'
	/** Env var name for the webhook signing secret */
	secretEnv: string
	/** Header containing the event type (e.g. 'x-github-event') */
	eventTypeHeader?: string
	/** Header containing the timestamp (required for 'timestamp' scheme, e.g. 'x-slack-request-timestamp') */
	timestampHeader?: string
	/** Header containing the timestamp-based signature (required for 'timestamp' scheme, e.g. 'x-slack-signature') */
	timestampSignatureHeader?: string
	/**
	 * Template for the signing base string. Use `{timestamp}` and `{body}` placeholders.
	 * Required for 'timestamp' scheme. Example: 'v0:{timestamp}:{body}'
	 */
	timestampBodyTemplate?: string
	/**
	 * Prefix prepended to the computed HMAC hex digest for comparison.
	 * Used with 'timestamp' scheme. Example: 'v0='
	 */
	timestampSignaturePrefix?: string
}

// ── MCP config ─────────────────────────────────────────────────────────────

export interface StdioMcpServer {
	type: 'stdio'
	command: string
	args: string[]
	env?: Record<string, string>
}

export interface HttpMcpServer {
	type: 'http'
	url: string
	headers?: Record<string, string>
}

export type McpServerSpec = StdioMcpServer | HttpMcpServer

export interface McpConfig {
	/** Env var the MCP server reads for its auth token. */
	envKey: string
	/**
	 * Legacy stdio metadata kept for symmetry with first-party MCP presets in
	 * the frontend. Not read at runtime — session-manager only consumes envKey
	 * and (when autoInject is set) `server`.
	 */
	command?: string
	args?: string[]
	/**
	 * When true, session-manager merges `server` into MCP_SERVERS_JSON for any
	 * workspace with an active integration of this provider — no per-agent
	 * MCP config required. Use for providers that act as workspace-level data
	 * pipes (e.g. PostHog feeding the Synthesizer) rather than tools a human
	 * opts into per agent.
	 */
	autoInject?: boolean
	/**
	 * The canonical MCP server spec for this provider — the exact JSON that
	 * belongs under an agent's `tools.mcpServers.<provider>`.
	 *
	 * Required for every provider that declares `mcp`, **independently of
	 * `autoInject`**. `autoInject` only decides whether session-manager attaches
	 * it automatically; the spec itself must always be stated, because
	 * `GET /api/integrations/providers` serves it as the discovery answer to
	 * "what do I write to give an agent this integration's tools?".
	 *
	 * Without it an opt-in provider is invisible to every non-browser client:
	 * the OAuth handshake completes, the token env var is injected, and the
	 * agent still gets zero tools with nothing to explain why. `command`/`args`
	 * above are NOT a substitute — nothing reads them at runtime.
	 *
	 * The single exemption is `github`, whose server entries are named per
	 * installation with literal tokens, so no one spec describes them; see the
	 * comment in providers/github/config.ts. The route test enumerating which
	 * providers carry a `server` is what holds that line.
	 */
	server?: McpServerSpec
	/**
	 * Extra headers the gateway sends upstream when the calling agent's access is Read, so a
	 * server with its own read-only switch is held to it as well as to the gateway's refusal of
	 * write tools. Only read by the gateway; ignored for a provider that is not in GATEWAY_PROVIDERS.
	 */
	readOnlyHeaders?: Record<string, string>
	/**
	 * How an agent's `tools.mcpServers.<key>` entry for this provider is
	 * recognised. Omit for the common case: one shared entry that is exactly
	 * `server`. A provider that declares `mcp` must carry either `server` or a
	 * non-shared `entry` — a contract test fails otherwise, because an entry
	 * nothing can recognise is an entry that disconnect leaves behind on every
	 * agent.
	 */
	entry?: McpEntryDeclaration
}

/** The fields of an `integrations` row that an entry declaration reads. */
export interface McpEntryOwner {
	config: unknown
	unipileAccSlug: string | null
}

/**
 * Where a provider's entries sit on an agent, stated as data beside the rest
 * of the provider config rather than in a second list (integrations-mcp.md,
 * "Explicitly rejected").
 *
 * - `shared`: one entry for the whole provider. It outlives any single
 *   connection, so it is only removed when no other active integration of the
 *   provider still needs it.
 * - `per-identity`: one entry per credential identity, served by this API at
 *   `{urlPath}/{instanceSlug}` (LinkedIn). `slugPrefix` is the part of the slug
 *   one credential owns, null when it never enumerated an identity.
 * - `per-installation`: one stdio entry per installation (GitHub), recognised
 *   by the env var it reads its token from. `envKey` is that variable's name,
 *   null when the row names no owner.
 */
export type McpEntryDeclaration =
	| { kind: 'shared' }
	| {
			kind: 'per-identity'
			urlPath: string
			slugPrefix: (owner: McpEntryOwner) => string | null
	  }
	| { kind: 'per-installation'; envKey: (owner: McpEntryOwner) => string | null }

// ── Events ─────────────────────────────────────────────────────────────────

export interface EventDefinition {
	entityType: string
	actions: string[]
	label: string
}

export interface NormalizedEvent {
	entityType: string
	action: string
	installationId: string
	data: Record<string, unknown>
}

/** Declarative event mapping: provider event key → normalized event */
export interface EventMapping {
	[providerEventKey: string]: {
		entityType: string
		action: string
	}
}

// ── Deliverables ───────────────────────────────────────────────────────────

/**
 * One field an object of a deliverable kind carries in `metadata`.
 * `recipients` is a comma separated list of "Name <address>" or bare addresses;
 * `text` is a single line. The body is never a field: it is the object's content.
 * A `text` field with no `slot` shows as a labelled detail line ("Posting as", "Channel").
 */
export interface DeliverableField {
	key: string
	label: string
	type: 'recipients' | 'text'
	required?: boolean
	/** Longest accepted value, in characters. */
	maxLength?: number
	/** Which side of the message a `recipients` field is. Defaults to `to`. */
	role?: 'to' | 'cc'
	/** For `recipients`: each entry must be an email address. Others (a LinkedIn profile) are not checked. */
	address?: 'email'
	/**
	 * Which part of the preview a `text` field fills: the `subject`, or the `context` (what
	 * the draft answers, shown above the text and never sent). `hidden` keeps a field the
	 * send tool needs (a conversation id) off the card. `author` and `headline` fill the
	 * author line of a post preview and, like `context`, are not part of what is approved.
	 * A `text` field with no slot is a detail line.
	 */
	slot?: 'subject' | 'context' | 'hidden' | 'author' | 'headline'
	/** Not required to send, but worth a warning on the card when empty. */
	recommended?: boolean
}

/**
 * A second way for an object to be of a deliverable kind, for objects an agent already
 * writes without `metadata.kind`: every pair must match the object's `metadata`.
 * A sales task filed with `channel: "linkedin_dm"` and a LinkedIn post filed with
 * `content_type: "linkedin_post"` are not given a kind.
 */
export interface DeliverableMatch {
	key: string
	value: string
}

/**
 * Where the text that goes out sits inside the object's content, for content that carries
 * more than the message (a header of account, voice and angle above the post). The
 * preview shows only what lies between the `start` line and the `end` line.
 */
export interface DeliverableBodyBlock {
	start: string
	end?: string
}

/**
 * Something an agent can draft for a person to review and an integration can deliver
 * (an email, a LinkedIn message, a Slack post). Declared next to the provider's other
 * config so the preview a person sees, the validation an agent is held to and the send
 * tool all derive from one place. An object opts in with `metadata.kind = <kind>`.
 */
export interface DeliverableKind {
	/** The value of `metadata.kind`. Unique across providers: "email", "linkedin_message". */
	kind: string
	/** Shown above the text: "Email". */
	label: string
	fields: DeliverableField[]
	/** Also treat an object as this kind when all of these pairs match its metadata. An explicit `metadata.kind` always wins. */
	alsoMatches?: DeliverableMatch[]
	/** Read the message from a block of the content instead of all of it. */
	bodyBlock?: DeliverableBodyBlock
	/** Longest body the channel takes, in characters. */
	bodyMaxLength?: number
	/**
	 * A post that carries pictures or video. Its preview lists them in `media`, read from
	 * `metadata.attachment_file_ids` and from the files attached to the object.
	 */
	showsMedia?: boolean
	/**
	 * A reply must say where it goes. When `whenFiled` is filed, at least one of `oneOf` must
	 * be filed too, or the draft is incomplete and `label` is listed as missing.
	 */
	requireOneOf?: { whenFiled: string; oneOf: string[]; label: string }
	/** Name of the MCP tool that delivers it. Named in the preview's warnings and in agent docs. Absent when a person or an agent sends it by hand (no integration). */
	sendTool?: string
}

// ── Provider config ────────────────────────────────────────────────────────

export interface ProviderConfig {
	name: string
	displayName: string
	description?: string
	logoUrl?: string
	auth: AuthConfig
	webhook?: WebhookConfig | { type: 'custom' }
	events?: {
		definitions: EventDefinition[]
		mapping?: EventMapping
	}
	mcp?: McpConfig
	/** What agents can draft for review through this provider. See {@link DeliverableKind}. */
	deliverables?: DeliverableKind[]
	/** How to display externalId in the integrations UI. 'email' → "Connected as <id>", 'installation' (default) → "Connected · Installation <id>" */
	externalIdDisplay?: 'email' | 'installation'
}

// ── Custom handler interfaces ──────────────────────────────────────────────

export interface StoredCredentials {
	accessToken?: string
	refreshToken?: string
	/** OAuth client id, for providers whose client is registered per-install (RFC 7591). */
	clientId?: string
	/** Unix timestamp in milliseconds */
	expiresAt?: number
	scope?: string
	tokenType?: string
	[key: string]: unknown
}

/**
 * Write-back channel handed to {@link CustomAuthHandler.getAccessToken} so a
 * handler that performs a stateful refresh (rotating `refresh_token`, moving
 * `expires_at`) can persist the result. Handlers that mint a stateless token on
 * every call (GitHub App installation tokens) simply ignore it.
 */
export interface CustomAuthContext {
	integrationId: string
	/** Encrypt + store the updated credentials and write the audit event. */
	persistCredentials(credentials: StoredCredentials): Promise<void>
	/**
	 * Run `fn` while holding a database lock for this integration, handing it the
	 * credentials as stored right now. For providers whose refresh token is burned
	 * when used: the in-process dedupe in {@link TokenManager} only covers one
	 * server, and two servers renewing at once would spend the same token. Read
	 * what `fn` is given, not the credentials passed to `getAccessToken`, which
	 * may be stale by the time the lock is won.
	 */
	withRefreshLock<T>(fn: (current: StoredCredentials) => Promise<T>): Promise<T>
}

export interface CustomAuthHandler {
	/**
	 * Build the provider's authorize/install URL.
	 *
	 * `redirectUri` is the callback URL the route derived for this request (via
	 * `resolvePublicOrigin`) — handlers that must send a redirect URI to the
	 * provider MUST use it rather than re-deriving one, so every provider agrees
	 * on the origin the callback is actually served from. Handlers whose provider
	 * has the redirect URI pre-registered (GitHub App) can ignore it.
	 */
	getInstallUrl(state: string, redirectUri: string): string | Promise<string>
	/**
	 * Exchange the provider's callback for credentials.
	 *
	 * `redirectUri` is the same value the route passed to `getInstallUrl`, handed
	 * back so a handler can echo it at token exchange (OAuth2 requires it to
	 * match byte-for-byte) without stashing it in the `state` envelope. Handlers
	 * that do not need it can ignore it.
	 */
	handleCallback(params: Record<string, string>, redirectUri: string): Promise<StoredCredentials>
	/**
	 * Mint or return a usable access token.
	 *
	 * `ctx` is always supplied by {@link TokenManager}. It is required rather than
	 * optional so a handler performing a *stateful* refresh cannot silently drop
	 * the rotated `refresh_token` via an optional-chained persist call — that
	 * failure strands the integration permanently and logs nothing. Handlers that
	 * mint a stateless token per call (GitHub App installation tokens) may
	 * declare fewer parameters and ignore it.
	 */
	getAccessToken(credentials: StoredCredentials, ctx: CustomAuthContext): Promise<string>
}

export type CustomEventNormalizer = (
	payload: unknown,
	headers: Record<string, string>,
) => NormalizedEvent | null

// ── Resolved provider (returned by registry) ──────────────────────────────

export interface ResolvedProvider {
	config: ProviderConfig
	customAuth?: CustomAuthHandler
	customNormalizer?: CustomEventNormalizer
	/** Override token response parsing for providers with non-standard format */
	parseTokenResponse?: (raw: unknown) => Partial<StoredCredentials>
	/** Custom webhook signature verification. Required when webhook type is 'custom'. */
	customWebhookVerifier?: (
		body: string,
		headers: Record<string, string>,
	) => boolean | Promise<boolean>
	/**
	 * Resolve a stable external ID after OAuth2 token exchange.
	 * Must return the same ID that extractInstallationId() will find in webhook payloads.
	 * Only needed for providers that receive webhooks via standard OAuth2 (not oauth2_custom).
	 */
	resolveExternalId?: (credentials: StoredCredentials) => Promise<string>
	/**
	 * Pre-handler for webhook payloads. Runs after signature verification but before normalization.
	 * Return a Response to short-circuit normal processing (e.g. Slack url_verification challenge).
	 */
	webhookPreHandler?: (
		payload: unknown,
		headers: Record<string, string>,
	) => { body: unknown; status?: number } | null
	/**
	 * Return a stable per-delivery ID extracted from a verified webhook payload
	 * (and/or headers). Used to deduplicate provider retries: the route claims a
	 * row in `webhook_deliveries` keyed on (provider, external_id) before
	 * processing, so a retry with the same ID short-circuits with 200 OK.
	 * Return null to opt out of dedup for this delivery.
	 */
	extractDeliveryId?: (payload: unknown, headers: Record<string, string>) => string | null
	/**
	 * Resolve the installationId used to match an integrations row, when the
	 * webhook payload only carries an indirect identifier (e.g. Google Meet
	 * delivers events tied to a People-id, but rows are keyed by host email).
	 * Runs after normalizeEvent + before the integrations WHERE lookup. Return
	 * null to skip this delivery. Providers whose normalizer already emits the
	 * matching external_id do not need this hook.
	 */
	resolveInstallationId?: (ctx: ResolveInstallationIdContext) => Promise<string | null>
	/**
	 * Run provider-specific work immediately after OAuth credentials are stored and the
	 * integration is activated (e.g. Gmail's users.watch call). Failures should be logged
	 * by the provider; the route catches and surfaces them as a redirect with an error param.
	 */
	postInstall?: (ctx: PostInstallContext) => Promise<void>
	/**
	 * Expand a single normalized webhook event into multiple events.
	 * Used when a provider's webhook is a notification pointer (e.g. Gmail Pub/Sub push
	 * → users.history.list returns N changes). Called once after normalization with the
	 * matching active integration; returns the events to insert. If absent, the route
	 * inserts the single normalized event as-is.
	 */
	webhookFanOut?: (ctx: WebhookFanOutContext) => Promise<NormalizedEvent[]>
	/**
	 * Process fan-out and event insert in the background after the delivery is
	 * claimed, so the webhook can ack within tight provider budgets (Slack: 3s)
	 * even when the fan-out does heavy work (file downloads). The delivery claim
	 * still runs synchronously so a provider retry that arrives before background
	 * work finishes is deduplicated as a duplicate, not double-processed.
	 */
	asyncProcessing?: boolean
	/**
	 * Run provider-specific cleanup before the integration is marked as revoked
	 * (e.g. Gmail's users.stop call so Google stops sending pushes immediately
	 * instead of waiting up to 7 days for the watch to expire). Implementations
	 * should be best-effort: errors must be caught internally so disconnect can
	 * always succeed.
	 */
	preDisconnect?: (ctx: PreDisconnectContext) => Promise<void>
}

export interface PostInstallContext {
	/** Drizzle Database instance — typed loosely to avoid circular deps with @maskin/db */
	db: unknown
	integrationId: string
	workspaceId: string
	credentials: StoredCredentials
}

export interface WebhookFanOutContext {
	db: unknown
	/** StorageProvider — typed loosely to avoid pulling @maskin/storage into this package */
	storage: unknown
	integrationId: string
	workspaceId: string
	normalized: NormalizedEvent
}

export interface PreDisconnectContext {
	db: unknown
	integrationId: string
	workspaceId: string
	credentials: StoredCredentials
	/**
	 * The provider-issued stable id for this credential — `integrations.external_id`
	 * (e.g. Unipile's `acc_01m2abxf…` for `linkedin-unipile`, Slack's `team_id`,
	 * GitHub's installation id). Passed through so provider `preDisconnect` hooks
	 * can call remote delete-account endpoints keyed on the id the provider owns,
	 * without re-selecting the integration row. `null` when the row landed as
	 * `pending` and never enumerated an external id.
	 */
	externalId: string | null
}

export interface ResolveInstallationIdContext {
	db: unknown
	provider: string
	normalized: NormalizedEvent
	payload: unknown
	headers: Record<string, string>
}

// ── Keychain: credentials returned by getCredential ────────────────────────

export interface HeaderMintContext {
	/** URL being called; an adapter may scope the headers it mints to it. */
	outboundTarget: string
	/** For adapter-side audit. */
	requestId: string
	/** An adapter may issue shorter-lived tokens. */
	ttlHint?: number
}

/**
 * Slot for Layer 1.6 external secret managers (1Password, Vault, AWS Secrets
 * Manager). Nothing implements it yet. An adapter is selected per credential by
 * integrations.metadata.adapterKind, so adding one changes no caller.
 */
export interface HeaderMintAdapter {
	readonly kind: `external:${string}`
	mint(integrationId: string, ctx: HeaderMintContext): Promise<Record<string, string>>
}

export interface DecryptedCredential {
	id: string
	workspaceId: string
	provider: string
	providerMode: 'registered' | 'byo_apikey' | 'byo_login' | 'byo_oauth'
	source: 'admin_ui' | 'chat_capture' | 'oauth_callback' | 'registry_install'
	/** The decrypted stored value. Env injection reads this; HTTP callers use getHeaders. */
	value: string
	credentialSource: 'vault' | `external:${string}`
	getHeaders(ctx: HeaderMintContext): Promise<Record<string, string>>
}
