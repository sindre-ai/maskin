import { deflateSync } from 'node:zlib'
import { PDFDocument } from '@cantoo/pdf-lib'

const CRC_TABLE = (() => {
	const table: number[] = []
	for (let n = 0; n < 256; n++) {
		let c = n
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
		table.push(c >>> 0)
	}
	return table
})()

function crc32(buf: Buffer): number {
	let c = 0xffffffff
	for (const byte of buf) c = (CRC_TABLE[(c ^ byte) & 255] as number) ^ (c >>> 8)
	return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
	const head = Buffer.alloc(8)
	head.writeUInt32BE(data.byteLength, 0)
	head.write(type, 4, 'latin1')
	const crc = Buffer.alloc(4)
	crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
	return Buffer.concat([head, data, crc])
}

/**
 * An 8 bit RGBA PNG on a transparent background, the kind a canvas writes. `ink` fills a block of
 * opaque pixels from the top left; 0 gives an empty drawing. `filter` is the PNG row filter used
 * on every row (0 none, 1 sub, 2 up), so the reader's un-filtering is exercised.
 */
export function drawingPng(
	opts: { width?: number; height?: number; ink?: number; filter?: 0 | 1 | 2 } = {},
): Buffer {
	const width = opts.width ?? 200
	const height = opts.height ?? 80
	const ink = opts.ink ?? 2000
	const filter = opts.filter ?? 0
	const stride = width * 4
	const pixels = Buffer.alloc(stride * height)
	for (let i = 0; i < ink && i < width * height; i++) {
		const o = i * 4
		pixels[o] = 10
		pixels[o + 1] = 20
		pixels[o + 2] = 120
		pixels[o + 3] = 255
	}
	const rows: Buffer[] = []
	for (let y = 0; y < height; y++) {
		const row = Buffer.from(pixels.subarray(y * stride, (y + 1) * stride))
		const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride)
		const out = Buffer.alloc(stride)
		for (let x = 0; x < stride; x++) {
			const left = x >= 4 ? (row[x - 4] as number) : 0
			const up = prev[x] as number
			const raw = row[x] as number
			out[x] = (filter === 1 ? raw - left : filter === 2 ? raw - up : raw) & 255
		}
		rows.push(Buffer.concat([Buffer.from([filter]), out]))
	}
	const ihdr = Buffer.alloc(13)
	ihdr.writeUInt32BE(width, 0)
	ihdr.writeUInt32BE(height, 4)
	ihdr[8] = 8
	ihdr[9] = 6
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', deflateSync(Buffer.concat(rows))),
		chunk('IEND', Buffer.alloc(0)),
	])
}

/** A real PDF with `pages` pages, as bytes. */
export async function plainPdf(pages = 2): Promise<Buffer> {
	const doc = await PDFDocument.create()
	for (let i = 0; i < pages; i++) {
		doc.addPage([300, 300]).drawText(`Year-end report page ${i + 1}`, { x: 20, y: 150, size: 14 })
	}
	return Buffer.from(await doc.save())
}

/** A real PDF that asks for a password. */
export async function encryptedPdf(): Promise<Buffer> {
	const doc = await PDFDocument.create()
	doc.addPage([300, 300])
	await doc.encrypt({ userPassword: 'secret', ownerPassword: 'owner', permissions: {} })
	return Buffer.from(await doc.save())
}
