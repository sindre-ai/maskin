import { describe, expect, it } from 'vitest'
import {
	INSTAGRAM_CAPTION_MAX,
	INSTAGRAM_REEL_MAX_BYTES,
	type PostFile,
	checkInstagramPost,
	checkPagePost,
	isFetchableByMeta,
} from '../../../../../lib/integrations/providers/meta/publish-rules'

const file = (mimeType: string, sizeBytes = 1000, name = 'f'): PostFile => ({
	id: name,
	name,
	mimeType,
	sizeBytes,
})
const jpg = (n = 'a.jpg') => file('image/jpeg', 1000, n)
const mp4 = (size = 1000) => file('video/mp4', size, 'v.mp4')

describe('checkInstagramPost', () => {
	it('takes one JPEG as a photo and refuses a PNG, none or two', () => {
		expect(checkInstagramPost('photo', 'hi', [jpg()])).toEqual({ ok: true })
		expect(checkInstagramPost('photo', 'hi', [file('image/png')])).toMatchObject({
			ok: false,
			code: 'NOT_JPEG',
		})
		expect(checkInstagramPost('photo', 'hi', [])).toMatchObject({
			ok: false,
			code: 'WRONG_MEDIA_COUNT',
		})
		expect(checkInstagramPost('photo', 'hi', [jpg('a'), jpg('b')])).toMatchObject({
			ok: false,
			code: 'WRONG_MEDIA_COUNT',
		})
	})
	it('holds a carousel to 2 to 20 JPEGs or videos', () => {
		expect(checkInstagramPost('carousel', 'x', [jpg('a'), mp4()])).toEqual({ ok: true })
		expect(checkInstagramPost('carousel', 'x', [jpg()])).toMatchObject({
			ok: false,
			code: 'WRONG_MEDIA_COUNT',
		})
		const twentyOne = Array.from({ length: 21 }, (_, i) => jpg(`p${i}`))
		expect(checkInstagramPost('carousel', 'x', twentyOne)).toMatchObject({
			ok: false,
			code: 'WRONG_MEDIA_COUNT',
		})
		expect(checkInstagramPost('carousel', 'x', twentyOne.slice(0, 20))).toEqual({ ok: true })
		expect(checkInstagramPost('carousel', 'x', [jpg('a'), file('image/webp')])).toMatchObject({
			ok: false,
			code: 'BAD_MEDIA_TYPE',
		})
	})
	it('takes one video up to 300 MB as a reel', () => {
		expect(checkInstagramPost('reel', 'x', [mp4()])).toEqual({ ok: true })
		expect(checkInstagramPost('reel', 'x', [mp4(INSTAGRAM_REEL_MAX_BYTES)])).toEqual({ ok: true })
		expect(checkInstagramPost('reel', 'x', [mp4(INSTAGRAM_REEL_MAX_BYTES + 1)])).toMatchObject({
			ok: false,
			code: 'VIDEO_TOO_BIG',
		})
		expect(checkInstagramPost('reel', 'x', [jpg()])).toMatchObject({ ok: false, code: 'NOT_VIDEO' })
	})
	it('refuses a caption over the limit', () => {
		expect(checkInstagramPost('photo', 'x'.repeat(INSTAGRAM_CAPTION_MAX), [jpg()])).toEqual({
			ok: true,
		})
		expect(
			checkInstagramPost('photo', 'x'.repeat(INSTAGRAM_CAPTION_MAX + 1), [jpg()]),
		).toMatchObject({ ok: false, code: 'CAPTION_TOO_LONG' })
	})
})

describe('checkPagePost', () => {
	it('a text post needs text and no file', () => {
		expect(checkPagePost('post', 'hello', [])).toEqual({ ok: true })
		expect(checkPagePost('post', '  ', [])).toMatchObject({ ok: false, code: 'EMPTY_POST' })
		expect(checkPagePost('post', 'hello', [jpg()])).toMatchObject({
			ok: false,
			code: 'WRONG_MEDIA_COUNT',
		})
	})
	it('a photo takes any picture, a video or reel takes a video', () => {
		expect(checkPagePost('photo', '', [file('image/png')])).toEqual({ ok: true })
		expect(checkPagePost('photo', '', [mp4()])).toMatchObject({ ok: false, code: 'NOT_IMAGE' })
		expect(checkPagePost('video', '', [mp4()])).toEqual({ ok: true })
		expect(checkPagePost('reel', '', [mp4()])).toEqual({ ok: true })
		expect(checkPagePost('reel', '', [jpg()])).toMatchObject({ ok: false, code: 'NOT_VIDEO' })
		expect(checkPagePost('video', '', [])).toMatchObject({ ok: false, code: 'WRONG_MEDIA_COUNT' })
	})
})

describe('isFetchableByMeta', () => {
	it('wants a public https address', () => {
		expect(isFetchableByMeta('https://files.example.com/a.jpg?sig=1')).toBe(true)
		for (const bad of [
			'http://files.example.com/a.jpg',
			'https://localhost:9000/a.jpg',
			'https://seaweedfs:8333/a.jpg',
			'https://10.0.0.4/a.jpg',
			'https://192.168.1.2/a.jpg',
			'https://172.20.0.3/a.jpg',
			'https://minio.internal/a.jpg',
			'not a url',
		]) {
			expect(isFetchableByMeta(bad)).toBe(false)
		}
	})
})
