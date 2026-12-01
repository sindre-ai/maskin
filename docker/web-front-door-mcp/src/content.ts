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

/** A captcha or challenge page, seen in the raw page. */
export function looksLikeChallenge(html: string): boolean {
	return CAPTCHA_MARKERS.test(html.slice(0, 200_000))
}
