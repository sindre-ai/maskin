import assert from 'node:assert/strict'
import { test } from 'node:test'
import { intSetting, loadConfig } from '../config.js'
import { SiteLimiter } from '../limiter.js'

const HOUR = 3_600_000
const limits = loadConfig({}).socialLimits
const make = () => {
	const clock = { now: 1_000_000 }
	return { clock, limiter: new SiteLimiter(limits, 24 * HOUR, () => clock.now) }
}

test('defaults are LinkedIn 10 an hour and 50 a day, Facebook 20 an hour', () => {
	assert.equal(limits.linkedin.perHour, 10)
	assert.equal(limits.linkedin.perDay, 50)
	assert.equal(limits.facebook.perHour, 20)
})

test('LinkedIn stops at 10 in an hour and opens again after it', () => {
	const { clock, limiter } = make()
	for (let i = 0; i < 10; i++) assert.equal(limiter.acquire('linkedin').ok, true)
	const refused = limiter.acquire('linkedin')
	assert.equal(refused.ok, false)
	assert.equal(refused.ok === false && refused.reason, 'hourly_cap')
	clock.now += HOUR
	assert.equal(limiter.acquire('linkedin').ok, true)
})

test('LinkedIn stops at 50 in a day, even when each hour is under its cap', () => {
	const { clock, limiter } = make()
	let allowed = 0
	for (let hour = 0; hour < 23; hour++) {
		for (let i = 0; i < 10; i++) if (limiter.acquire('linkedin').ok) allowed++
		clock.now += HOUR
	}
	assert.equal(allowed, 50)
	const refused = limiter.acquire('linkedin')
	assert.equal(refused.ok === false && refused.reason, 'daily_cap')
})

test('Facebook stops at 20 in an hour and LinkedIn is counted apart', () => {
	const { limiter } = make()
	for (let i = 0; i < 20; i++) assert.equal(limiter.acquire('facebook').ok, true)
	assert.equal(limiter.acquire('facebook').ok, false)
	assert.equal(limiter.acquire('linkedin').ok, true)
})

test('a block closes that site for 24 hours, and only that site', () => {
	const { clock, limiter } = make()
	limiter.markBlocked('linkedin')
	const refused = limiter.acquire('linkedin')
	assert.equal(refused.ok === false && refused.reason, 'site_closed')
	assert.equal(limiter.acquire('facebook').ok, true)
	clock.now += 24 * HOUR - 1000
	assert.equal(limiter.acquire('linkedin').ok, false)
	clock.now += 2000
	assert.equal(limiter.acquire('linkedin').ok, true)
})

test('a refused read does not use up the cap', () => {
	const { clock, limiter } = make()
	for (let i = 0; i < 10; i++) limiter.acquire('linkedin')
	for (let i = 0; i < 5; i++) limiter.acquire('linkedin')
	clock.now += HOUR
	for (let i = 0; i < 10; i++) assert.equal(limiter.acquire('linkedin').ok, true)
})

test('the numbers are settings, and a bad value falls back instead of becoming NaN', () => {
	const custom = loadConfig({
		LINKEDIN_PER_HOUR: '3',
		LINKEDIN_PER_DAY: '5',
		SOCIAL_LOCKOUT_HOURS: '48',
	})
	assert.equal(custom.socialLimits.linkedin.perHour, 3)
	assert.equal(custom.socialLimits.linkedin.perDay, 5)
	assert.equal(custom.lockoutMs, 48 * HOUR)
	for (const bad of ['abc', '', '-1', '0', '1.5', '999999999']) {
		assert.equal(intSetting({ X: bad }, 'X', 10), 10, bad)
	}
})
