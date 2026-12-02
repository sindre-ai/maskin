import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseRobots } from '../robots.js'

test('the group for everyone applies, the longest rule wins, and Allow wins a tie', () => {
	const robots = parseRobots(`
User-agent: *
Disallow: /private
Allow: /private/open
Disallow: /tie
Allow: /tie
Disallow: /*.pdf$
Disallow:
`)
	assert.equal(robots.allows('/'), true)
	assert.equal(robots.allows('/private/data'), false)
	assert.equal(robots.allows('/private/open/page'), true)
	assert.equal(robots.allows('/tie'), true)
	assert.equal(robots.allows('/files/a.pdf'), false)
	assert.equal(robots.allows('/files/a.pdf?x=1'), true)
})

test('a group that names this tool wins over the group for everyone', () => {
	const robots = parseRobots(`
User-agent: *
Disallow: /

User-agent: maskin-web-front-door
Disallow: /secret
`)
	assert.equal(robots.allows('/anything'), true)
	assert.equal(robots.allows('/secret/x'), false)
})

test('several user-agent lines share one group, and comments are ignored', () => {
	const robots = parseRobots(`
User-agent: otherbot # not us
User-agent: *
Disallow: /a # comment
`)
	assert.equal(robots.allows('/a/b'), false)
	assert.equal(robots.allows('/b'), true)
})

test('no rules for us means everything is allowed', () => {
	assert.equal(parseRobots('User-agent: otherbot\nDisallow: /').allows('/x'), true)
	assert.equal(parseRobots('').allows('/x'), true)
})
