import { postLimitOf } from '@/lib/post-limit'
import { describe, expect, it } from 'vitest'

describe('postLimitOf', () => {
	it('counts a post against its network limit', () => {
		const instagram = { kind: 'instagram_post', maxLength: 2200 }
		expect(postLimitOf(instagram, 'a'.repeat(2200))).toEqual({ limit: 2200, over: 0 })
		expect(postLimitOf(instagram, 'a'.repeat(2205))).toEqual({ limit: 2200, over: 5 })
	})

	it('has no limit for a draft that is not a post, or has none', () => {
		expect(postLimitOf({ kind: 'email', maxLength: 10 }, 'a'.repeat(50))).toEqual({
			limit: null,
			over: 0,
		})
		expect(postLimitOf({ kind: 'facebook_post', maxLength: null }, 'a'.repeat(50))).toEqual({
			limit: null,
			over: 0,
		})
		expect(postLimitOf(undefined, 'text')).toEqual({ limit: null, over: 0 })
	})
})
