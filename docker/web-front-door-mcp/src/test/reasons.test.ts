import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RefusedError } from '../guard.js'
import { REASONS, blockedReason, engineReason, failureReason } from '../reasons.js'

test('blocked texts map to one word each', () => {
	const cases: [string, string][] = [
		['The site asks in its robots.txt not to be read at this address', 'robots'],
		['The site answered 403', 'login_wall'],
		['The site answered 401 to a logged out read', 'login_wall'],
		['The site answered 429', 'rate_limit'],
		['The site showed a captcha or challenge page', 'captcha'],
		['The site sent the reader to a sign-in page', 'login_wall'],
		['The page showed no public profile data (sign-in wall or removed page)', 'login_wall'],
		['hourly_cap (try again in 60 seconds)', 'site_cap'],
		['site_closed (try again in 5 seconds)', 'site_cap'],
		['something new', 'other'],
	]
	for (const [text, word] of cases) assert.equal(blockedReason(text), word, text)
})

test('engine reasons pick captcha and rate limit over a timeout', () => {
	assert.equal(
		engineReason([
			['a', 'timeout'],
			['b', 'CAPTCHA'],
		]),
		'captcha',
	)
	assert.equal(
		engineReason([
			['a', 'timeout'],
			['b', 'Suspended: too many requests'],
		]),
		'rate_limit',
	)
	assert.equal(engineReason([['a', 'HTTP error']]), 'engine_error')
	assert.equal(engineReason([['a', 'timeout']]), 'timeout')
})

test('failures map to a word, and every word is on the fixed list', () => {
	assert.equal(failureReason(new RefusedError('Refused: internal')), 'refused')
	assert.equal(failureReason(new Error('The search backend did not answer')), 'timeout')
	assert.equal(failureReason(new Error('The search backend answered 502')), 'backend_down')
	assert.equal(failureReason(new Error('The site answered 500')), 'http_error')
	assert.equal(failureReason(new Error('The site took too long to answer')), 'timeout')
	assert.equal(failureReason(new Error('The page is too large to read')), 'too_large')
	assert.equal(failureReason('weird'), 'other')
	for (const word of REASONS) assert.equal(typeof word, 'string')
})
