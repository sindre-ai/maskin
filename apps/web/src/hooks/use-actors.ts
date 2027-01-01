import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { toast } from 'sonner'
import { ACTORS_STALE_MS } from '../lib/actors-stale'
import {
	type ActorListItem,
	type CreateActorInput,
	type RunAgentInput,
	type UpdateActorInput,
	api,
} from '../lib/api'
import { errorSentence } from '../lib/error-sentence'
import i18n from '../lib/i18n'
import { queryKeys } from '../lib/query-keys'
import { syncStoredActor } from '../lib/refresh-stored-actor'
import { sortByName } from '../lib/sort'
import { useWorkspace } from '../lib/workspace-context'

const sortActors = (actors: ActorListItem[]) => sortByName(actors)

export function useActors(workspaceId?: string, options?: { enabled?: boolean }) {
	return useQuery({
		queryKey: queryKeys.actors.all(workspaceId),
		queryFn: () => api.actors.list(workspaceId),
		enabled: options?.enabled,
		staleTime: ACTORS_STALE_MS,
		// Every picker and list that reads actors gets them A→Z by name.
		select: sortActors,
	})
}

/**
 * Resolves the agent a new one-shot conversation should default to: the
 * workspace's configured `default_agent_id` setting, falling back to the
 * "Workspace Coach" actor by name — same derivation the old sidebar chat
 * panel used in `$workspaceId.tsx` before the full-screen chats surface
 * replaced it. Used by any entry point that starts a chat without the user
 * explicitly picking participants (e.g. the For You sparse composer, the
 * landing-page pending-prompt handoff).
 */
export function useDefaultChatAgent(): { id: string; name: string } | null {
	const { workspace, workspaceId } = useWorkspace()
	const { data: actors } = useActors(workspaceId, { enabled: true })
	return useMemo(() => {
		if (!actors) return null
		const settings = workspace.settings as { default_agent_id?: string | null } | undefined
		const defaultId = settings?.default_agent_id
		if (typeof defaultId === 'string' && defaultId.length > 0) {
			const pinned = actors.find((a) => a.id === defaultId)
			if (pinned) return { id: pinned.id, name: pinned.name }
		}
		const coach = actors.find((a) => a.type === 'agent' && a.name === 'Workspace Coach')
		return coach ? { id: coach.id, name: coach.name } : null
	}, [actors, workspace])
}

/**
 * An agent made seconds ago is not in the cached list yet. While `missing` is true, read the list
 * once more from the server (once per agent id: the answer is kept, so an agent that really is
 * gone does not loop). `checking` is true until that read has answered.
 */
export function useActorRecheck(workspaceId: string, actorId: string, missing: boolean) {
	const queryClient = useQueryClient()
	const { isSuccess, isError } = useQuery({
		queryKey: queryKeys.actors.recheck(workspaceId, actorId),
		queryFn: async () => {
			await queryClient.fetchQuery({
				queryKey: queryKeys.actors.all(workspaceId),
				queryFn: () => api.actors.list(workspaceId),
				staleTime: 0,
			})
			return true
		},
		enabled: missing,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	})
	return { checking: missing && !isSuccess && !isError }
}

export function useActor(id: string) {
	return useQuery({
		queryKey: queryKeys.actors.detail(id),
		queryFn: () => api.actors.get(id),
		enabled: !!id,
	})
}

/** Derives agent from the workspace actors list — returns undefined for non-existent IDs (create mode). */
export function useAgent(id: string, workspaceId: string) {
	const { data: actors, ...rest } = useActors(workspaceId)
	return {
		...rest,
		data: actors?.find((a) => a.id === id),
	}
}

export function useCreateActor(workspaceId?: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (data: CreateActorInput) => api.actors.create(data),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.actors.all(workspaceId) })
		},
	})
}

export function useUpdateActor(workspaceId?: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({ id, data }: { id: string; data: UpdateActorInput }) =>
			api.actors.update(id, data, workspaceId),
		onSuccess: (result, { id, data }) => {
			// The greeting reads the name saved in the browser, so a rename of the signed-in person lands there too.
			syncStoredActor(result)
			queryClient.invalidateQueries({ queryKey: queryKeys.actors.detail(id) })
			queryClient.invalidateQueries({ queryKey: queryKeys.actors.all(workspaceId) })
			// The default workspace is read back from the workspaces list (`isDefault`).
			if (data.default_workspace_id !== undefined) {
				queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all() })
			}
			// The no-mailbox notice on the agent page comes from the access view, so it clears on a save.
			if (data.mailbox !== undefined && workspaceId) {
				queryClient.invalidateQueries({
					queryKey: queryKeys.integrations.agentAccess(workspaceId, id),
				})
			}
		},
	})
}

export function useUploadActorAvatar(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({ id, file }: { id: string; file: File }) =>
			api.actors.uploadAvatar(id, file, workspaceId),
		onSuccess: (_result, { id }) => {
			queryClient.invalidateQueries({ queryKey: queryKeys.actors.detail(id) })
			queryClient.invalidateQueries({ queryKey: queryKeys.actors.all(workspaceId) })
		},
	})
}

/**
 * Deleting an agent can take minutes on the server (live sessions, every stored
 * file, then one large transaction), so callers navigate away right after
 * `mutate` and the toast is the user's only feedback. All of it lives in these
 * hook-level callbacks, not per-call ones, because those still run after the
 * component that fired the mutation has unmounted. The agent leaves the list
 * straight away so it cannot be opened while it is going.
 */
export function useDeleteActor(workspaceId: string) {
	const queryClient = useQueryClient()
	const listKey = queryKeys.actors.all(workspaceId)
	return useMutation({
		mutationFn: ({ id }: { id: string; name: string }) => api.actors.delete(id, workspaceId),
		onMutate: async ({ id, name }) => {
			toast.loading(i18n.t('leftovers:sweep.toast.actorDeleting', { name }), {
				id: deleteToastId(id),
			})
			await queryClient.cancelQueries({ queryKey: listKey })
			const previous = queryClient.getQueryData<ActorListItem[]>(listKey)
			queryClient.setQueryData<ActorListItem[]>(listKey, (old) => old?.filter((a) => a.id !== id))
			return { previous }
		},
		onSuccess: (_result, { id, name }) => {
			toast.success(i18n.t('leftovers:sweep.toast.actorDeleted', { name }), {
				id: deleteToastId(id),
			})
			queryClient.invalidateQueries({ queryKey: listKey })
		},
		onError: async (_error, { id, name }, context) => {
			// A slow delete can outlast the proxy timeout: the browser sees an error while
			// the server still finishes. Read the list again so the toast matches reality.
			const fresh = await queryClient
				.fetchQuery({
					queryKey: listKey,
					queryFn: () => api.actors.list(workspaceId),
					staleTime: 0,
				})
				.catch(() => undefined)
			if (fresh && !fresh.some((a) => a.id === id)) {
				toast.success(i18n.t('leftovers:sweep.toast.actorDeleted', { name }), {
					id: deleteToastId(id),
				})
				return
			}
			if (!fresh && context?.previous) queryClient.setQueryData(listKey, context.previous)
			toast.error(i18n.t('leftovers:sweep.toast.actorNotDeleted', { name }), {
				id: deleteToastId(id),
			})
		},
	})
}

function deleteToastId(actorId: string) {
	return `delete-actor-${actorId}`
}

export function useResetActor(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (id: string) => api.actors.reset(id, workspaceId),
		onSuccess: (_result, id) => {
			toast.success(i18n.t('leftovers:sweep.toast.agentReset'))
			queryClient.invalidateQueries({ queryKey: queryKeys.actors.detail(id) })
			queryClient.invalidateQueries({ queryKey: queryKeys.actors.all(workspaceId) })
		},
		onError: (err) => {
			toast.error(errorSentence(err, i18n.t('leftovers:sweep.toast.agentResetFailed')))
		},
	})
}

function invalidateAgentControls(
	queryClient: ReturnType<typeof useQueryClient>,
	workspaceId: string,
	actorId: string,
) {
	queryClient.invalidateQueries({ queryKey: queryKeys.actors.detail(actorId) })
	queryClient.invalidateQueries({ queryKey: queryKeys.actors.all(workspaceId) })
	queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all(workspaceId) })
	queryClient.invalidateQueries({ queryKey: queryKeys.sessions.byActor(workspaceId, actorId) })
	queryClient.invalidateQueries({
		queryKey: queryKeys.sessions.byActorAllInfinite(workspaceId, actorId),
	})
}

export function useAgentPause(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (id: string) => api.actors.pause(id, workspaceId),
		onSuccess: (_result, id) => {
			invalidateAgentControls(queryClient, workspaceId, id)
		},
	})
}

export function useAgentRun(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({ id, body }: { id: string; body?: RunAgentInput }) =>
			api.actors.run(id, workspaceId, body),
		onSuccess: (_result, { id }) => {
			invalidateAgentControls(queryClient, workspaceId, id)
		},
	})
}
