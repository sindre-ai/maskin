import type { createTriggerSchema, updateTriggerSchema } from '@maskin/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { z } from 'zod'
import { api } from '../lib/api'
import { queryKeys } from '../lib/query-keys'

type CreateTriggerInput = z.input<typeof createTriggerSchema>
type UpdateTriggerInput = z.input<typeof updateTriggerSchema>

export function useTriggers(workspaceId: string, options?: { enabled?: boolean }) {
	return useQuery({
		queryKey: queryKeys.triggers.all(workspaceId),
		queryFn: () => api.triggers.list(workspaceId),
		enabled: options?.enabled,
	})
}

/**
 * Every trigger with its `actionPrompt` cut to a short preview. For the flow pages, which only
 * name triggers and show a prompt's first line: a workspace's full prompts run to megabytes.
 * Never edit from these rows (use `useTrigger`/`useTriggers`); the key sits under
 * `triggers.all`, so every invalidation of the full list refreshes this one too.
 */
export function useTriggerSummaries(workspaceId: string, options?: { enabled?: boolean }) {
	return useQuery({
		queryKey: [...queryKeys.triggers.all(workspaceId), 'summaries'],
		queryFn: () => api.triggers.list(workspaceId, { promptPreview: true }),
		enabled: options?.enabled,
	})
}

export function useTrigger(id: string, workspaceId: string) {
	const { data: triggers, ...rest } = useTriggers(workspaceId)
	return {
		...rest,
		data: triggers?.find((t) => t.id === id),
	}
}

/** The models this workspace can run, for the trigger form's Model field. */
export function useTriggerModels(workspaceId: string, options?: { enabled?: boolean }) {
	return useQuery({
		queryKey: queryKeys.triggers.models(workspaceId),
		queryFn: () => api.triggers.models(workspaceId),
		enabled: options?.enabled,
		staleTime: 5 * 60 * 1000,
	})
}

export function useCreateTrigger(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (data: CreateTriggerInput) => api.triggers.create(workspaceId, data),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.triggers.all(workspaceId) })
		},
	})
}

export function useUpdateTrigger(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({ id, data }: { id: string; data: UpdateTriggerInput }) =>
			api.triggers.update(id, workspaceId, data),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.triggers.all(workspaceId) })
		},
	})
}

export function useDeleteTrigger(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (id: string) => api.triggers.delete(id, workspaceId),
		onSuccess: () => {
			toast.success('Trigger deleted')
			queryClient.invalidateQueries({ queryKey: queryKeys.triggers.all(workspaceId) })
		},
	})
}
