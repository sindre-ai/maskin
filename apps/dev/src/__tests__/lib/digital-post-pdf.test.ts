import { PDFDocument } from '@cantoo/pdf-lib'
import { describe, expect, it } from 'vitest'
import { letterFileSpecs } from '../../lib/digital-post/letter-specs'
import { parseMemo } from '../../lib/digital-post/memo'
import {
	PdfTooLargeError,
	derivedPdfSpecs,
	htmlToText,
	textToPdf,
} from '../../lib/digital-post/pdf'
import { memoXml } from './digital-post-mock'

const letterWith = (files: Array<{ name: string; mime: string; content: string }>) =>
	parseMemo('P-1', memoXml({ id: 'P-1', label: 'Varsel om kontrol', files }))

describe('htmlToText', () => {
	it('keeps the words, drops scripts and styles, turns blocks into lines', () => {
		const text = htmlToText(
			'<html><head><title>x</title><style>p{}</style></head><body><h1>Hej</h1><p>Moms &amp; afgift<br>næste linje</p><script>alert(1)</script><ul><li>et</li><li>to</li></ul></body></html>',
		)
		expect(text).toBe('Hej\nMoms & afgift\nnæste linje\n- et\n- to')
		expect(text).not.toContain('alert')
		expect(text).not.toContain('<')
	})

	it('decodes numeric and Danish entities and ignores nonsense ones', () => {
		expect(htmlToText('&#230;&#xF8;&aring; &bogus; &#99999999;')).toBe('æøå &bogus;')
	})
})

describe('textToPdf', () => {
	it('makes a real PDF that opens and has the text on one page', async () => {
		const bytes = await textToPdf('Brev', 'Kære virksomhed,\nDin sag er afgjort.')
		expect(bytes.subarray(0, 5).toString()).toBe('%PDF-')
		const doc = await PDFDocument.load(bytes)
		expect(doc.getPageCount()).toBe(1)
	})

	it('wraps long text over several pages and cuts a word wider than the line', async () => {
		const text = Array.from({ length: 300 }, (_, i) => `Linje ${i} ${'ord '.repeat(30)}`).join('\n')
		const doc = await PDFDocument.load(await textToPdf('Lang', `${text}\n${'x'.repeat(400)}`))
		expect(doc.getPageCount()).toBeGreaterThan(3)
	})

	it('does not fail on characters the font cannot draw', async () => {
		await expect(textToPdf('Test → ✓', 'Emoji 😀 and ‑ dash and æøå ÆØÅ')).resolves.toBeInstanceOf(
			Buffer,
		)
	})

	it('gives the same bytes for the same text', async () => {
		const a = await textToPdf('A', 'samme tekst')
		const b = await textToPdf('A', 'samme tekst')
		expect(a.equals(b)).toBe(true)
	})

	it('refuses text that is too long', async () => {
		await expect(textToPdf('x', 'a'.repeat(300_001))).rejects.toThrow(PdfTooLargeError)
	})
})

describe('derivedPdfSpecs', () => {
	it('makes a PDF from a text attachment and from an HTML attachment', async () => {
		const letter = letterWith([
			{ name: 'brev.txt', mime: 'text/plain', content: 'Hej fra Skat' },
			{ name: 'side.html', mime: 'text/html', content: '<p>Moms</p><script>x()</script>' },
		])
		const specs = await derivedPdfSpecs(letter)
		expect(specs.map((s) => s.name)).toEqual([
			'Varsel om kontrol - brev.txt.pdf',
			'Varsel om kontrol - side.html.pdf',
		])
		for (const s of specs) {
			expect(s.mime).toBe('application/pdf')
			expect(s.description).toContain('The original is stored next to it')
			expect((await PDFDocument.load(s.bytes)).getPageCount()).toBe(1)
		}
	})

	it('leaves a letter alone when it already has a PDF', async () => {
		const letter = letterWith([
			{ name: 'brev.pdf', mime: 'application/pdf', content: '%PDF-1.4' },
			{ name: 'note.txt', mime: 'text/plain', content: 'tekst' },
		])
		expect(await derivedPdfSpecs(letter)).toEqual([])
	})

	it('skips empty text and files that are not text', async () => {
		const letter = letterWith([
			{ name: 'tom.txt', mime: 'text/plain', content: '   \n ' },
			{ name: 'bilag.png', mime: 'image/png', content: 'png' },
		])
		expect(await derivedPdfSpecs(letter)).toEqual([])
	})

	it('adds nothing to the stored files list by itself (the originals stay)', () => {
		const letter = letterWith([{ name: 'brev.txt', mime: 'text/plain', content: 'Hej' }])
		expect(letterFileSpecs(letter).map((s) => s.name)).toEqual([
			'Varsel om kontrol - brev.txt',
			'Varsel om kontrol - memo (raw).xml',
		])
	})
})
