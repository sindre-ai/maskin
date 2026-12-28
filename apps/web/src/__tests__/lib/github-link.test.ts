import { statusStage } from '@/lib/constants'
import {
	type GithubLinkOk,
	githubLinkRef,
	githubOkName,
	githubStateStatus,
	githubStateWord,
	githubSummary,
	shiftAfterArrival,
} from '@/lib/github-link'
import { describe, expect, it } from 'vitest'

const pull: GithubLinkOk = {
	ok: true,
	kind: 'pull',
	repo: 'sindre-ai/maskin',
	number: 2653,
	title: 'Add the lookup route',
	state: 'merged',
	author: 'octo',
	headBranch: 'feat/lookup',
	baseBranch: 'main',
	updatedAt: '2026-12-01T10:00:00Z',
}

describe('github link helpers', () => {
	it('keys one reference the same however its owner or repo is cased', () => {
		const a = { owner: 'Sindre-AI', repo: 'Maskin', type: 'pull', number: 5 } as const
		const b = { owner: 'sindre-ai', repo: 'maskin', type: 'pull', number: 5 } as const
		expect(githubLinkRef(a)).toBe(githubLinkRef(b))
		expect(githubLinkRef({ ...b, type: 'issue' })).not.toBe(githubLinkRef(b))
	})

	it('words the state as the spec has it', () => {
		expect((['open', 'merged', 'closed', 'draft'] as const).map((s) => githubStateWord(s))).toEqual(
			['Open', 'Merged', 'Closed', 'Draft'],
		)
	})

	it('summarises a pull request as repo, head into base, and an issue as nothing', () => {
		expect(githubSummary(pull)).toBe('sindre-ai/maskin, feat/lookup into main')
		expect(githubSummary({ ...pull, kind: 'issue' })).toBeUndefined()
		expect(githubSummary({ ...pull, headBranch: undefined })).toBe('sindre-ai/maskin')
	})

	it('names the link by kind, state and title, and says it opens GitHub', () => {
		expect(githubOkName(pull)).toBe('Pull request, Merged: Add the lookup route, opens GitHub')
	})
})

describe('shiftAfterArrival', () => {
	it('scrolls by the height a card added when the chip stood above the visible part', () => {
		expect(shiftAfterArrival({ boxTop: -300, viewTop: 0, heightBefore: 24, heightAfter: 64 })).toBe(
			40,
		)
	})

	it('does not scroll when the chip is on screen or below it', () => {
		expect(shiftAfterArrival({ boxTop: 120, viewTop: 0, heightBefore: 24, heightAfter: 64 })).toBe(
			0,
		)
		expect(shiftAfterArrival({ boxTop: 0, viewTop: 0, heightBefore: 24, heightAfter: 64 })).toBe(0)
	})
})

describe('githubStateStatus', () => {
	it('draws each state with a workspace status ring of its own shape, never the GitHub word', () => {
		const states = ['open', 'draft', 'merged', 'closed'] as const
		expect(states.map((s) => githubStateStatus(s))).toEqual([
			'in_progress',
			'todo',
			'done',
			'cancelled',
		])
		// Four different stages: told apart by shape, not colour. "closed" itself would read as done.
		expect(new Set(states.map((s) => statusStage(githubStateStatus(s)))).size).toBe(4)
		expect(statusStage('closed')).toBe('done')
	})
})
