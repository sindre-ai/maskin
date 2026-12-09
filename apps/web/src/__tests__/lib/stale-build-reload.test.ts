import {
	RELOAD_COOLDOWN_MS,
	isChunkLoadError,
	reloadForChunkLoadError,
	shouldReloadForStaleBuild,
} from '@/lib/stale-build-reload'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('isChunkLoadError', () => {
	it.each([
		[
			'Chrome and Edge',
			'Failed to fetch dynamically imported module: https://maskin.io/assets/chats-AbC123.js',
		],
		['Safari', 'Importing a module script failed.'],
		[
			'Firefox',
			'error loading dynamically imported module: https://maskin.io/assets/chats-AbC123.js',
		],
		['webpack style', 'Loading chunk 12 failed.'],
		['Vite CSS preload', 'Unable to preload CSS for /assets/chats-AbC123.css'],
	])('matches the %s message', (_browser, message) => {
		expect(isChunkLoadError(new Error(message))).toBe(true)
	})

	it('matches by error name', () => {
		const error = new Error('anything')
		error.name = 'ChunkLoadError'
		expect(isChunkLoadError(error)).toBe(true)
	})

	it('ignores case', () => {
		expect(isChunkLoadError(new TypeError('IMPORTING A MODULE SCRIPT FAILED.'))).toBe(true)
	})

	it.each([
		new TypeError("Cannot read properties of undefined (reading 'label')"),
		new Error('Network request failed'),
		new Error(''),
		'Importing a module script failed.',
		null,
		undefined,
	])('does not match an ordinary error: %s', (error) => {
		expect(isChunkLoadError(error)).toBe(false)
	})
})

describe('shouldReloadForStaleBuild', () => {
	beforeEach(() => {
		sessionStorage.clear()
	})

	it('reloads on the first stale-file error', () => {
		expect(shouldReloadForStaleBuild(1_000_000)).toBe(true)
	})

	it('does not reload again within the cooldown', () => {
		expect(shouldReloadForStaleBuild(1_000_000)).toBe(true)
		expect(shouldReloadForStaleBuild(1_000_000 + RELOAD_COOLDOWN_MS - 1)).toBe(false)
	})

	it('reloads again once the cooldown has passed', () => {
		expect(shouldReloadForStaleBuild(1_000_000)).toBe(true)
		expect(shouldReloadForStaleBuild(1_000_000 + RELOAD_COOLDOWN_MS)).toBe(true)
	})

	it('never reloads when storage is blocked', () => {
		const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
			throw new Error('blocked')
		})
		expect(shouldReloadForStaleBuild(1_000_000)).toBe(false)
		spy.mockRestore()
	})
})

describe('reloadForChunkLoadError', () => {
	const reload = vi.fn()

	beforeEach(() => {
		sessionStorage.clear()
		reload.mockClear()
		vi.stubGlobal('location', { ...window.location, reload })
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	const chunkError = () => new TypeError('Importing a module script failed.')

	it('reloads once for a chunk-load error', () => {
		expect(reloadForChunkLoadError(chunkError())).toBe(true)
		expect(reload).toHaveBeenCalledOnce()
	})

	it('never reloads twice inside the cooldown, so a missing file cannot loop', () => {
		expect(reloadForChunkLoadError(chunkError())).toBe(true)
		expect(reloadForChunkLoadError(chunkError())).toBe(false)
		expect(reloadForChunkLoadError(chunkError())).toBe(false)
		expect(reload).toHaveBeenCalledOnce()
	})

	it('does not reload for an ordinary error', () => {
		expect(reloadForChunkLoadError(new Error('boom'))).toBe(false)
		expect(reload).not.toHaveBeenCalled()
	})
})
