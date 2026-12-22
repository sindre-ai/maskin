import type { WorkspaceSettings } from './types'

/**
 * EU-only model calls: a workspace mode where every model call goes to Claude on AWS Bedrock
 * through an EU inference profile, and to no other route. It is a mode of the workspace's
 * custom endpoint setting (`custom_llm.eu_only`), so it shares that setting's sealed key,
 * write-only handling, admin gate and enterprise gate.
 *
 * This file holds only the pure checks and wording, so the routing, the chat path, voice and the
 * settings route can all ask the same question without importing each other.
 */

/** AWS regions in the EU: eu-central-1, eu-west-3, eu-north-1 and so on. */
const EU_REGION_PATTERN = /^eu-[a-z]+-\d+$/

export const EU_ONLY_DEFAULT_REGION = 'eu-central-1'

/** Bedrock geography prefix for EU inference profiles, e.g. eu.anthropic.claude-sonnet-4-5-... */
const EU_PROFILE_PREFIX = 'eu.'

type CustomLlm = NonNullable<WorkspaceSettings['custom_llm']>

/** True when the workspace has switched on EU-only model calls. */
export function isEuOnlyLlm(settings: Pick<WorkspaceSettings, 'custom_llm'> | null | undefined) {
	return settings?.custom_llm?.enabled === true && settings.custom_llm.eu_only === true
}

/** The AWS region EU-only calls use: the stored one, or Frankfurt when none is stored. */
export function euOnlyRegion(custom: CustomLlm | undefined): string {
	return custom?.aws_region?.trim() || EU_ONLY_DEFAULT_REGION
}

/**
 * What is wrong with an EU-only setting, in plain words, or null when it is complete. Used both
 * when the setting is saved and when a session starts, so a half-filled setting can never run.
 */
export function euOnlyConfigProblem(custom: CustomLlm | undefined): string | null {
	if (!custom?.api_key?.trim()) return 'the AWS Bedrock token is missing'
	if (!EU_REGION_PATTERN.test(euOnlyRegion(custom))) {
		return 'the AWS region is not in the EU (use one like eu-central-1)'
	}
	const model = custom.model?.trim()
	if (!model) return 'the model is missing'
	if (!model.startsWith(EU_PROFILE_PREFIX)) {
		return `the model must be an EU inference profile id starting with "${EU_PROFILE_PREFIX}"`
	}
	const small = custom.small_fast_model?.trim()
	if (small && !small.startsWith(EU_PROFILE_PREFIX)) {
		return `the small model must be an EU inference profile id starting with "${EU_PROFILE_PREFIX}"`
	}
	return null
}

/** Shown to the person when a session cannot start because the EU-only setting is not usable. */
export function euOnlyIncompleteMessage(problem: string): string {
	return `This session could not start because EU-only model calls are switched on for this workspace but ${problem}. Fix it in Settings → Keys, then start a new session. Maskin will not use another route while EU-only is on.`
}

/** Shown when the saved Bedrock token cannot be read back. */
export const EU_ONLY_UNREADABLE_MESSAGE =
	'This session could not start because the AWS Bedrock token saved for EU-only model calls cannot be read. Enter the token again in Settings → Keys, then start a new session. Maskin will not use another route while EU-only is on.'

/** Shown when an agent uses a model provider that is not the EU-only route. */
export function euOnlyProviderMessage(provider: string | null | undefined): string {
	return `This session could not start because EU-only model calls are switched on for this workspace and this agent is set to use ${provider ? `the "${provider}" provider` : 'another model provider'}. Set the agent to Claude, or switch EU-only off in Settings → Keys.`
}

/** Shown when a voice call is refused. */
export const EU_ONLY_VOICE_MESSAGE =
	'Voice calls are switched off for this workspace because EU-only model calls are on. Voice runs on a provider that is not EU-only.'

/** Shown when dictation or file transcription is refused. */
export const EU_ONLY_AUDIO_MESSAGE =
	'Speech-to-text is switched off for this workspace because EU-only model calls are on. There is no EU route for audio, so Maskin will not send it anywhere else.'

/**
 * Env keys a user's own env_vars may not set on an EU-only workspace. They would move the CLI to
 * another region or endpoint, or off Bedrock. Anything the launcher sets for the route is here.
 */
export const EU_ONLY_RESERVED_ENV_KEYS = [
	'CLAUDE_CODE_USE_BEDROCK',
	'CLAUDE_CODE_USE_VERTEX',
	'CLAUDE_CODE_USE_FOUNDRY',
	'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
	'AWS_REGION',
	'AWS_DEFAULT_REGION',
	'AWS_BEARER_TOKEN_BEDROCK',
	'ANTHROPIC_BEDROCK_BASE_URL',
	'ANTHROPIC_BEDROCK_MANTLE_BASE_URL',
	'ANTHROPIC_BEDROCK_REGION_PREFIX',
	'ANTHROPIC_BEDROCK_SERVICE_TIER',
	'ANTHROPIC_MODEL',
	'ANTHROPIC_SMALL_FAST_MODEL',
	'ANTHROPIC_DEFAULT_OPUS_MODEL',
	'ANTHROPIC_DEFAULT_SONNET_MODEL',
	'ANTHROPIC_DEFAULT_HAIKU_MODEL',
	'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
] as const
