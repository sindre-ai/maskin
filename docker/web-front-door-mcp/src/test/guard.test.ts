import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RefusedError, assertPublicUrl, isBlockedIp } from '../guard.js'
import { PUBLIC_IP } from './helpers.js'

const options = (extra: string[] = []) => ({
	resolve: async () => [{ address: PUBLIC_IP, family: 4 as const }],
	internalHosts: extra,
})

test('private, loopback, metadata and reserved addresses are blocked', () => {
	for (const ip of [
		'0.0.0.0',
		'10.1.2.3',
		'127.0.0.1',
		'127.255.255.254',
		'100.64.0.1',
		'169.254.169.254',
		'172.16.0.1',
		'172.31.255.255',
		'192.168.1.1',
		'198.18.0.1',
		'224.0.0.1',
		'255.255.255.255',
		'::',
		'::1',
		'::ffff:127.0.0.1',
		'::ffff:7f00:1',
		'::ffff:a9fe:a9fe',
		'64:ff9b::a9fe:a9fe',
		'2002:7f00:1::',
		'fd00:ec2::254',
		'fc00::1',
		'fe80::1',
		'ff02::1',
		'not an ip',
	]) {
		assert.equal(isBlockedIp(ip), true, ip)
	}
})

test('public addresses are allowed', () => {
	for (const ip of [
		'8.8.8.8',
		'93.184.216.34',
		'172.32.0.1',
		'100.63.0.1',
		'2606:4700:4700::1111',
	]) {
		assert.equal(isBlockedIp(ip), false, ip)
	}
})

test('internal addresses and names are refused before any fetch', async () => {
	for (const url of [
		'http://localhost/',
		'https://app.localhost/',
		'http://127.0.0.1/',
		'http://[::1]/',
		'http://[::ffff:127.0.0.1]/',
		'http://2130706433/',
		'http://0x7f.1/',
		'http://017700000001/',
		'http://169.254.169.254/latest/meta-data/',
		'http://metadata.google.internal/',
		'http://db/',
		'https://printer.local/',
		'https://wiki.corp/',
		'http://10.0.0.5/',
		'ftp://example.com/',
		'file:///etc/passwd',
		'https://user:pass@example.com/',
		'https://example.com:8080/',
		'https://example.com:22/',
		'not a url',
	]) {
		await assert.rejects(() => assertPublicUrl(url, options()), RefusedError, url)
	}
})

test('our own host names from settings are refused, with their subdomains', async () => {
	const opts = options(['coolify.example.com', 'maskin.io'])
	for (const url of [
		'https://coolify.example.com/',
		'https://api.maskin.io/',
		'https://maskin.io/',
	]) {
		await assert.rejects(() => assertPublicUrl(url, opts), RefusedError, url)
	}
	await assertPublicUrl('https://notmaskin.io/', opts)
})

test('a public name that resolves to a private address is refused, also when only one answer is private', async () => {
	for (const answers of [
		[{ address: '10.0.0.5', family: 4 as const }],
		[
			{ address: PUBLIC_IP, family: 4 as const },
			{ address: '169.254.169.254', family: 4 as const },
		],
		[{ address: '::1', family: 6 as const }],
	]) {
		await assert.rejects(
			() =>
				assertPublicUrl('https://rebind.example.net/', {
					resolve: async () => answers,
					internalHosts: [],
				}),
			RefusedError,
		)
	}
	await assert.rejects(
		() =>
			assertPublicUrl('https://nx.example.net/', { resolve: async () => [], internalHosts: [] }),
		RefusedError,
	)
})

test('a public address passes and is the one to connect to', async () => {
	const checked = await assertPublicUrl('https://example.com/a?b=1', options())
	assert.equal(checked.address.address, PUBLIC_IP)
	assert.equal((await assertPublicUrl('http://8.8.8.8/', options())).address.address, '8.8.8.8')
})
