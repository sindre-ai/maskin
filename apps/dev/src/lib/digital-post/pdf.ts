/**
 * Makes a PDF out of a letter that arrived as text or HTML, so people get a PDF even when Digital
 * Post did not send one. Uses the PDF library already in the app, no new dependency.
 *
 * Plain on purpose: one font, wrapped lines, pages. HTML is reduced to its text first, so tables,
 * images and styling are lost. The original is always stored next to the PDF.
 *
 * Proven against sample text only. Which form real letters arrive in is unknown until a real test
 * letter arrives; letters that already come as PDF are left alone.
 */
import { PDFDocument, type PDFFont, StandardFonts } from '@cantoo/pdf-lib'
import {
	type StoredFileSpec,
	letterDescription,
	letterSubject,
	storedMime,
	trimName,
} from './letter-specs'
import type { Letter } from './memo'

const PAGE = { width: 595.28, height: 841.89 } // A4 in points
const MARGIN = 56
const SIZE = 11
const LEADING = 15
const TITLE_SIZE = 14
/** Longer than this is a data file, not a letter; skip the PDF rather than build a huge one. */
export const MAX_TEXT_CHARS = 300_000
const MAX_PAGES = 150

const ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: ' ',
	aelig: 'æ',
	oslash: 'ø',
	aring: 'å',
	AElig: 'Æ',
	Oslash: 'Ø',
	Aring: 'Å',
}

/** The readable text of an HTML page: no scripts, styles or tags, blocks turned into lines. */
export function htmlToText(html: string): string {
	return html
		.replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
		.replace(/<!--[\s\S]*?-->/g, ' ')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/(p|div|li|tr|h[1-6]|table|ul|ol|section|article)\s*>/gi, '\n')
		.replace(/<li\b[^>]*>/gi, '- ')
		.replace(/<\/t[dh]\s*>/gi, '\t')
		.replace(/<[^>]*>/g, '')
		.replace(/&#(\d+);/g, (_, n: string) => safeCodePoint(Number(n)))
		.replace(/&#x([0-9a-f]+);/gi, (_, n: string) => safeCodePoint(Number.parseInt(n, 16)))
		.replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name] ?? m)
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n[ \t]+/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim()
}

function safeCodePoint(n: number): string {
	return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ''
}

/** The standard fonts only draw Latin-1 style characters. Anything else becomes a question mark. */
function drawable(text: string, font: PDFFont): string {
	const ok = new Set(font.getCharacterSet())
	let out = ''
	for (const ch of text.replace(/\t/g, '    ').replace(/\r\n?/g, '\n')) {
		const cp = ch.codePointAt(0) ?? 0
		out += ch === '\n' || ok.has(cp) ? ch : '?'
	}
	return out
}

function wrap(line: string, font: PDFFont, size: number, maxWidth: number): string[] {
	if (line === '') return ['']
	const out: string[] = []
	let current = ''
	for (const word of line.split(' ')) {
		const candidate = current === '' ? word : `${current} ${word}`
		if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
			current = candidate
			continue
		}
		if (current !== '') out.push(current)
		current = ''
		// A single word wider than the line is cut by characters.
		let rest = word
		while (font.widthOfTextAtSize(rest, size) > maxWidth) {
			let n = rest.length
			while (n > 1 && font.widthOfTextAtSize(rest.slice(0, n), size) > maxWidth) n--
			out.push(rest.slice(0, n))
			rest = rest.slice(n)
		}
		current = rest
	}
	if (current !== '') out.push(current)
	return out
}

export class PdfTooLargeError extends Error {
	constructor() {
		super('Text is too long to turn into a PDF')
		this.name = 'PdfTooLargeError'
	}
}

/** One PDF with a title line, then the text wrapped over as many pages as it needs. */
export async function textToPdf(title: string, text: string): Promise<Buffer> {
	if (text.length > MAX_TEXT_CHARS) throw new PdfTooLargeError()
	const doc = await PDFDocument.create()
	// Fixed dates and producer, so the same letter always gives the same bytes.
	doc.setCreationDate(new Date(0))
	doc.setModificationDate(new Date(0))
	doc.setProducer('Maskin')
	doc.setCreator('Maskin')
	const font = await doc.embedFont(StandardFonts.Helvetica)
	const bold = await doc.embedFont(StandardFonts.HelveticaBold)
	const maxWidth = PAGE.width - MARGIN * 2

	let page = doc.addPage([PAGE.width, PAGE.height])
	let y = PAGE.height - MARGIN
	const ensureRoom = () => {
		if (y >= MARGIN) return
		if (doc.getPageCount() >= MAX_PAGES) throw new PdfTooLargeError()
		page = doc.addPage([PAGE.width, PAGE.height])
		y = PAGE.height - MARGIN
	}

	const heading = wrap(drawable(title, bold).replace(/\n/g, ' '), bold, TITLE_SIZE, maxWidth)
	for (const line of heading) {
		page.drawText(line, { x: MARGIN, y, size: TITLE_SIZE, font: bold })
		y -= TITLE_SIZE + 4
	}
	y -= LEADING

	for (const raw of drawable(text, font).split('\n')) {
		for (const line of wrap(raw, font, SIZE, maxWidth)) {
			ensureRoom()
			if (line !== '') page.drawText(line, { x: MARGIN, y, size: SIZE, font })
			y -= LEADING
		}
	}
	return Buffer.from(await doc.save({ useObjectStreams: false }))
}

/**
 * PDFs for the readable parts of a letter that has no PDF of its own: one per text or HTML
 * attachment. A letter that already carries a PDF gets none. A file that is not text, too long,
 * or empty is skipped.
 */
export async function derivedPdfSpecs(letter: Letter): Promise<StoredFileSpec[]> {
	if (letter.files.some((f) => f.mime.toLowerCase().startsWith('application/pdf'))) return []
	const subject = letterSubject(letter)
	const title = [subject, letter.senderLabel && `From ${letter.senderLabel}`]
		.filter(Boolean)
		.join(' - ')
	const out: StoredFileSpec[] = []
	for (const f of letter.files) {
		const t = storedMime(f.mime)
		const isHtml = t.asText
		if (t.mime !== 'text/plain') continue
		if (f.bytes.byteLength > MAX_TEXT_CHARS * 4) continue
		const raw = f.bytes.toString('utf8')
		const text = isHtml ? htmlToText(raw) : raw.trim()
		if (text === '') continue
		try {
			out.push({
				name: trimName(`${subject} - ${f.name}.pdf`),
				mime: 'application/pdf',
				bytes: await textToPdf(title, text),
				description:
					`${letterDescription(letter)} A PDF made by Maskin from the text of ${f.name}. The original is stored next to it.`.slice(
						0,
						1000,
					),
			})
		} catch (err) {
			if (!(err instanceof PdfTooLargeError)) throw err
		}
	}
	return out
}
