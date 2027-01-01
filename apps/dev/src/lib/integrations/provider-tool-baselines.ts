import { logger } from '../logger'
import { Sentry } from '../sentry'
import baselines from './provider-tool-baselines.json'
import type { ToolDefinition } from './tool-fingerprint'
import { pinHash } from './tool-fingerprint'

/**
 * One baseline per provider whose tool server is Google's, not ours (Gmail, Google Calendar). It
 * is kept here, in the repository, and not per workspace: a tool's text on Google's server is the
 * same for every customer, so a change is ours to review, never a question for a customer.
 *
 * Each value is the hash of the tool's definition exactly as Google's server lists it, taken
 * before Maskin rewrites anything (pinHash). A listed tool whose hash differs, or that the baseline
 * does not have, is paused for every workspace until a person on our side reads the change and
 * updates this file (scripts/capture-provider-tool-baseline.ts prints the new values).
 *
 * A provider with no entries here has no baseline yet and is not checked, so an empty file changes
 * nothing for anyone. The baseline is filled by a person who has the provider connected.
 */
export const PROVIDER_TOOL_BASELINES: Readonly<Record<string, Readonly<Record<string, string>>>> =
	baselines

/** The baseline of a provider, or undefined when it has none yet (nothing is checked then). */
export function providerBaselineOf(provider: string): Readonly<Record<string, string>> | undefined {
	const found = PROVIDER_TOOL_BASELINES[provider]
	return found && Object.keys(found).length > 0 ? found : undefined
}

export interface BaselineJudgement {
	changed: string[]
	added: string[]
}

/** Compares a provider's listing with its baseline. Pure. */
export function judgeAgainstBaseline(
	baseline: Readonly<Record<string, string>>,
	listed: readonly ToolDefinition[],
): BaselineJudgement {
	const out: BaselineJudgement = { changed: [], added: [] }
	for (const tool of listed) {
		const expected = baseline[tool.name]
		if (expected === undefined) out.added.push(tool.name)
		else if (pinHash(tool) !== expected) out.changed.push(tool.name)
	}
	return out
}

export const PROVIDER_PAUSED_DENIED = 'PROVIDER_TOOL_PAUSED'

export function providerPausedMessage(label: string, tool: string): string {
	return `Access denied: ${tool} on ${label} is paused for everyone because its text changed on the provider's side and has not been reviewed yet. This is a safety stop, not a permission, and it holds at every access level. Do not retry or look for another way to do it. Say in your reply what you needed it for.`
}

const reported = new Map<string, number>()
const REPORT_EVERY_MS = 60 * 60 * 1000

/**
 * Tells us (the log and Sentry), not the customer, that a provider's tool text differs from the
 * baseline. Once an hour per provider and set of tools, so a busy workspace does not flood it.
 */
export function reportProviderToolChange(provider: string, found: BaselineJudgement): void {
	const names = [...found.changed.map((n) => `changed:${n}`), ...found.added.map((n) => `new:${n}`)]
	if (names.length === 0) return
	const key = `${provider}:${names.sort().join(',')}`
	const last = reported.get(key) ?? 0
	if (Date.now() - last < REPORT_EVERY_MS) return
	reported.set(key, Date.now())
	logger.error('A provider tool server changed its tool text', { provider, tools: names })
	Sentry.captureMessage(`Provider tool text changed: ${provider}`, {
		level: 'warning',
		extra: { provider, tools: names },
	})
}
