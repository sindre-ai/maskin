import type { Database } from '@maskin/db'
import { findIntegrationRow } from '../lib/integrations/lookup'
import { TokenManager } from '../lib/integrations/oauth/token-manager'
import { slackApiCall } from '../lib/integrations/providers/slack/slack-api'
import { getProvider } from '../lib/integrations/registry'
import { readFallbackConfig } from '../lib/llm-routing'
import { logger } from '../lib/logger'

const TICK_MS = 60 * 60 * 1000 // 1h
const WARN_EVERY_MS = 24 * 60 * 60 * 1000 // 24h
const REQUEST_TIMEOUT_MS = 10_000

/** First words of the unreadable-balance notice, used to recognise an earlier one. */
export const UNREADABLE_NOTICE_PREFIX = 'Could not read the OpenRouter balance'

/** Warn when the prepaid balance falls under this many US dollars. */
export const LOW_BALANCE_USD = 50

/** #development. */
export const BALANCE_ALERT_SLACK_CHANNEL = 'C06LC37JJCS'

export type BalanceReading = { ok: true; balanceUsd: number } | { ok: false; reason: string }

/**
 * Reads the prepaid balance of the OpenRouter account behind MASKIN_FALLBACK_OPENROUTER_KEY:
 * total_credits minus total_usage, from GET /v1/credits.
 */
export async function readOpenRouterBalance(
	apiKey: string,
	baseUrl: string,
	fetchImpl: typeof fetch = fetch,
): Promise<BalanceReading> {
	try {
		const res = await fetchImpl(`${baseUrl}/v1/credits`, {
			headers: { Authorization: `Bearer ${apiKey}` },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		})
		if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` }
		const body = (await res.json()) as { data?: { total_credits?: unknown; total_usage?: unknown } }
		const credits = body.data?.total_credits
		const usage = body.data?.total_usage
		if (typeof credits !== 'number' || typeof usage !== 'number') {
			return { ok: false, reason: 'unexpected response shape' }
		}
		return { ok: true, balanceUsd: credits - usage }
	} catch (err) {
		return { ok: false, reason: err instanceof Error ? err.message : String(err) }
	}
}

/**
 * Warns the team in Slack before Maskin's OpenRouter balance runs out (it did on 19 Nov 2026
 * and 219 sessions failed for 17 hours before anyone noticed).
 *
 * Ticks hourly. A low balance warns at most once per 24 hours; a failed credits call is
 * reported at most once per 24 hours, checked against the channel's own history so a
 * deploy restart cannot repeat it. The balance is never guessed.
 * The post goes out the way the chargeback DM does: the Slack integration of the ops workspace
 * (MASKIN_OPS_WORKSPACE_ID). Suppression is in memory, so a restart while the balance is still
 * low can warn once more.
 */
export class OpenRouterBalanceMonitor {
	private timer: NodeJS.Timeout | null = null
	private running = false
	private lastWarnedAt = 0
	private failureReported = false
	private failureLogged = false

	constructor(
		private db: Database,
		private fetchImpl: typeof fetch = fetch,
	) {}

	start(): void {
		if (this.timer) return
		this.timer = setInterval(() => this.tick(), TICK_MS)
		setTimeout(() => this.tick(), 60_000).unref()
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer)
			this.timer = null
		}
	}

	async tick(now: Date = new Date()): Promise<void> {
		if (this.running) return
		this.running = true
		try {
			const { apiKey, baseUrl } = readFallbackConfig()
			// No key, or a key for some other provider: there is no OpenRouter balance to watch.
			if (!apiKey || !baseUrl || new URL(baseUrl).hostname !== 'openrouter.ai') return

			const reading = await readOpenRouterBalance(apiKey, baseUrl, this.fetchImpl)
			if (!reading.ok) {
				// One Sentry event per outage, not one per hourly tick: the Slack post already
				// says it, and a key that cannot read the balance fails every hour until it is
				// replaced. Warnings after the first carry no new information.
				if (this.failureLogged) {
					logger.warn('OpenRouter balance check still failing', { reason: reading.reason })
				} else {
					logger.error('OpenRouter balance check failed', { reason: reading.reason })
					this.failureLogged = true
				}
				if (!this.failureReported) {
					this.failureReported = await this.reportUnreadable(reading.reason, now)
				}
				return
			}
			this.failureReported = false
			this.failureLogged = false
			if (reading.balanceUsd >= LOW_BALANCE_USD) return
			if (now.getTime() - this.lastWarnedAt < WARN_EVERY_MS) return

			const posted = await this.post(
				`OpenRouter balance is $${reading.balanceUsd.toFixed(2)}, under $${LOW_BALANCE_USD}. Chats paid by Maskin stop when it hits zero. Top up at openrouter.ai/credits.`,
			)
			if (posted) this.lastWarnedAt = now.getTime()
		} catch (err) {
			logger.error('OpenRouter balance monitor tick failed', {
				error: err instanceof Error ? err.message : String(err),
			})
		} finally {
			this.running = false
		}
	}

	/**
	 * The unreadable-balance notice, posted at most once a day.
	 *
	 * The per-process flag alone was not enough. Production deploys around twenty times a
	 * day, and every new container posted the same line again within a minute of starting,
	 * so the channel filled up while the 403 persisted. The channel's own history is the
	 * one record that survives a restart, so the notice is skipped when an identical one
	 * was posted in the last 24 hours. If that history read fails the notice still goes
	 * out: a repeated alert is better than a silent one.
	 */
	private async reportUnreadable(reason: string, now: Date): Promise<boolean> {
		const text = `${UNREADABLE_NOTICE_PREFIX} (${reason}). Chats paid by Maskin could run dry without a warning. Check openrouter.ai/credits.`
		const token = await this.token(text)
		if (!token) return false
		if (await this.noticePostedWithin(token, now)) return true
		return this.send(token, text)
	}

	/** True when Slack already holds this notice inside the repeat window. */
	private async noticePostedWithin(token: string, now: Date): Promise<boolean> {
		try {
			const oldest = ((now.getTime() - WARN_EVERY_MS) / 1000).toFixed(6)
			const history = await slackApiCall<{ messages?: Array<{ text?: string }> }>(
				token,
				'conversations.history',
				{ channel: BALANCE_ALERT_SLACK_CHANNEL, oldest, limit: 200 },
				'GET',
			)
			return (history.messages ?? []).some(
				(m) => typeof m.text === 'string' && m.text.startsWith(UNREADABLE_NOTICE_PREFIX),
			)
		} catch (err) {
			logger.warn('OpenRouter balance alert dedupe read failed; posting anyway', {
				error: err instanceof Error ? err.message : String(err),
			})
			return false
		}
	}

	/** True when Slack took the message. Never throws, so a Slack outage cannot break the tick. */
	private async post(text: string): Promise<boolean> {
		const token = await this.token(text)
		if (!token) return false
		return this.send(token, text)
	}

	/** The ops workspace's Slack bot token, or null after logging why the alert was dropped. */
	private async token(text: string): Promise<string | null> {
		try {
			const opsWorkspaceId = process.env.MASKIN_OPS_WORKSPACE_ID?.trim()
			if (!opsWorkspaceId) {
				logger.error('OpenRouter balance alert dropped: MASKIN_OPS_WORKSPACE_ID unset', { text })
				return null
			}
			const integration = await findIntegrationRow(this.db, opsWorkspaceId, 'slack', null, {})
			if (!integration) {
				logger.error(
					'OpenRouter balance alert dropped: no active slack integration in ops workspace',
					{
						opsWorkspaceId,
						text,
					},
				)
				return null
			}
			return await new TokenManager().getValidToken(this.db, integration.id, getProvider('slack'))
		} catch (err) {
			logger.error('OpenRouter balance alert failed to post', {
				error: err instanceof Error ? err.message : String(err),
				text,
			})
			return null
		}
	}

	private async send(token: string, text: string): Promise<boolean> {
		try {
			await slackApiCall(token, 'chat.postMessage', {
				channel: BALANCE_ALERT_SLACK_CHANNEL,
				text,
				unfurl_links: false,
			})
			return true
		} catch (err) {
			logger.error('OpenRouter balance alert failed to post', {
				error: err instanceof Error ? err.message : String(err),
				text,
			})
			return false
		}
	}
}
