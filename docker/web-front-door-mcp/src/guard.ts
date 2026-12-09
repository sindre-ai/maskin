/**
 * The address guard. Every address read is about to fetch, and every redirect hop, goes through
 * here first. It refuses localhost, private ranges, the cloud metadata address and internal
 * host names. The check runs on the addresses the name resolves to, and the fetch is then pinned
 * to one of those addresses, so a name cannot answer public here and private a moment later.
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export class RefusedError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'RefusedError'
	}
}

/** The host name has no address. Still a refusal to read, but its reason word is dns. */
export class UnresolvedHostError extends RefusedError {
	constructor() {
		super('The host name could not be resolved')
		this.name = 'UnresolvedHostError'
	}
}

export interface ResolvedAddress {
	address: string
	family: 4 | 6
}

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>

export const systemResolver: Resolver = async (hostname) => {
	const found = await lookup(hostname, { all: true })
	return found.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }))
}

const ALLOWED_PORTS = new Set(['', '80', '443'])

/** Names that never belong to the public internet. Single-label names are refused as well. */
const INTERNAL_SUFFIXES = [
	'localhost',
	'local',
	'internal',
	'lan',
	'home.arpa',
	'corp',
	'intranet',
	'private',
	'localdomain',
	'docker',
	'cluster.local',
	'svc',
]

function v4Parts(ip: string): number[] | null {
	const parts = ip.split('.')
	if (parts.length !== 4) return null
	const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number.parseInt(p, 10) : Number.NaN))
	return nums.every((n) => n >= 0 && n <= 255) ? nums : null
}

export function isBlockedV4(ip: string): boolean {
	const p = v4Parts(ip)
	if (!p) return true
	const [a, b, c] = p as [number, number, number, number]
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 0 && (c === 0 || c === 2)) ||
		(a === 192 && b === 168) ||
		(a === 198 && (b === 18 || b === 19)) ||
		(a === 198 && b === 51 && c === 100) ||
		(a === 203 && b === 0 && c === 113) ||
		a >= 224
	)
}

/** Expands an IPv6 text address to eight 16 bit groups, or null if it is not valid. */
function v6Groups(input: string): number[] | null {
	let text = input.split('%')[0] ?? ''
	const tail = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
	if (tail) {
		const v4 = v4Parts(tail[2] as string)
		if (!v4) return null
		const hi = ((v4[0] as number) << 8) | (v4[1] as number)
		const lo = ((v4[2] as number) << 8) | (v4[3] as number)
		text = `${tail[1]}${hi.toString(16)}:${lo.toString(16)}`
	}
	const halves = text.split('::')
	if (halves.length > 2) return null
	const head = halves[0] ? halves[0].split(':') : []
	const rest = halves.length === 2 && halves[1] ? (halves[1] as string).split(':') : []
	const missing = 8 - head.length - rest.length
	if (halves.length === 1 ? missing !== 0 : missing < 1) return null
	const all = [...head, ...(halves.length === 2 ? Array(missing).fill('0') : []), ...rest]
	const groups = all.map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? Number.parseInt(g, 16) : Number.NaN))
	return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : null
}

function embeddedV4(hi: number, lo: number): string {
	return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
}

export function isBlockedV6(ip: string): boolean {
	const g = v6Groups(ip)
	if (!g) return true
	const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
		number,
		number,
		number,
		number,
		number,
		number,
		number,
		number,
	]
	if (g.every((x) => x === 0)) return true // ::
	if (g.slice(0, 7).every((x) => x === 0) && g7 === 1) return true // ::1
	// ::ffff:a.b.c.d (mapped), ::a.b.c.d (compatible) and 64:ff9b::a.b.c.d (NAT64)
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
		return isBlockedV4(embeddedV4(g6, g7))
	}
	if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
		return isBlockedV4(embeddedV4(g6, g7))
	}
	if (g0 === 0x2002) return isBlockedV4(embeddedV4(g1, g2)) // 6to4
	if (g0 === 0x2001 && g1 === 0) return true // Teredo
	if (g0 === 0x2001 && g1 === 0xdb8) return true // documentation
	if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true // discard
	return (
		(g0 & 0xfe00) === 0xfc00 || // unique local fc00::/7, includes the AWS fd00:ec2::254
		(g0 & 0xffc0) === 0xfe80 || // link local
		(g0 & 0xffc0) === 0xfec0 || // site local
		(g0 & 0xff00) === 0xff00 // multicast
	)
}

export function isBlockedIp(ip: string): boolean {
	const family = isIP(ip)
	if (family === 4) return isBlockedV4(ip)
	if (family === 6) return isBlockedV6(ip)
	return true
}

function hostMatches(host: string, entry: string): boolean {
	return host === entry || host.endsWith(`.${entry}`)
}

export interface GuardOptions {
	resolve: Resolver
	/** Extra internal host names or suffixes from settings. */
	internalHosts: string[]
}

export interface CheckedUrl {
	url: URL
	/** The address the fetch must connect to. */
	address: ResolvedAddress
}

/** Throws RefusedError unless the address is public. Returns the address to connect to. */
export async function assertPublicUrl(raw: string, options: GuardOptions): Promise<CheckedUrl> {
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		throw new RefusedError('Not a valid web address')
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new RefusedError('Only http and https addresses can be read')
	}
	if (url.username || url.password) {
		throw new RefusedError('Addresses with a user name or password are refused')
	}
	if (!ALLOWED_PORTS.has(url.port)) throw new RefusedError('Only ports 80 and 443 can be read')

	const host = url.hostname
		.toLowerCase()
		.replace(/\.$/, '')
		.replace(/^\[|\]$/g, '')
	if (isIP(host)) {
		if (isBlockedIp(host)) throw new RefusedError('Refused: internal or private address')
		return { url, address: { address: host, family: isIP(host) === 6 ? 6 : 4 } }
	}
	if (
		!host.includes('.') ||
		INTERNAL_SUFFIXES.some((s) => hostMatches(host, s)) ||
		options.internalHosts.some((s) => hostMatches(host, s))
	) {
		throw new RefusedError('Refused: internal host name')
	}

	let addresses: ResolvedAddress[]
	try {
		addresses = await options.resolve(host)
	} catch {
		throw new UnresolvedHostError()
	}
	const first = addresses[0]
	if (!first) throw new UnresolvedHostError()
	if (addresses.some((a) => isBlockedIp(a.address))) {
		throw new RefusedError('Refused: the host name points at an internal or private address')
	}
	return { url, address: first }
}
