import { type KeySitesConfig, parseKeySite, resolveKeySites } from '@maskin/shared'

/**
 * Hidden saved keys (bet "Keys stay outside the agent's box", task "Hide saved keys behind allowed
 * sites"). With the workspace switch on, a launched session's environment holds no real saved key
 * and no real token named in a tool server's settings. Each is declared to the sandbox engine with
 * the sites it may go to; the box sees a stand-in, and the engine swaps the real value in on https
 * calls to those sites only.
 *
 * Pure: takes the launch environment and says what moves out of it. The caller sends the result to
 * apps/agent-server, which hands the values to the engine.
 */

/** One key the box must not hold, with where its real value may go. */
export interface HiddenSecret {
	name: string
	value: string
	/** Host names or *.domain, https only. */
	hosts: string[]
	query?: true
	body?: true
}

/** What the launch knows about a saved key beyond its value. */
export interface SavedKeyMeta {
	/** The provider id stored on the row: a service the scanner recognised, or custom. */
	provider: string | null
	/** The row's config, where the owner's allowed sites live. */
	config: KeySitesConfig | null
}

export type RealKeyReason =
	/** The workspace switch is off: every key stays as it is today. */
	| 'switch_off'
	/** A saved key with no sites and no recognised service. */
	| 'needs_sites'
	/** A saved key with a plain-http site: the engine cannot swap into plain http. */
	| 'plain_http'
	/** A token named in a tool server's settings whose server is not an https address. */
	| 'tool_server_not_https'
	/** A platform key whose address is plain http (local development): the engine cannot swap into it. */
	| 'platform_not_https'

export interface LaunchKeyPlan {
	/** The launch environment with every hidden key removed. */
	env: Record<string, string>
	secrets: HiddenSecret[]
	/** Keys that stay in the box with their real value, and why. Names only. */
	keptReal: Array<{
		name: string
		kind: 'saved_key' | 'tool_token' | 'platform_key'
		reason: RealKeyReason
	}>
	/** The one launch log line's fields. */
	counts: LaunchKeyCounts
}

export interface LaunchKeyCounts {
	/** Whether the workspace switch was on for this launch. */
	switch: 'on' | 'off'
	/** Stand-ins in the box: keys declared to the engine. */
	standIns: number
	/** Real third-party keys in the box (saved keys and tool-server tokens). Target 0 for covered kinds. */
	realKeys: number
	realSavedKeys: number
	realToolTokens: number
	/** Of the real keys: the Maskin session key and the Claude token, when they stay real. */
	realPlatformKeys: number
	/** Of the real saved keys: how many are marked "needs sites" or plain http. */
	needsSites: number
	plainHttp: number
}

export interface PlanLaunchKeysInput {
	/** Is the per-workspace switch on? Off: nothing moves and the environment is returned as it is. */
	enabled: boolean
	env: Record<string, string>
	/** Saved keys in `env`, by env var name. */
	savedKeys: ReadonlyMap<string, SavedKeyMeta>
	/**
	 * Tokens in `env` that are there because a tool server's settings name them (a provider's
	 * token variable), by env var name.
	 */
	toolTokenNames: ReadonlySet<string>
	/** Every tool server map that reaches the box (agent and session), as stored JSON. */
	servers: readonly unknown[]
	/**
	 * Keys the platform puts in the box itself (the Maskin session key, the Claude token), by env
	 * var name, each with the https host it may go to. Null hosts: no https address to declare.
	 */
	platformKeys?: ReadonlyArray<{ name: string; hosts: string[] | null }>
}

/** Where the Maskin session key may go: the https host of the Maskin API address, else null. */
export function hostsForMaskinApi(apiUrl: string): string[] | null {
	if (!apiUrl.startsWith('https://')) return null
	const parsed = parseKeySite(apiUrl)
	return parsed.kind === 'https' && !parsed.host.startsWith('*.') ? [parsed.host] : null
}

/**
 * The hosts the Claude login token may go to. Run 2 of the key test proved api.anthropic.com. Any
 * other host Claude Code needs with this token is added here once the throwaway-box run has listed
 * them: a stand-in sent anywhere else is blocked by the engine, not leaked.
 */
export const CLAUDE_TOKEN_HOSTS: readonly string[] = ['api.anthropic.com']

/**
 * The https host a tool server entry calls, when it is an http entry with an https url. Anything
 * else (a command-line server, a plain http url, a url with a variable in the host) gives null,
 * because the engine cannot be told where such a token goes.
 */
function httpsHostOfEntry(entry: unknown): string | null {
	if (!entry || typeof entry !== 'object') return null
	const url = (entry as Record<string, unknown>).url
	if (typeof url !== 'string' || !url.startsWith('https://')) return null
	const parsed = parseKeySite(url)
	return parsed.kind === 'https' && !parsed.host.startsWith('*.') ? parsed.host : null
}

/**
 * The sites a token named in tool server settings may go to: the https hosts of every server
 * entry that names it. Null when no entry names it, or when any entry that does is not an https
 * address (that token then stays as it is today, and is counted).
 */
export function hostsForToolToken(envName: string, servers: readonly unknown[]): string[] | null {
	const needle = `\${${envName}}`
	const hosts = new Set<string>()
	for (const map of servers) {
		if (!map || typeof map !== 'object') continue
		for (const entry of Object.values(map as Record<string, unknown>)) {
			if (!JSON.stringify(entry ?? null).includes(needle)) continue
			const host = httpsHostOfEntry(entry)
			if (host === null) return null
			hosts.add(host)
		}
	}
	return hosts.size > 0 ? [...hosts] : null
}

export function planLaunchKeys(input: PlanLaunchKeysInput): LaunchKeyPlan {
	const env = { ...input.env }
	const secrets: HiddenSecret[] = []
	const keptReal: LaunchKeyPlan['keptReal'] = []

	for (const [name, meta] of input.savedKeys) {
		const value = input.env[name]
		if (value === undefined) continue
		const resolved = resolveKeySites(meta.provider, meta.config)
		if (input.enabled && resolved.status === 'sites' && value.length > 0) {
			secrets.push({
				name,
				value,
				hosts: resolved.hosts,
				...(resolved.query && { query: true as const }),
				...(resolved.body && { body: true as const }),
			})
			delete env[name]
		} else {
			keptReal.push({
				name,
				kind: 'saved_key',
				reason: !input.enabled
					? 'switch_off'
					: resolved.status === 'plain_http'
						? 'plain_http'
						: 'needs_sites',
			})
		}
	}

	for (const name of input.toolTokenNames) {
		const value = input.env[name]
		if (value === undefined) continue
		const hosts = input.enabled ? hostsForToolToken(name, input.servers) : null
		if (hosts && value.length > 0) {
			secrets.push({ name, value, hosts })
			delete env[name]
		} else {
			keptReal.push({
				name,
				kind: 'tool_token',
				reason: input.enabled ? 'tool_server_not_https' : 'switch_off',
			})
		}
	}

	for (const { name, hosts } of input.platformKeys ?? []) {
		const value = input.env[name]
		if (value === undefined) continue
		if (input.enabled && hosts && hosts.length > 0 && value.length > 0) {
			secrets.push({ name, value, hosts })
			delete env[name]
		} else {
			keptReal.push({
				name,
				kind: 'platform_key',
				reason: input.enabled ? 'platform_not_https' : 'switch_off',
			})
		}
	}

	const realSaved = keptReal.filter((k) => k.kind === 'saved_key')
	const realTool = keptReal.filter((k) => k.kind === 'tool_token')
	const counts: LaunchKeyCounts = {
		switch: input.enabled ? 'on' : 'off',
		standIns: secrets.length,
		realKeys: keptReal.length,
		realSavedKeys: realSaved.length,
		realToolTokens: realTool.length,
		realPlatformKeys: keptReal.length - realSaved.length - realTool.length,
		needsSites: realSaved.filter((k) => k.reason === 'needs_sites').length,
		plainHttp: realSaved.filter((k) => k.reason === 'plain_http').length,
	}
	return { env, secrets, keptReal, counts }
}
