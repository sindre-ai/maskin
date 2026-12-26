import { z } from 'zod'

/**
 * Protokol (the standalone decision-log app) linked to one Maskin workspace. The cloud service opens
 * `/connect/protokol` in the browser, an owner or admin picks a workspace, and the service trades a one-time code
 * for a webhook URL and signing secret (same handshake as Skjald's one-click connect). After that each decision a
 * person logs is pushed as a signed message and becomes one `decision` object marked self-reported.
 */

/** The only places the connect code may be sent. ASSUMED path: the Protokol cloud service is not built yet. */
export const PROTOKOL_CONNECT_REDIRECT_URIS: readonly string[] = [
	'https://protokol.vaerksted.ai/connect/maskin',
]

export const protokolConnectAuthorizeBodySchema = z.object({
	state: z.string().min(8).max(256),
	redirect_uri: z.string().max(200),
	/** PKCE S256: base64url(SHA-256(code_verifier)), always 43 characters. */
	code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
	code_challenge_method: z.literal('S256'),
})

export const protokolConnectAuthorizeResponseSchema = z.object({
	/** The Protokol redirect with `?code=…&state=…`: where the page sends the browser. */
	redirect_url: z.string(),
	workspace_name: z.string(),
})

export const protokolConnectExchangeBodySchema = z.object({
	code: z.string().min(20).max(200),
	code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
})

export const protokolConnectExchangeResponseSchema = z.object({
	webhook_url: z.string(),
	secret: z.string(),
	workspace_name: z.string(),
	/**
	 * The Maskin user (actor) id of the person who approved the link. Protokol Cloud keeps it on that person's account
	 * row so a later merge of the two accounts is a small migration. Never used to match anyone: the link trusts only
	 * the logged-in person who approved.
	 */
	maskin_user_id: z.string().uuid(),
})

export const PROTOKOL_COLOURS = ['green', 'amber', 'red'] as const
export const PROTOKOL_FACTOR_LEVELS = ['low', 'medium', 'high'] as const
/** The decision record's statuses, as the Decision ledger spec names them. */
export const PROTOKOL_DECISION_STATUSES = ['decided', 'review_due', 'checked', 'reversed'] as const

/** Five risk factors, each low, medium or high. Categories only, never text. */
export const protokolFactorsSchema = z.object({
	risk: z.enum(PROTOKOL_FACTOR_LEVELS),
	money: z.enum(PROTOKOL_FACTOR_LEVELS),
	people_affected: z.enum(PROTOKOL_FACTOR_LEVELS),
	impact: z.enum(PROTOKOL_FACTOR_LEVELS),
	hard_to_undo: z.enum(PROTOKOL_FACTOR_LEVELS),
})

/**
 * One Protokol record, record format version 1. `record_id` is Protokol's own id and what a later update matches on.
 * Free text is only what the person logged: no chat text, nothing found automatically.
 */
export const protokolDecisionPayloadSchema = z.object({
	record_id: z.string().min(1).max(200),
	format_version: z.number().int().min(1).max(1000),
	what: z.string().min(1).max(2000),
	decider: z.string().min(1).max(200),
	assumptions: z.array(z.string().max(1000)).max(50).default([]),
	reversal_criteria: z.string().max(2000).nullish(),
	review_date: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/)
		.nullish(),
	outcome: z.enum(['good', 'bad', 'mixed']).nullish(),
	allowed_by: z.string().max(500).nullish(),
	colour: z.enum(PROTOKOL_COLOURS),
	factors: protokolFactorsSchema,
	status: z.enum(PROTOKOL_DECISION_STATUSES).default('decided'),
})

export type ProtokolDecisionPayload = z.infer<typeof protokolDecisionPayloadSchema>
