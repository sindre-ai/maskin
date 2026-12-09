import { describe, expect, it } from 'vitest'
import { LOG_REDACTION_CASES } from '../../../../../packages/shared/src/__tests__/log-redaction-cases'
import { SessionLogRedactor } from '../../lib/session-log-redactor'

// Fake values only.
const FAKE_KEY = 'fake-key-0123456789-abcdefghij'
const NAME = 'KEYCHAIN_BYO_APIKEY_TEST'

describe('SessionLogRedactor', () => {
	it('masks a key only in the session it was given to', () => {
		const redactor = new SessionLogRedactor()
		redactor.register('s1', { [NAME]: FAKE_KEY })
		expect(redactor.redact('s1', `key=${FAKE_KEY}`)).toBe(`key=[REDACTED · ${NAME}]`)
		expect(redactor.redact('s2', `key=${FAKE_KEY}`)).toBe(`key=${FAKE_KEY}`)
	})

	it('masks a token-shaped string in a session that was given no key', () => {
		const redactor = new SessionLogRedactor()
		redactor.register('s1', {})
		expect(redactor.redact('s1', 'seen ghp_0123456789abcdefABCDEF in a doc')).toBe(
			'seen [REDACTED] in a doc',
		)
	})

	it('masks a token-shaped string in a session that was never registered', () => {
		const redactor = new SessionLogRedactor()
		expect(redactor.redact('unknown', 'seen ghp_0123456789abcdefABCDEF in a doc')).toBe(
			'seen [REDACTED] in a doc',
		)
	})

	it('leaves a line with no key and no token shape byte for byte unchanged', () => {
		const redactor = new SessionLogRedactor()
		redactor.register('s1', {})
		const line = '{"type":"assistant","text":"ordinary line, nothing secret"}'
		expect(redactor.redact('s1', line)).toBe(line)
	})

	it('masks a token-shaped string in a session that holds a key', () => {
		const redactor = new SessionLogRedactor()
		redactor.register('s1', { [NAME]: FAKE_KEY })
		expect(redactor.redact('s1', 'minted ghp_0123456789abcdefABCDEF')).toBe('minted [REDACTED]')
	})

	it('stops masking the key after forget, and after a relaunch with no key', () => {
		const redactor = new SessionLogRedactor()
		redactor.register('s1', { [NAME]: FAKE_KEY })
		redactor.forget('s1')
		expect(redactor.redact('s1', FAKE_KEY)).toBe(FAKE_KEY)
		redactor.register('s1', { [NAME]: FAKE_KEY })
		redactor.register('s1', {})
		expect(redactor.redact('s1', FAKE_KEY)).toBe(FAKE_KEY)
	})
})

describe('SessionLogRedactor on real-looking log lines', () => {
	it.each(LOG_REDACTION_CASES)('$name', (c) => {
		const redactor = new SessionLogRedactor()
		redactor.register('s1', c.keychain ?? {})
		const out = redactor.redact('s1', c.input)
		expect(out).toBe(c.expected)
		for (const secret of c.secrets) expect(out).not.toContain(secret)
		for (const id of c.keeps ?? []) expect(out).toContain(id)
		if (c.json) expect(() => JSON.parse(out)).not.toThrow()
	})
})
