import { inflateSync } from 'node:zlib'
import {
	EncryptedPDFError,
	PDFDocument,
	type PDFFont,
	PDFName,
	PDFString,
	StandardFonts,
	rgb,
} from '@cantoo/pdf-lib'
import { MAX_SIGNATURE_PNG_BYTES, type SignErrorCategory } from '@maskin/shared'

/**
 * Adds a signature page to a PDF. Pure functions over bytes: no database, no storage.
 * The route in routes/file-sign.ts does the permission checks, the saving and the event.
 */

/** A refusal with the category the document_signed event carries. */
export class SignError extends Error {
	constructor(
		readonly category: SignErrorCategory,
		message: string,
	) {
		super(message)
		this.name = 'SignError'
	}
}

/** The custom key in the PDF info dictionary that counts signature pages, so a second signing adds a second page. */
const SIGNATURE_PAGES_KEY = 'MaskinSignaturePages'

/** Fewer inked pixels than this is an empty or near-empty drawing (a tap, a stray dot). */
const MIN_INK_PIXELS = 300
/** The most pixels a drawing may have, so a tiny PNG cannot inflate into gigabytes. */
const MAX_DRAWING_PIXELS = 4_000_000
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const emptyDrawing = (message: string) => new SignError('empty_drawing', message)

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c
	const pa = Math.abs(p - a)
	const pb = Math.abs(p - b)
	const pc = Math.abs(p - c)
	if (pa <= pb && pa <= pc) return a
	return pb <= pc ? b : c
}

/**
 * Reads the drawing sent by the browser and counts the pixels that carry ink. The browser draws on
 * a transparent canvas, so ink is any pixel with an alpha above zero. Only the PNG a canvas writes
 * is understood (8 bit RGBA, not interlaced); anything else is refused as no usable drawing.
 */
export function readSignatureDrawing(base64: string): { png: Buffer; inkPixels: number } {
	const png = Buffer.from(base64, 'base64')
	if (png.byteLength === 0) throw emptyDrawing('Draw your signature first.')
	if (png.byteLength > MAX_SIGNATURE_PNG_BYTES) throw emptyDrawing('The drawing is too large.')
	if (png.byteLength < 33 || !png.subarray(0, 8).equals(PNG_MAGIC)) {
		throw emptyDrawing('The drawing is not a PNG image.')
	}

	let width = 0
	let height = 0
	let ok = false
	const idat: Buffer[] = []
	let offset = 8
	while (offset + 8 <= png.byteLength) {
		const length = png.readUInt32BE(offset)
		const type = png.toString('latin1', offset + 4, offset + 8)
		const start = offset + 8
		if (start + length + 4 > png.byteLength) throw emptyDrawing('The drawing is damaged.')
		if (type === 'IHDR') {
			width = png.readUInt32BE(start)
			height = png.readUInt32BE(start + 4)
			const bitDepth = png[start + 8]
			const colorType = png[start + 9]
			const interlace = png[start + 12]
			ok = bitDepth === 8 && colorType === 6 && interlace === 0
		} else if (type === 'IDAT') {
			idat.push(png.subarray(start, start + length))
		} else if (type === 'IEND') {
			break
		}
		offset = start + length + 4
	}
	if (!ok || width === 0 || height === 0 || width * height > MAX_DRAWING_PIXELS) {
		throw emptyDrawing('The drawing could not be read.')
	}

	const stride = width * 4
	let raw: Buffer
	try {
		raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height })
	} catch {
		throw emptyDrawing('The drawing is damaged.')
	}
	if (raw.byteLength !== (stride + 1) * height) throw emptyDrawing('The drawing is damaged.')

	// Undo the per-row filters, keeping only the previous row.
	let prev = Buffer.alloc(stride)
	let ink = 0
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)] as number
		const row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)))
		for (let x = 0; x < stride; x++) {
			const left = x >= 4 ? (row[x - 4] as number) : 0
			const up = prev[x] as number
			const upLeft = x >= 4 ? (prev[x - 4] as number) : 0
			const value = row[x] as number
			if (filter === 1) row[x] = (value + left) & 255
			else if (filter === 2) row[x] = (value + up) & 255
			else if (filter === 3) row[x] = (value + ((left + up) >> 1)) & 255
			else if (filter === 4) row[x] = (value + paeth(left, up, upLeft)) & 255
			else if (filter !== 0) throw emptyDrawing('The drawing is damaged.')
		}
		for (let x = 3; x < stride; x += 4) if ((row[x] as number) > 0) ink++
		prev = row
	}
	if (ink < MIN_INK_PIXELS) throw emptyDrawing('Draw your signature first.')
	return { png, inkPixels: ink }
}

export interface SignaturePageInput {
	original: Uint8Array
	drawingPng: Uint8Array
	signerName: string
	signedAt: Date
	originalSha256: string
	originalFileId: string
	ip: string
	userAgent: string
}

/** UTC as "2026-12-24 22:40:25 UTC". */
export function formatUtc(date: Date): string {
	return `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`
}

/** Copenhagen as "2026-12-24 23:40:25 Europe/Copenhagen" (winter or summer time as it was on that day). */
export function formatCopenhagen(date: Date): string {
	const text = new Intl.DateTimeFormat('sv-SE', {
		timeZone: 'Europe/Copenhagen',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hourCycle: 'h23',
	}).format(date)
	return `${text} Europe/Copenhagen`
}

/** The text with every control character (a tab, a line break, a null) replaced by `replacement`. */
export function replaceControlChars(text: string, replacement: string): string {
	let out = ''
	for (const ch of text) {
		const code = ch.codePointAt(0) as number
		out += code < 0x20 || code === 0x7f ? replacement : ch
	}
	return out
}

/** Text the standard font can draw: control characters go, characters it has no glyph for become "?". */
function drawable(font: PDFFont, text: string): string {
	const known = new Set(font.getCharacterSet())
	let out = ''
	for (const ch of replaceControlChars(text, ' ')) {
		out += known.has(ch.codePointAt(0) as number) ? ch : '?'
	}
	return out
}

function wrap(font: PDFFont, text: string, size: number, maxWidth: number): string[] {
	const fits = (t: string) => font.widthOfTextAtSize(t, size) <= maxWidth
	const lines: string[] = []
	let line = ''
	for (const word of text.split(' ')) {
		const next = line ? `${line} ${word}` : word
		if (fits(next)) {
			line = next
			continue
		}
		if (line) lines.push(line)
		// A word longer than a line (a hash, an address) is cut where the line runs out.
		line = ''
		for (const char of word) {
			if (line && !fits(line + char)) {
				lines.push(line)
				line = char
			} else {
				line += char
			}
		}
	}
	if (line) lines.push(line)
	return lines
}

/** The signature pages a PDF already carries, as counted by earlier signings. */
export function countSignaturePages(doc: PDFDocument): number {
	const info = doc.context.lookup(doc.context.trailerInfo.Info)
	const value =
		info && 'get' in info
			? (info as { get(k: PDFName): unknown }).get(PDFName.of(SIGNATURE_PAGES_KEY))
			: undefined
	const text = value instanceof PDFString ? value.decodeText() : ''
	const n = Number.parseInt(text, 10)
	return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * The original PDF plus one signature page at the end. The original bytes are never touched: a
 * new file comes back. An encrypted PDF is refused (even one with an empty user password), and so
 * is anything that is not a readable PDF.
 */
export async function addSignaturePage(
	input: SignaturePageInput,
): Promise<{ bytes: Uint8Array; signaturePages: number }> {
	let doc: PDFDocument
	try {
		doc = await PDFDocument.load(input.original)
	} catch (err) {
		if (err instanceof EncryptedPDFError) {
			throw new SignError('encrypted', 'This PDF is password protected and cannot be signed here.')
		}
		throw new SignError('save_failed', 'This PDF could not be read.')
	}

	const signaturePages = countSignaturePages(doc) + 1
	const regular = await doc.embedFont(StandardFonts.Helvetica)
	const bold = await doc.embedFont(StandardFonts.HelveticaBold)
	const mono = await doc.embedFont(StandardFonts.Courier)
	const drawing = await doc.embedPng(input.drawingPng)

	const page = doc.addPage([595.28, 841.89])
	const left = 56
	const width = 595.28 - left * 2
	let y = 841.89 - 72
	const ink = rgb(0.1, 0.1, 0.12)
	const grey = rgb(0.4, 0.4, 0.45)

	page.drawText('Signature', { x: left, y, size: 22, font: bold, color: ink })
	y -= 22
	page.drawText(drawable(regular, `Signed on screen by ${input.signerName}`), {
		x: left,
		y,
		size: 11,
		font: regular,
		color: grey,
	})

	// The drawing sits in a box and is scaled down to fit it, never up.
	const boxWidth = width
	const boxHeight = 130
	y -= 24 + boxHeight
	page.drawRectangle({
		x: left,
		y,
		width: boxWidth,
		height: boxHeight,
		borderColor: rgb(0.75, 0.75, 0.78),
		borderWidth: 0.75,
	})
	const scale = Math.min((boxWidth - 24) / drawing.width, (boxHeight - 24) / drawing.height, 1)
	const drawnWidth = drawing.width * scale
	const drawnHeight = drawing.height * scale
	page.drawImage(drawing, {
		x: left + (boxWidth - drawnWidth) / 2,
		y: y + (boxHeight - drawnHeight) / 2,
		width: drawnWidth,
		height: drawnHeight,
	})

	const rows: Array<[label: string, value: string, font: PDFFont, size: number]> = [
		['Name', drawable(regular, input.signerName), regular, 11],
		['Date and time (UTC)', formatUtc(input.signedAt), regular, 11],
		['Date and time (Copenhagen)', formatCopenhagen(input.signedAt), regular, 11],
		['SHA-256 of the original', input.originalSha256, mono, 9],
		['Original file id', input.originalFileId, mono, 9],
		['IP address', drawable(regular, input.ip), regular, 11],
		['Browser', drawable(regular, input.userAgent.slice(0, 300) || 'unknown'), regular, 9],
	]
	y -= 34
	for (const [label, value, font, size] of rows) {
		page.drawText(label.toUpperCase(), { x: left, y, size: 8, font: bold, color: grey })
		y -= 14
		for (const line of wrap(font, value, size, width)) {
			page.drawText(line, { x: left, y, size, font, color: ink })
			y -= size + 4
		}
		y -= 8
	}

	y -= 4
	const note =
		'Signature saved on this report. The SHA-256 above identifies the original file this signature was made on. A change to the original after signing shows as a different SHA-256.'
	for (const line of wrap(regular, note, 9, width)) {
		page.drawText(line, { x: left, y, size: 9, font: regular, color: grey })
		y -= 13
	}

	const info = doc.context.lookup(doc.context.trailerInfo.Info)
	if (info && 'set' in info) {
		;(info as { set(k: PDFName, v: PDFString): void }).set(
			PDFName.of(SIGNATURE_PAGES_KEY),
			PDFString.of(String(signaturePages)),
		)
	}

	return { bytes: await doc.save(), signaturePages }
}
