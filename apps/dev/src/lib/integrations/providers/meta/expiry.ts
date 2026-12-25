import { DAY_MS, type MetaCredentials, type MetaTokenKind, daysLeft } from './credentials'

/**
 * Tokens that lapse within the warning window and have not been warned about yet. Pure, so the
 * daily check and its tests share one rule. A token that never expires (expiresAt null) is never
 * listed. A warning is sent once per expiry date: renewing the token changes the date, which
 * makes the next warning possible.
 */
export const WARN_DAYS_BEFORE = 14

export interface ExpiringToken {
	kind: MetaTokenKind
	expiresAt: number
	daysLeft: number
}

export function tokensToWarnAbout(
	credentials: MetaCredentials,
	warned: Partial<Record<MetaTokenKind, number>>,
	now: number = Date.now(),
): ExpiringToken[] {
	const out: ExpiringToken[] = []
	for (const kind of ['system', 'admin'] as const) {
		const token = credentials[kind]
		if (token.expiresAt === null) continue
		if (token.expiresAt - now > WARN_DAYS_BEFORE * DAY_MS) continue
		if (warned[kind] === token.expiresAt) continue
		out.push({ kind, expiresAt: token.expiresAt, daysLeft: daysLeft(token, now) ?? 0 })
	}
	return out
}

export function warningText(token: ExpiringToken): { headline: string; rationale: string } {
	const which = token.kind === 'system' ? 'posting and messaging' : 'people and assets'
	const when =
		token.daysLeft < 0
			? 'has already expired'
			: token.daysLeft === 0
				? 'expires today'
				: `expires in ${token.daysLeft} ${token.daysLeft === 1 ? 'day' : 'days'}`
	return {
		headline: `The Meta ${which} token ${when}`,
		rationale: `Agents lose the Meta ${which} tools once it lapses. Create a new system user token in Meta Business settings and reconnect Meta under Settings, Integrations.`,
	}
}
