import { useQuery } from '@tanstack/react-query'
import { api } from '../lib/api'
import { GITHUB_LINK_CACHE_MS, type GithubLinkPreview, githubLinkRef } from '../lib/github-link'
import type { GithubTarget } from '../lib/linked-objects'
import { queryKeys } from '../lib/query-keys'

const UNAVAILABLE: GithubLinkPreview = { status: 'unavailable' }

// A reply that is not one of the two shapes (an older server, a proxy page) is unavailable too.
function readable(reply: GithubLinkPreview): GithubLinkPreview {
	if (reply?.status !== 'ok') return UNAVAILABLE
	const ok =
		typeof reply.title === 'string' &&
		typeof reply.author === 'string' &&
		typeof reply.repo === 'string' &&
		typeof reply.updatedAt === 'string' &&
		(reply.kind === 'pull' || reply.kind === 'issue') &&
		['open', 'merged', 'closed', 'draft'].includes(reply.state)
	return ok ? reply : UNAVAILABLE
}

/**
 * The state of a GitHub pull request or issue a message links to, read through the server (the
 * browser never calls GitHub). `undefined` while it loads or when `enabled` is false, then `ok`
 * with the few fields the card shows, or `unavailable`. A failed read is `unavailable` too, so the
 * caller keeps today's plain chip. A reply is kept for 60 seconds per reference, so a re-render, a
 * chip and a card for the same link, and a repeat visit within the minute make one call between them.
 */
export function useGithubLink(
	workspaceId: string,
	target: GithubTarget,
	enabled: boolean,
): GithubLinkPreview | undefined {
	const { data } = useQuery({
		queryKey: queryKeys.githubLinks.detail(workspaceId, githubLinkRef(target)),
		// No abort signal on purpose: a chat that mounts twice in a row (or a message that scrolls away)
		// must not cancel the read and start another, since each one is a call to GitHub for the server.
		queryFn: () => api.githubLinkPreview(workspaceId, target).then(readable, () => UNAVAILABLE),
		enabled,
		staleTime: GITHUB_LINK_CACHE_MS,
		gcTime: GITHUB_LINK_CACHE_MS,
		retry: false,
		refetchOnWindowFocus: false,
	})
	return enabled ? data : undefined
}
