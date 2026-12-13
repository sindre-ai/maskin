import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RefusedError, UnresolvedHostError } from '../guard.js'
import {
	REASONS,
	ReasonError,
	blockedReason,
	engineReason,
	failureReason,
	isRefusal,
} from '../reasons.js'

test('blocked texts map to one word each', () => {
	const cases: [string, string][] = [
		['The site asks in its robots.txt not to be read at this address', 'robots'],
		['The site answered 403', 'login_wall'],
		['The site answered 401 to a logged out read', 'login_wall'],
		['The site answered 429', 'rate_limit'],
		['The site showed a captcha or challenge page', 'challenge'],
		['The site sent the reader to a sign-in page', 'login_wall'],
		['The page showed no public profile data (sign-in wall or removed page)', 'login_wall'],
		['hourly_cap (try again in 60 seconds)', 'site_cap'],
		['site_closed (try again in 5 seconds)', 'site_cap'],
		['something new', 'other'],
	]
	for (const [text, word] of cases) assert.equal(blockedReason(text), word, text)
})

test('engine reasons pick a refusal over a timeout, and name a suspended engine', () => {
	assert.equal(
		engineReason([
			['a', 'timeout'],
			['b', 'CAPTCHA'],
		]),
		'challenge',
	)
	assert.equal(
		engineReason([
			['a', 'timeout'],
			['b', 'too many requests'],
		]),
		'rate_limit',
	)
	assert.equal(engineReason([['a', 'timeout (Suspended)']]), 'timeout')
	assert.equal(engineReason([['a', 'Suspended']]), 'engine_suspended')
	assert.equal(engineReason([['a', 'HTTP error']]), 'engine_error')
	assert.equal(engineReason([['a', 'timeout']]), 'timeout')
})

test('only a refusal counts as blocked', () => {
	for (const word of [
		'robots',
		'login_wall',
		'challenge',
		'rate_limit',
		'engine_suspended',
		'site_cap',
	] as const) {
		assert.equal(isRefusal(word), true, word)
	}
	for (const word of [
		'timeout',
		'dns',
		'connection',
		'engine_error',
		'http_error',
		'busy',
		'too_large',
	] as const) {
		assert.equal(isRefusal(word), false, word)
	}
})

test('failures map to a word, and every word is on the fixed list', () => {
	assert.equal(failureReason(new RefusedError('Refused: internal')), 'refused')
	assert.equal(failureReason(new Error('The search backend did not answer')), 'timeout')
	assert.equal(failureReason(new Error('The search backend answered 502')), 'backend_down')
	assert.equal(failureReason(new Error('The site answered 500')), 'http_error')
	assert.equal(failureReason(new Error('The site took too long to answer')), 'timeout')
	assert.equal(failureReason(new Error('The page is too large to read')), 'too_large')
	assert.equal(failureReason(new UnresolvedHostError()), 'dns')
	assert.equal(failureReason(new ReasonError('x', 'connection')), 'connection')
	assert.equal(failureReason(new Error('Cannot read this kind of file (image/png)')), 'unreadable')
	assert.equal(failureReason('weird'), 'other')
	for (const word of REASONS) assert.equal(typeof word, 'string')
})
