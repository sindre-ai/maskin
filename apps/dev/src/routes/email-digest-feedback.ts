import { Hono } from 'hono'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { verifyEmailFeedbackToken } from '../lib/email-feedback-token'

// The Yes or No under "Was this useful?" in the daily mail. Public: nobody is signed in when they
// tap it, so the signed token in the link is the only credential (lib/email-feedback-token.ts).
// GET shows a confirm page and records nothing, so a mail scanner that opens the link cannot
// answer for the person. POST records one digest_feedback event with the answer and nothing else:
// no text, no title, no workspace. Plain HTML, not part of the OpenAPI spec.

const app = new Hono()

const PAGE_HEADERS = {
	'Content-Type': 'text/html; charset=utf-8',
	'Cache-Control': 'no-store',
	'Referrer-Policy': 'no-referrer',
	'X-Frame-Options': 'DENY',
	'Content-Security-Policy':
		"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
}

function escapeHtml(text: string): string {
	return text
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;')
}

function page(title: string, body: string): string {
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f6f6f6;color:#111}main{max-width:420px;margin:24px;padding:32px;background:#fff;border-radius:16px}h1{font-size:20px;margin:0 0 8px}p{margin:0 0 20px;color:#555}button{font:inherit;font-weight:600;min-height:44px;padding:12px 20px;border:0;border-radius:8px;background:#2545c8;color:#fff;cursor:pointer}</style>
</head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`
}

function html(status: number, content: string): Response {
	return new Response(content, { status, headers: PAGE_HEADERS })
}

function refusal(reason: 'unconfigured' | 'invalid' | 'expired') {
	if (reason === 'unconfigured') {
		return { status: 503, title: 'This link can’t be used right now' }
	}
	return {
		status: 400,
		title: reason === 'expired' ? 'This link has expired' : 'This link doesn’t work',
	}
}

app.get('/', (c) => {
	const token = c.req.query('token') ?? ''
	const verdict = verifyEmailFeedbackToken(token)
	if (!verdict.ok) {
		const r = refusal(verdict.reason)
		return html(r.status, page(r.title, '<p>Nothing was recorded.</p>'))
	}
	const label = verdict.answer === 'yes' ? 'Yes, it was useful' : 'No, it was not useful'
	return html(
		200,
		page(
			'Was this email useful?',
			`<p>One tap tells us whether the daily email helped.</p><form method="post" action="/api/email/digest-feedback"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit">${escapeHtml(label)}</button></form>`,
		),
	)
})

app.post('/', async (c) => {
	let token = c.req.query('token') ?? ''
	if (!token) {
		const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
		token = typeof form.token === 'string' ? form.token : ''
	}
	const verdict = verifyEmailFeedbackToken(token)
	if (!verdict.ok) {
		const r = refusal(verdict.reason)
		return html(r.status, page(r.title, '<p>Nothing was recorded.</p>'))
	}
	// Counts only: the answer, never any text. The person did act, so it is human activity.
	void capturePosthogEvent('digest_feedback', verdict.actorId, {
		actor_id: verdict.actorId,
		actor_type: 'human',
		kind: 'digest',
		answer: verdict.answer,
	})
	return html(200, page('Thanks', '<p>That helps us make the daily email better.</p>'))
})

export default app
