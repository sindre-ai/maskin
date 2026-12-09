/** Turns fetched bytes into clean text. No model, no browser, nothing saved. */

import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import TurndownService from 'turndown'
import { extractText, getDocumentProxy } from 'unpdf'

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
turndown.remove(['script', 'style', 'noscript', 'iframe', 'svg'])

export interface PageText {
	title: string
	markdown: string
}

export function decodeBody(body: Uint8Array, contentType: string): string {
	const charset = contentType.match(/charset=["']?([\w-]+)/i)?.[1] ?? 'utf-8'
	try {
		return new TextDecoder(charset).decode(body)
	} catch {
		return new TextDecoder('utf-8').decode(body)
	}
}

export function isPdf(body: Uint8Array, contentType: string): boolean {
	const magic = Buffer.from(body.subarray(0, 5)).toString('latin1')
	return /application\/pdf/i.test(contentType) || magic === '%PDF-'
}

function tidy(markdown: string): string {
	return markdown
		.replace(/\r/g, '')
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim()
}

export function htmlToText(html: string): PageText {
	const { document } = parseHTML(html)
	const title = (document.querySelector('title')?.textContent ?? '').trim()
	let markdown = ''
	try {
		const article = new Readability(document.cloneNode(true) as never).parse()
		if (article?.content) markdown = tidy(turndown.turndown(article.content))
	} catch {
		// Fall through to the whole body below.
	}
	if (markdown.length < 200) {
		const body = document.querySelector('body')
		const whole = tidy(turndown.turndown(body?.innerHTML ?? html))
		if (whole.length > markdown.length) markdown = whole
	}
	return { title, markdown }
}

export async function pdfToText(body: Uint8Array): Promise<PageText & { pages: number }> {
	const pdf = await getDocumentProxy(new Uint8Array(body))
	const { text, totalPages } = await extractText(pdf, { mergePages: true })
	return {
		title: '',
		markdown: tidy(Array.isArray(text) ? text.join('\n\n') : text),
		pages: totalPages,
	}
}

const CAPTCHA_MARKERS =
	/g-recaptcha|h-captcha|hcaptcha|cf-challenge|cf-turnstile|<title>\s*(just a moment|attention required|access denied|are you a robot)/i

/**
 * Markers only a challenge page carries. A page that merely has a captcha form (g-recaptcha,
 * hcaptcha, a turnstile widget) is not on this list, so a long real page is not mistaken for one.
 */
const CHALLENGE_ONLY_MARKERS =
	/cf-challenge|cf-browser-verification|<title>\s*(just a moment|attention required|access denied|are you a robot|verifying you are human)/i

/** Phrases a challenge page shows a person, checked in the first part of the readable text. */
const CHALLENGE_PHRASES =
	/checking your browser before accessing|verify (that )?you are (a )?human|enable javascript and cookies to continue|please complete the security check|unusual traffic from your computer network|press (&|and) hold to confirm you are a human/i

/** How much of a long page is checked for a challenge. */
export const CHALLENGE_SCAN_CHARS = 5000
/** Below this much readable text the whole page is checked against the full marker list. */
export const SHORT_PAGE_CHARS = 600

/**
 * A captcha or challenge page, whatever its length. A short page is checked against the full
 * marker list. A long one is checked, in its first 5,000 characters, against the markers that
 * only a challenge page carries, and its readable text against the phrases it shows.
 */
export function looksLikeChallenge(html: string, text = ''): boolean {
	if (text.length < SHORT_PAGE_CHARS) return CAPTCHA_MARKERS.test(html.slice(0, 200_000))
	return (
		CHALLENGE_ONLY_MARKERS.test(html.slice(0, CHALLENGE_SCAN_CHARS)) ||
		CHALLENGE_PHRASES.test(text.slice(0, CHALLENGE_SCAN_CHARS))
	)
}
