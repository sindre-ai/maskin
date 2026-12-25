import { PDFDocument } from '@cantoo/pdf-lib'
import { describe, expect, it } from 'vitest'
import {
	SignError,
	addSignaturePage,
	formatCopenhagen,
	formatUtc,
	readSignatureDrawing,
} from '../../lib/pdf-signature'
import { drawingPng, encryptedPdf, plainPdf } from '../signature-fixtures'

const b64 = (b: Buffer) => b.toString('base64')

const input = async (over: Partial<Parameters<typeof addSignaturePage>[0]> = {}) => ({
	original: await plainPdf(2),
	drawingPng: drawingPng(),
	signerName: 'Anna Larsen',
	signedAt: new Date('2026-12-24T22:40:25Z'),
	originalSha256: 'a'.repeat(64),
	originalFileId: '11111111-1111-4111-8111-111111111111',
	ip: '203.0.113.9',
	userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
	...over,
})

describe('readSignatureDrawing', () => {
	it('accepts a drawing with ink and counts the inked pixels', () => {
		const { inkPixels } = readSignatureDrawing(b64(drawingPng({ ink: 2000 })))
		expect(inkPixels).toBe(2000)
	})

	it('reads rows written with the sub and up filters', () => {
		expect(readSignatureDrawing(b64(drawingPng({ filter: 1 }))).inkPixels).toBe(2000)
		expect(readSignatureDrawing(b64(drawingPng({ filter: 2 }))).inkPixels).toBe(2000)
	})

	it.each([
		['a blank canvas', b64(drawingPng({ ink: 0 }))],
		['a single dot', b64(drawingPng({ ink: 12 }))],
		['an empty string', ''],
		['something that is not a PNG', b64(Buffer.from('not a png at all, just text'))],
	])('refuses %s as an empty drawing', (_label, data) => {
		expect(() => readSignatureDrawing(data)).toThrowError(SignError)
		try {
			readSignatureDrawing(data)
		} catch (err) {
			expect((err as SignError).category).toBe('empty_drawing')
		}
	})

	it('refuses a drawing over 300 KB', () => {
		const big = Buffer.concat([drawingPng(), Buffer.alloc(301 * 1024)])
		expect(() => readSignatureDrawing(b64(big))).toThrowError(SignError)
	})
})

describe('addSignaturePage', () => {
	it('adds one last page and leaves the original bytes alone', async () => {
		const args = await input()
		const before = Buffer.from(args.original)
		const { bytes, signaturePages } = await addSignaturePage(args)
		expect(signaturePages).toBe(1)
		expect(Buffer.from(args.original).equals(before)).toBe(true)
		const signed = await PDFDocument.load(bytes)
		expect(signed.getPageCount()).toBe(3)
	})

	it('adds a second signature page when a signed copy is signed again', async () => {
		const first = await addSignaturePage(await input())
		const second = await addSignaturePage(
			await input({ original: Buffer.from(first.bytes), signerName: 'Peter Holm' }),
		)
		expect(second.signaturePages).toBe(2)
		expect((await PDFDocument.load(second.bytes)).getPageCount()).toBe(4)
	})

	it('draws a name the standard font cannot show without failing', async () => {
		const { bytes } = await addSignaturePage(await input({ signerName: 'Søren 李 Nielsen' }))
		expect((await PDFDocument.load(bytes)).getPageCount()).toBe(3)
	})

	it('refuses an encrypted PDF', async () => {
		await expect(
			addSignaturePage(await input({ original: await encryptedPdf() })),
		).rejects.toMatchObject({
			category: 'encrypted',
		})
	})

	it('refuses bytes that are not a PDF', async () => {
		await expect(
			addSignaturePage(await input({ original: Buffer.from('plain text') })),
		).rejects.toMatchObject({ category: 'save_failed' })
	})
})

describe('time formats', () => {
	it('writes UTC and Copenhagen time, winter and summer', () => {
		expect(formatUtc(new Date('2026-12-24T22:40:25Z'))).toBe('2026-12-24 22:40:25 UTC')
		expect(formatCopenhagen(new Date('2026-12-24T22:40:25Z'))).toBe(
			'2026-12-24 23:40:25 Europe/Copenhagen',
		)
		expect(formatCopenhagen(new Date('2026-07-01T10:00:00Z'))).toBe(
			'2026-07-01 12:00:00 Europe/Copenhagen',
		)
	})
})
