import { createHash } from 'node:crypto'
import { type CustomMcpServer, isGatewayable } from './custom-mcp'
import {
	type ToolDefinition,
	type ToolPin,
	fingerprintTool,
	pinHash,
	pinTool,
} from './tool-fingerprint'

/**
 * The trust state of a custom tool server and the comparison that decides it. Pure: nothing here
 * reads a database or a network.
 *
 * Four states, one word each for the state stored and the words a person reads:
 *  - trusted   "Trusted": a person approved it and nothing has changed since.
 *  - unknown   "Not trusted yet": nobody has approved it.
 *  - changed   "Changed": it was trusted, a tool's text differs now (or a tool is new).
 *  - flagged   "Flagged": a person or an agent said do not use it. Only a person lifts it.
 * Nothing is ever labelled Verified or Safe: Trusted means a person decided, and who and when.
 */
export type TrustState = 'trusted' | 'unknown' | 'changed' | 'flagged'

export const TRUST_LABEL: Record<TrustState, string> = {
	trusted: 'Trusted',
	unknown: 'Not trusted yet',
	changed: 'Changed',
	flagged: 'Flagged',
}

type TrustFields = Pick<
	CustomMcpServer,
	| 'type'
	| 'command'
	| 'args'
	| 'url'
	| 'tool_pins'
	| 'tool_fingerprints'
	| 'changed_tools'
	| 'new_tools'
	| 'flagged_tools'
	| 'flagged'
	| 'trusted'
>

// ── A server that runs in the agent's container ────────────────────────────

/** Hash of the exact command and arguments. Any edit to either gives another hash. */
export function launchKey(server: Pick<CustomMcpServer, 'command' | 'args'>): string {
	return createHash('sha256')
		.update(JSON.stringify([server.command ?? null, server.args ?? []]))
		.digest('hex')
}

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

/**
 * True when the command names one exact version: an npm or Python package at a version, or a
 * container image at a digest or a numbered tag. Latest, a moving tag ("next", "stable") or no
 * version at all is not pinned, so it cannot be trusted: it would be a different program the next
 * time it starts. A command this cannot read as any of those is not pinned either.
 */
export function isPinnedLaunch(server: Pick<CustomMcpServer, 'command' | 'args'>): boolean {
	const command = (server.command ?? '').split('/').pop() ?? ''
	const args = server.args ?? []
	if (command === 'npx' || command === 'bunx' || command === 'pnpx' || command === 'yarn') {
		return args.some((a) => {
			const at = a.lastIndexOf('@')
			return at > 0 && SEMVER.test(a.slice(at + 1))
		})
	}
	if (command === 'uvx' || command === 'pipx') {
		return args.some((a) => /^[A-Za-z0-9._-]+(?:\[[^\]]*\])?(?:==|@)\d+\.\d+/.test(a))
	}
	if (command === 'docker' || command === 'podman') {
		return args.some(
			(a) =>
				/@sha256:[0-9a-f]{64}$/.test(a) ||
				(/^[a-z0-9][\w./-]*:\d[\w.-]*$/i.test(a) && !a.endsWith(':latest')),
		)
	}
	return false
}

// ── State ──────────────────────────────────────────────────────────────────

/** True when the server runs in the container, where its tool list is never seen here. */
export function runsInContainer(
	server: Pick<CustomMcpServer, 'type' | 'url' | 'command'>,
): boolean {
	return !isGatewayable({ type: server.type, url: server.url })
}

/** The state of a server, from what is stored on it. */
export function trustStateOf(server: TrustFields): TrustState {
	if (server.flagged || (server.flagged_tools ?? []).length > 0) return 'flagged'
	if (runsInContainer(server)) {
		const trusted = server.trusted
		if (!trusted) return 'unknown'
		// A trusted launch that is no longer the launch a person trusted, or was never pinned.
		if (!trusted.launch || trusted.launch !== launchKey(server)) return 'changed'
		return 'trusted'
	}
	if ((server.changed_tools ?? []).length > 0 || (server.new_tools ?? []).length > 0)
		return 'changed'
	if (!server.trusted || !server.tool_pins || Object.keys(server.tool_pins).length === 0) {
		return 'unknown'
	}
	return 'trusted'
}

/**
 * Whether the server may be attached to an agent at all. Only a server that runs in the
 * container is judged whole, here: a gated server is judged tool by tool at the gateway. A server
 * that was never trusted stays as it was (its state is shown as Not trusted yet), so nothing that
 * works today stops working; one that was trusted, then changed or flagged, is paused whole.
 */
export function mayAttachWhole(server: TrustFields): boolean {
	if (!runsInContainer(server)) return true
	const state = trustStateOf(server)
	return state === 'trusted' || state === 'unknown'
}

// ── Comparison ─────────────────────────────────────────────────────────────

export interface ListedJudgement {
	/** Listed tools whose definition differs from what a person approved. */
	changed: string[]
	/** Listed tools a trusted server had no pin for. */
	added: string[]
	/** Pins to write for tools that still match the older, shorter fingerprint. */
	upgrades: Record<string, ToolPin>
	/** The pin of each changed or new tool as listed now, for the card's "now" text. */
	seen: Record<string, ToolPin>
}

/**
 * Compares the tools a server lists now with what was approved. A tool with a pin is compared on
 * the full definition. A tool with only the older fingerprint is compared on that; when it still
 * matches, its full pin can be written (the text on the server is what a person approved, so this
 * is safe to do) and otherwise it is changed. A tool with neither is new: on a trusted server it is
 * not callable until approved, on any other it is left alone as before.
 */
export function judgeListed(
	server: TrustFields,
	listed: readonly ToolDefinition[],
): ListedJudgement {
	const out: ListedJudgement = { changed: [], added: [], upgrades: {}, seen: {} }
	const trusted = !!server.trusted && !!server.tool_pins
	for (const tool of listed) {
		const pin = server.tool_pins?.[tool.name]
		if (pin) {
			if (pinHash(tool) !== pin.hash) {
				out.changed.push(tool.name)
				out.seen[tool.name] = pinTool(tool)
			}
			continue
		}
		const legacy = server.tool_fingerprints?.[tool.name]
		if (legacy !== undefined) {
			if (fingerprintTool(tool) === legacy) out.upgrades[tool.name] = pinTool(tool)
			else {
				out.changed.push(tool.name)
				out.seen[tool.name] = pinTool(tool)
			}
			continue
		}
		if (trusted) {
			out.added.push(tool.name)
			out.seen[tool.name] = pinTool(tool)
		}
	}
	return out
}

/** Where a tool stands right now from the marks stored on the server (no listing needed). */
export function storedBlock(
	server: Pick<TrustFields, 'changed_tools' | 'new_tools' | 'flagged_tools'>,
	tool: string,
): 'flagged' | 'changed' | 'added' | null {
	if ((server.flagged_tools ?? []).includes(tool)) return 'flagged'
	if ((server.changed_tools ?? []).includes(tool)) return 'changed'
	if ((server.new_tools ?? []).includes(tool)) return 'added'
	return null
}

// ── The words a person reads ───────────────────────────────────────────────

/** Fixed refusals. Built here, never from anything the tool server said. */
export function blockMessage(kind: 'flagged' | 'changed' | 'added', tool: string): string {
	const why =
		kind === 'flagged'
			? 'a person or an agent flagged it as not to be used'
			: kind === 'changed'
				? 'its description or its inputs changed after a person approved it'
				: 'it is new on this server and no person has approved it yet'
	return `Access denied: ${tool} is paused because ${why}. This is a safety stop, not an outage, and it holds at every access level. Do not retry the same call or look for another way to do it. Say in your reply what you needed it for; a person can review it on the access page.`
}

/** One marker line for the tools/list description of a blocked tool. */
export function blockMarker(kind: 'flagged' | 'changed' | 'added'): string {
	return kind === 'flagged'
		? '[Unavailable: this tool was flagged and is blocked until a person lifts it.]'
		: kind === 'changed'
			? "[Unavailable: this tool's text changed since a person approved it, so it is paused until a person approves the change.]"
			: '[Unavailable: this tool is new and paused until a person approves it.]'
}

const CHANGE_LINE_CAP = 60

/** Lines of `now` marked + when `before` lacks them, and lines only `before` had marked -. */
function markedLines(before: string, now: string): string[] {
	const had = new Set(before.split('\n'))
	const has = new Set(now.split('\n'))
	const lines = now.split('\n').map((l) => (had.has(l) ? `  ${l}` : `+ ${l}`))
	for (const l of before.split('\n')) if (!has.has(l)) lines.push(`- ${l}`)
	return lines
}

function clip(lines: string[]): string {
	const kept = lines.slice(0, CHANGE_LINE_CAP)
	const more = lines.length - kept.length
	return `${kept.join('\n')}${more > 0 ? `\n... and ${more} more lines` : ''}`
}

/**
 * What a card shows for one tool: the text a person approved and the text it has now, each part
 * (Says, Takes, Gives back, Hints) with added lines marked + and removed lines marked -. Built from
 * the stored pin and the listed definition, never from anything an agent wrote.
 */
export function describeToolChange(
	name: string,
	before: ToolPin | undefined,
	now: ToolPin | undefined,
): string {
	if (!now) return `${name}: no longer listed.`
	if (!before) {
		return `${name} (new)\nSays:\n${clip(now.description.split('\n').map((l) => `+ ${l}`))}\nTakes:\n${clip(now.input.split('\n').map((l) => `+ ${l}`))}`
	}
	const part = (label: string, a: string, b: string) =>
		a === b ? '' : `${label}:\n${clip(markedLines(a, b))}`
	const parts = [
		part('Name shown', before.title, now.title),
		part('Says', before.description, now.description),
		part('Takes', before.input, now.input),
		part('Gives back', before.output, now.output),
		part('Hints', before.annotations, now.annotations),
	].filter(Boolean)
	const note = before.truncated || now.truncated ? '\n(Long text: only the start is kept.)' : ''
	const body = parts.length > 0 ? parts.join('\n') : 'Only the wording outside these parts changed.'
	return `${name}\n${body}${note}`
}

/** Pins for every tool a probe listed, as stored when a person trusts a server. */
export function pinsOf(listed: readonly ToolDefinition[]): Record<string, ToolPin> {
	return Object.fromEntries(listed.map((t) => [t.name, pinTool(t)]))
}
