import i18n from '@/lib/i18n'
/**
 * What the server's GitHub link lookup returns for one pull request or issue (step 2 of the chat
 * preview cards). `ok: true` carries only these fields; `ok: false` carries nothing, so the browser
 * cannot tell "no connection" from "not found" from "rate limited", and does not try to.
 */
export type GithubLinkPreview =
	| {
			ok: true
			kind: 'pull' | 'issue'
			repo: string
			number: number
			title: string
			state: 'open' | 'merged' | 'closed' | 'draft'
			author: string
			headBranch?: string
			baseBranch?: string
			updatedAt: string
	  }
	| { ok: false }

export type GithubLinkOk = Extract<GithubLinkPreview, { ok: true }>

/** A reply is reused for this long per pull request or issue, so a re-render does not ask again. */
export const GITHUB_LINK_CACHE_MS = 60_000

/** One reference's cache key: the same pull request linked twice, in any case, is one lookup. */
export function githubLinkRef(target: {
	owner: string
	repo: string
	type: 'pull' | 'issue'
	number: number
}): string {
	return `${target.owner}/${target.repo}/${target.type}/${target.number}`.toLowerCase()
}

/**
 * The workspace status whose ring draws a GitHub state: open is in progress (half ring), draft is
 * to do (dashed), merged is done (solid with a tick), closed is cancelled (cross). Never the GitHub
 * word itself: the ring's stage list reads "closed" as done.
 */
const STATE_STATUS: Record<GithubLinkOk['state'], string> = {
	open: 'in_progress',
	draft: 'todo',
	merged: 'done',
	closed: 'cancelled',
}

export function githubStateStatus(state: GithubLinkOk['state']): string {
	return STATE_STATUS[state]
}

/** The word for what the link points at. */
export function githubKindWord(kind: GithubLinkOk['kind']): string {
	return i18n.t(`leftovers:mergechat.github.kind.${kind}`)
}

/** The badge word of a state, as the spec's copy has it. */
export function githubStateWord(state: GithubLinkOk['state']): string {
	return i18n.t(`leftovers:mergechat.github.state.${state}`)
}

/** The summary line of a pull request card: "owner/repo, head into base". Issues have none. */
export function githubSummary(preview: GithubLinkOk): string | undefined {
	if (preview.kind !== 'pull') return undefined
	return preview.headBranch && preview.baseBranch
		? i18n.t('leftovers:mergechat.github.summary', {
				repo: preview.repo,
				head: preview.headBranch,
				base: preview.baseBranch,
			})
		: preview.repo
}

/** The accessible name of a chip or card once its state is known. */
export function githubOkName(preview: GithubLinkOk): string {
	return i18n.t('leftovers:mergechat.github.okName', {
		kind: githubKindWord(preview.kind),
		state: githubStateWord(preview.state),
		title: preview.title,
	})
}

/**
 * How far a thread must scroll so a card that has just replaced a chip does not move what the
 * reader is looking at: the height it added when the chip stood above the top of the visible part
 * of the thread, otherwise nothing (content below the reader moves, as it always does).
 */
export function shiftAfterArrival({
	boxTop,
	viewTop,
	heightBefore,
	heightAfter,
}: {
	/** Top of the box that held the chip, after the card arrived. */
	boxTop: number
	/** Top of the visible part of the thread. */
	viewTop: number
	heightBefore: number
	heightAfter: number
}): number {
	return boxTop < viewTop ? heightAfter - heightBefore : 0
}
