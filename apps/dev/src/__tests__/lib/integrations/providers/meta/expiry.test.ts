import { describe, expect, it } from 'vitest'
import {
	DAY_MS,
	type MetaCredentials,
	daysLeft,
	parseMetaCredentials,
} from '../../../../../lib/integrations/providers/meta/credentials'
import {
	WARN_DAYS_BEFORE,
	tokensToWarnAbout,
	warningText,
} from '../../../../../lib/integrations/providers/meta/expiry'

const NOW = Date.UTC(2027, 0, 10)
const creds = (system: number | null, admin: number | null): MetaCredentials => ({
	appId: '1',
	appSecret: 's',
	verifyToken: 'v',
	system: { token: 'a'.repeat(30), expiresAt: system, checkedAt: NOW },
	admin: { token: 'b'.repeat(30), expiresAt: admin, checkedAt: NOW },
})

describe('tokensToWarnAbout', () => {
	it('lists a token that lapses within 14 days, and not one that lapses later or never', () => {
		const soon = NOW + (WARN_DAYS_BEFORE - 1) * DAY_MS
		const later = NOW + (WARN_DAYS_BEFORE + 1) * DAY_MS
		expect(tokensToWarnAbout(creds(soon, later), {}, NOW).map((t) => t.kind)).toEqual(['system'])
		expect(tokensToWarnAbout(creds(null, null), {}, NOW)).toEqual([])
	})
	it('warns once per expiry date, and again after the token is renewed', () => {
		const soon = NOW + 3 * DAY_MS
		expect(tokensToWarnAbout(creds(soon, null), { system: soon }, NOW)).toEqual([])
		const renewedAndLapsingSoon = NOW + 5 * DAY_MS
		expect(
			tokensToWarnAbout(creds(renewedAndLapsingSoon, null), { system: soon }, NOW),
		).toHaveLength(1)
	})
	it('still warns about a token that has already lapsed', () => {
		const [token] = tokensToWarnAbout(creds(NOW - 2 * DAY_MS, null), {}, NOW)
		expect(token?.daysLeft).toBe(-2)
		if (!token) throw new Error('expected a token')
		expect(warningText(token).headline).toContain('has already expired')
	})
})

describe('warningText', () => {
	it('names the token by what it does and the days left', () => {
		expect(warningText({ kind: 'admin', expiresAt: 0, daysLeft: 1 }).headline).toBe(
			'The Meta people and assets token expires in 1 day',
		)
		expect(warningText({ kind: 'system', expiresAt: 0, daysLeft: 0 }).headline).toContain(
			'expires today',
		)
	})
})

describe('credentials', () => {
	it('rounds days left down and gives null for a token that never lapses', () => {
		expect(daysLeft({ token: 't', expiresAt: NOW + 2.5 * DAY_MS, checkedAt: 0 }, NOW)).toBe(2)
		expect(daysLeft({ token: 't', expiresAt: null, checkedAt: 0 }, NOW)).toBeNull()
	})
	it('accepts only a complete blob', () => {
		expect(parseMetaCredentials(creds(null, null))).not.toBeNull()
		expect(parseMetaCredentials({ appId: '1' })).toBeNull()
		expect(parseMetaCredentials(null)).toBeNull()
	})
})
