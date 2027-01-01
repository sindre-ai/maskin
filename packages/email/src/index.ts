import { Resend } from 'resend'

/** The languages the two account mails below can be written in. English when left out. */
export type MailLanguage = 'da' | 'en'

export interface SendInviteEmailParams {
	to: string
	workspaceName: string
	inviterName: string
	role: string
	acceptUrl: string
	language?: MailLanguage
}

// Thrown when the email provider rejects a send. The provider's message stays on
// the server (logs); callers must not forward it to API clients.
export class InviteEmailSendError extends Error {
	constructor(
		public readonly providerErrorName: string,
		public readonly providerMessage: string,
	) {
		super(`Invite email send failed: ${providerErrorName}`)
		this.name = 'InviteEmailSendError'
	}
}

const DEFAULT_FROM_ADDRESS = 'notifications@maskin.io'
const FROM_NAME = 'Maskin'

/**
 * The From header for every mail: EMAIL_FROM, or the default address. A bare address gets the
 * display name Maskin so inboxes show "Maskin" instead of "notifications"; an address that
 * already has a name ("Name <a@b.c>") is left alone.
 */
export function resolveFrom(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.EMAIL_FROM?.trim() || DEFAULT_FROM_ADDRESS
	return configured.includes('<') ? configured : `${FROM_NAME} <${configured}>`
}

function buildSubject(params: SendInviteEmailParams): string {
	if (params.language === 'da') {
		return `${params.inviterName} har inviteret dig til ${params.workspaceName} i Maskin`
	}
	return `${params.inviterName} invited you to ${params.workspaceName} on Maskin`
}

function buildPlaintext(params: SendInviteEmailParams): string {
	if (params.language === 'da') {
		return [
			'Hej,',
			'',
			`${params.inviterName} har inviteret dig til arbejdsområdet ${params.workspaceName} i Maskin`,
			`som ${params.role}.`,
			'',
			'Tag imod invitationen:',
			params.acceptUrl,
			'',
			'Invitationen udløber om 7 dage. Hvis du ikke ventede den, kan du bare lade',
			'den ligge — der sker ikke noget.',
			'',
			'— Maskin-teamet',
		].join('\n')
	}
	return [
		'Hi,',
		'',
		`${params.inviterName} has invited you to join the ${params.workspaceName} workspace on`,
		`Maskin as ${params.role}.`,
		'',
		'Accept the invite:',
		params.acceptUrl,
		'',
		"This invite expires in 7 days. If you weren't expecting it, you can",
		'ignore this email — nothing will happen.',
		'',
		'— The Maskin team',
	].join('\n')
}

function buildHtml(params: SendInviteEmailParams): string {
	const da = params.language === 'da'
	const safeName = escapeHtml(params.inviterName)
	const safeWorkspace = escapeHtml(params.workspaceName)
	const safeRole = escapeHtml(params.role)
	const safeUrl = escapeHtml(params.acceptUrl)
	return [
		'<!doctype html>',
		`<html lang="${da ? 'da' : 'en'}">`,
		'<body style="font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, sans-serif; color: #111; max-width: 560px; margin: 0 auto; padding: 24px;">',
		da ? '<p>Hej,</p>' : '<p>Hi,</p>',
		da
			? `<p>${safeName} har inviteret dig til arbejdsområdet <strong>${safeWorkspace}</strong> i Maskin som ${safeRole}.</p>`
			: `<p>${safeName} has invited you to join the <strong>${safeWorkspace}</strong> workspace on Maskin as ${safeRole}.</p>`,
		`<p><a href="${safeUrl}" style="display: inline-block; background: #111; color: #fff; padding: 12px 20px; border-radius: 6px; text-decoration: none;">${da ? 'Tag imod invitationen' : 'Accept the invite'}</a></p>`,
		`<p style="color: #666; font-size: 13px;">${da ? 'Eller indsæt den her adresse i din browser' : 'Or paste this URL into your browser'}:<br><a href="${safeUrl}">${safeUrl}</a></p>`,
		da
			? '<p style="color: #666; font-size: 13px;">Invitationen udløber om 7 dage. Hvis du ikke ventede den, kan du bare lade den ligge — der sker ikke noget.</p>'
			: '<p style="color: #666; font-size: 13px;">This invite expires in 7 days. If you weren\'t expecting it, you can ignore this email — nothing will happen.</p>',
		`<p style="color: #666; font-size: 13px;">${da ? '— Maskin-teamet' : '— The Maskin team'}</p>`,
		'</body>',
		'</html>',
	].join('\n')
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;')
}

// Local-dev + apps/e2e escape hatch: when RESEND_API_KEY is empty the helper
// logs the intended message to stdout instead of dispatching, so the
// accept-invite flow can be exercised end-to-end without a Resend account.
export async function sendInviteEmail(params: SendInviteEmailParams): Promise<void> {
	const apiKey = process.env.RESEND_API_KEY
	const from = resolveFrom()
	const subject = buildSubject(params)
	const text = buildPlaintext(params)
	const html = buildHtml(params)

	if (!apiKey) {
		console.log('[email:dev-mode] sendInviteEmail — RESEND_API_KEY is empty, not dispatching')
		console.log(`  to: ${params.to}`)
		console.log(`  from: ${from}`)
		console.log(`  subject: ${subject}`)
		console.log('  body:')
		for (const line of text.split('\n')) console.log(`    ${line}`)
		return
	}

	const client = new Resend(apiKey)
	// The Resend SDK resolves with { data: null, error } on API failures (bad key,
	// unverified domain, rejected recipient) and only throws on network errors.
	const { error } = await client.emails.send({ from, to: params.to, subject, text, html })
	if (error) throw new InviteEmailSendError(error.name, error.message)
}

export interface SendEmailParams {
	to: string
	subject: string
	text: string
	html: string
	/** Extra headers, e.g. List-Unsubscribe and List-Unsubscribe-Post. */
	headers?: Record<string, string>
	/**
	 * Resend tags, echoed back on every delivery, open and click event for this mail. Names and
	 * values may hold only letters, numbers, underscores and dashes (Resend's rule).
	 */
	tags?: Array<{ name: string; value: string }>
}

export class EmailSendError extends Error {
	constructor(
		public readonly providerErrorName: string,
		public readonly providerMessage: string,
	) {
		super(`Email send failed: ${providerErrorName}`)
		this.name = 'EmailSendError'
	}
}

/** True when a Resend key is set, so a caller can skip instead of claiming work it cannot send. */
export function isEmailConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.RESEND_API_KEY)
}

/**
 * Send one message through Resend. Click tracking is a domain setting and is deliberately not
 * touched here. Returns false (and logs) when no key is set, true once Resend accepted it.
 */
export async function sendEmail(params: SendEmailParams): Promise<boolean> {
	const apiKey = process.env.RESEND_API_KEY
	const from = resolveFrom()
	if (!apiKey) {
		console.log('[email:dev-mode] sendEmail — RESEND_API_KEY is empty, not dispatching')
		console.log(`  from: ${from}`)
		console.log(`  subject: ${params.subject}`)
		return false
	}
	const client = new Resend(apiKey)
	const { error } = await client.emails.send({
		from,
		to: params.to,
		subject: params.subject,
		text: params.text,
		html: params.html,
		...(params.headers ? { headers: params.headers } : {}),
		...(params.tags?.length ? { tags: params.tags } : {}),
	})
	if (error) throw new EmailSendError(error.name, error.message)
	return true
}

export interface SendPasswordResetEmailParams {
	to: string
	resetUrl: string
	language?: MailLanguage
}

/**
 * The "Forgot password" mail. The link carries the one-time token, so unlike the invite helper
 * this never logs the message when no key is set: sendEmail's dev mode logs only the subject.
 * Returns false when nothing was sent (no key).
 */
export async function sendPasswordResetEmail(
	params: SendPasswordResetEmailParams,
): Promise<boolean> {
	const da = params.language === 'da'
	const safeUrl = escapeHtml(params.resetUrl)
	const text = da
		? [
				'Hej,',
				'',
				'Nogen har bedt om at nulstille adgangskoden til din Maskin-konto. Vælg en ny her:',
				params.resetUrl,
				'',
				'Linket virker én gang og udløber om 1 time. Hvis du ikke har bedt om det, kan du',
				'bare lade e-mailen ligge — din adgangskode er uændret.',
				'',
				'— Maskin-teamet',
			].join('\n')
		: [
				'Hi,',
				'',
				'Someone asked to reset the password for your Maskin account. Choose a new one here:',
				params.resetUrl,
				'',
				"This link works once and expires in 1 hour. If you didn't ask for it, you can",
				'ignore this email — your password stays the same.',
				'',
				'— The Maskin team',
			].join('\n')
	const html = [
		'<!doctype html>',
		`<html lang="${da ? 'da' : 'en'}">`,
		'<body style="font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, sans-serif; color: #111; max-width: 560px; margin: 0 auto; padding: 24px;">',
		da ? '<p>Hej,</p>' : '<p>Hi,</p>',
		da
			? '<p>Nogen har bedt om at nulstille adgangskoden til din Maskin-konto.</p>'
			: '<p>Someone asked to reset the password for your Maskin account.</p>',
		`<p><a href="${safeUrl}" style="display: inline-block; background: #111; color: #fff; padding: 12px 20px; border-radius: 6px; text-decoration: none;">${da ? 'Vælg en ny adgangskode' : 'Choose a new password'}</a></p>`,
		`<p style="color: #666; font-size: 13px;">${da ? 'Eller indsæt den her adresse i din browser' : 'Or paste this URL into your browser'}:<br><a href="${safeUrl}">${safeUrl}</a></p>`,
		da
			? '<p style="color: #666; font-size: 13px;">Linket virker én gang og udløber om 1 time. Hvis du ikke har bedt om det, kan du bare lade e-mailen ligge — din adgangskode er uændret.</p>'
			: '<p style="color: #666; font-size: 13px;">This link works once and expires in 1 hour. If you didn\'t ask for it, you can ignore this email — your password stays the same.</p>',
		`<p style="color: #666; font-size: 13px;">${da ? '— Maskin-teamet' : '— The Maskin team'}</p>`,
		'</body>',
		'</html>',
	].join('\n')
	return sendEmail({
		to: params.to,
		subject: da ? 'Nulstil din Maskin-adgangskode' : 'Reset your Maskin password',
		text,
		html,
	})
}
