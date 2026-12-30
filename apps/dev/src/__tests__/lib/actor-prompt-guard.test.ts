import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@sentry/node', () => ({
	init: vi.fn(),
	captureException: vi.fn(),
	captureMessage: vi.fn(),
	addBreadcrumb: vi.fn(),
	setUser: vi.fn(),
	setTag: vi.fn(),
}))

import * as Sentry from '@sentry/node'
import { guardSystemPromptWrite } from '../../lib/actor-prompt-guard'

const ctx = {
	writePath: 'patch_actor' as const,
	actorId: 'actor-1',
	workspaceId: 'workspace-1',
}

describe('guardSystemPromptWrite', () => {
	const captureMessage = vi.mocked(Sentry.captureMessage)

	beforeEach(() => captureMessage.mockClear())

	it.each([
		['null', null, 'null_write'],
		['undefined', undefined, 'null_write'],
		['empty', '', 'empty_write'],
		['whitespace', '  \n\t', 'empty_write'],
	] as const)(
		'blocks %s over a saved prompt and raises one Sentry issue',
		(_label, attempted, cause) => {
			const result = guardSystemPromptWrite('Be thorough.', attempted, ctx)
			expect(result).toMatchObject({ ok: false, cause, previousLength: 12 })
			expect(captureMessage).toHaveBeenCalledTimes(1)
			expect(captureMessage).toHaveBeenCalledWith('system_prompt_corruption_prevented', {
				level: 'warning',
				extra: expect.objectContaining({ cause, writePath: 'patch_actor', actorId: 'actor-1' }),
			})
		},
	)

	it.each([
		['null', null],
		['empty', ''],
		['whitespace', '  '],
		['undefined', undefined],
	] as const)('allows anything over a %s previous prompt', (_label, previous) => {
		expect(guardSystemPromptWrite(previous, '', ctx).ok).toBe(true)
		expect(guardSystemPromptWrite(previous, null, ctx).ok).toBe(true)
		expect(captureMessage).not.toHaveBeenCalled()
	})

	it('allows a shorter non-empty prompt', () => {
		expect(guardSystemPromptWrite('A long saved prompt.', 'Short.', ctx).ok).toBe(true)
		expect(captureMessage).not.toHaveBeenCalled()
	})

	it('never throws when Sentry does', () => {
		captureMessage.mockImplementationOnce(() => {
			throw new Error('sentry down')
		})
		expect(guardSystemPromptWrite('Saved.', null, ctx).ok).toBe(false)
	})
})
