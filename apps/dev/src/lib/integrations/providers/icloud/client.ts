import { ImapFlow } from 'imapflow'
import type { ICloudCredentials } from './credentials'

/**
 * The only three Apple addresses this provider talks to. They are fixed here and never come from
 * a person, so there is nothing to point at an internal address.
 */
export const ICLOUD_IMAP_HOST = 'imap.mail.me.com'
export const ICLOUD_IMAP_PORT = 993
export const ICLOUD_CALDAV_URL = 'https://caldav.icloud.com/'
// The host is real: contacts.icloud.com answers CardDAV (OPTIONS lists the addressbook feature, and
// the well-known path asks for a login with a 401). A bare PROPFIND on "/" answers 404 without a
// login, so the entry point is the well-known path. Whether it accepts an app password is still
// unconfirmed against a real account. Checked at connect, so a wrong address shows up as
// "contacts: unreachable", never as a silent success.
export const ICLOUD_CARDDAV_URL = 'https://contacts.icloud.com/.well-known/carddav'

const TIMEOUT_MS = 15_000

/** What a login check or a mail call can fail with, in codes the callers branch on. */
export type ICloudErrorCode =
	/** Apple said no to the Apple ID and app password (revoked, wrong, or two-step off). */
	| 'AUTH_REJECTED'
	/** Apple could not be reached, or answered in a way that says nothing about the login. */
	| 'NOT_REACHABLE'
	| 'NOT_FOUND'
	/** The question itself was wrong (a bad date, an id that is not one). Nothing was sent to Apple. */
	| 'INVALID_INPUT'

export class ICloudError extends Error {
	constructor(
		readonly code: ICloudErrorCode,
		message: string,
	) {
		super(message)
		this.name = 'ICloudError'
	}
}

/** One service's login result at connect. */
export type ServiceCheck = 'ok' | 'rejected' | 'unreachable'

export interface ServiceChecks {
	mail: ServiceCheck
	calendar: ServiceCheck
	contacts: ServiceCheck
}

/**
 * Turn what imapflow threw into one of our codes. Never keeps the original: its message can carry
 * the server's reply, and a stack trace must not be able to carry a login.
 */
export function fromTransportError(err: unknown): ICloudError {
	const e = err as { authenticationFailed?: boolean; responseText?: unknown } | null
	if (e?.authenticationFailed === true) {
		return new ICloudError(
			'AUTH_REJECTED',
			'Apple did not accept the Apple ID and app password. Ask a person to reconnect iCloud.',
		)
	}
	return new ICloudError('NOT_REACHABLE', 'Apple mail could not be reached.')
}

export type ImapClient = Pick<
	ImapFlow,
	'connect' | 'logout' | 'close' | 'list' | 'getMailboxLock' | 'search' | 'fetch' | 'fetchOne'
>

export type ImapFactory = (credentials: ICloudCredentials) => ImapClient

export const defaultImapFactory: ImapFactory = (credentials) =>
	new ImapFlow({
		host: ICLOUD_IMAP_HOST,
		port: ICLOUD_IMAP_PORT,
		secure: true,
		auth: { user: credentials.apple_id, pass: credentials.app_password },
		// No client-side logging: the library logs commands, and a login is a command.
		logger: false,
		// A call opens one connection and closes it. Never a pool, never a long-lived idle socket.
		disableAutoIdle: true,
		greetingTimeout: TIMEOUT_MS,
		socketTimeout: 30_000,
		connectionTimeout: TIMEOUT_MS,
	})

/**
 * Open one connection, run the work, and always close it. A login failure and a network failure
 * are told apart so the caller can say "reconnect" or "try again later".
 */
export async function withImap<T>(
	credentials: ICloudCredentials,
	work: (client: ImapClient) => Promise<T>,
	factory: ImapFactory = defaultImapFactory,
): Promise<T> {
	const client = factory(credentials)
	try {
		await client.connect()
	} catch (err) {
		client.close()
		throw fromTransportError(err)
	}
	try {
		return await work(client)
	} catch (err) {
		if (err instanceof ICloudError) throw err
		throw fromTransportError(err)
	} finally {
		try {
			await client.logout()
		} catch {
			client.close()
		}
	}
}

/** Mail login check: log in and log out, nothing else. */
export async function checkMail(
	credentials: ICloudCredentials,
	factory?: ImapFactory,
): Promise<ServiceCheck> {
	try {
		await withImap(credentials, async () => undefined, factory)
		return 'ok'
	} catch (err) {
		return err instanceof ICloudError && err.code === 'AUTH_REJECTED' ? 'rejected' : 'unreachable'
	}
}

const PROPFIND_BODY =
	'<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><current-user-principal/></prop></propfind>'

/**
 * Calendar and contacts login check: one authenticated PROPFIND on the server root. A login check
 * only; this task reads nothing from either service. 401 and 403 are Apple refusing the login;
 * anything that is neither a clean answer nor a refusal says nothing about the login, so it is
 * "unreachable" and never counted as a pass. Redirects are not followed.
 */
export async function checkDav(
	url: string,
	credentials: ICloudCredentials,
	fetchImpl: typeof fetch = fetch,
): Promise<ServiceCheck> {
	const basic = Buffer.from(`${credentials.apple_id}:${credentials.app_password}`).toString(
		'base64',
	)
	try {
		const res = await fetchImpl(url, {
			method: 'PROPFIND',
			headers: {
				Authorization: `Basic ${basic}`,
				Depth: '0',
				'Content-Type': 'application/xml; charset=utf-8',
			},
			body: PROPFIND_BODY,
			redirect: 'manual',
			signal: AbortSignal.timeout(TIMEOUT_MS),
		})
		if (res.status === 401 || res.status === 403) return 'rejected'
		if (res.status === 200 || res.status === 207) return 'ok'
		return 'unreachable'
	} catch {
		return 'unreachable'
	}
}

export interface LoginCheckDeps {
	imapFactory?: ImapFactory
	fetchImpl?: typeof fetch
}

/** One login for each of mail, calendar and contacts, in parallel. */
export async function checkLogins(
	credentials: ICloudCredentials,
	deps: LoginCheckDeps = {},
): Promise<ServiceChecks> {
	const [mail, calendar, contacts] = await Promise.all([
		checkMail(credentials, deps.imapFactory),
		checkDav(ICLOUD_CALDAV_URL, credentials, deps.fetchImpl),
		checkDav(ICLOUD_CARDDAV_URL, credentials, deps.fetchImpl),
	])
	return { mail, calendar, contacts }
}
