import type { ImportMappingInput, ImportResponse } from '@/lib/api'
import { api } from '@/lib/api'
import i18n from '@/lib/i18n'
import { queryKeys } from '@/lib/query-keys'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

export function useImport(id: string | undefined, workspaceId: string) {
	return useQuery({
		queryKey: queryKeys.imports.detail(id ?? ''),
		queryFn: () => api.imports.get(id as string, workspaceId),
		enabled: !!id,
		refetchInterval: (query) => {
			const data = query.state.data as ImportResponse | undefined
			// Poll while importing
			if (data?.status === 'importing') return 2000
			return false
		},
	})
}

export function useCreateImport(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (file: File) => api.imports.create(workspaceId, file),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.imports.all(workspaceId) })
		},
	})
}

export function useUpdateImportMapping(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({ id, mapping }: { id: string; mapping: ImportMappingInput }) =>
			api.imports.updateMapping(id, mapping, workspaceId),
		onSuccess: (data) => {
			// Update the cache directly so MappingStep sees fresh preview/mapping after re-parse
			queryClient.setQueryData(queryKeys.imports.detail(data.id), data)
		},
	})
}

export function useConfirmImport(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (id: string) => api.imports.confirm(id, workspaceId),
		onSuccess: (data) => {
			queryClient.invalidateQueries({ queryKey: queryKeys.imports.detail(data.id) })
			queryClient.invalidateQueries({ queryKey: queryKeys.imports.all(workspaceId) })
			queryClient.invalidateQueries({ queryKey: queryKeys.objects.all(workspaceId) })
		},
	})
}

export function useImportToast(workspaceId: string) {
	const [activeImportId, setActiveImportId] = useState<string | undefined>()
	const toastId = useRef<string | number | undefined>(undefined)
	const prevStatus = useRef<string | undefined>(undefined)

	const { data: importData } = useImport(activeImportId, workspaceId)

	useEffect(() => {
		if (!importData || !activeImportId) return

		const {
			status,
			totalRows,
			processedRows,
			successCount,
			skippedCount,
			updatedCount,
			errorCount,
			fileName,
		} = importData
		const progress = totalRows ? Math.round((processedRows / totalRows) * 100) : 0

		if (status === 'importing') {
			const message = i18n.t('tail.imports.importing', { ns: 'leftovers', fileName, progress })
			if (toastId.current) {
				toast.loading(message, { id: toastId.current })
			} else {
				toastId.current = toast.loading(message)
			}
		}

		if ((status === 'completed' || status === 'failed') && prevStatus.current !== status) {
			// Dismiss the loading toast
			if (toastId.current) {
				toast.dismiss(toastId.current)
				toastId.current = undefined
			}

			const tr = (key: string, count: number) => i18n.t(key, { ns: 'leftovers', count })
			if (status === 'completed') {
				const parts = [tr('tail.imports.created', successCount)]
				if (updatedCount > 0) parts.push(tr('tail.imports.updated', updatedCount))
				if (skippedCount > 0) parts.push(tr('tail.imports.skipped', skippedCount))
				if (errorCount > 0) parts.push(tr('tail.imports.errors', errorCount))
				toast.success(i18n.t('tail.imports.complete', { ns: 'leftovers', parts: parts.join(', ') }))
			} else {
				toast.error(tr('tail.imports.failed', errorCount))
			}

			setActiveImportId(undefined)
		}

		prevStatus.current = status
	}, [importData, activeImportId])

	// Dismiss loading toast if component unmounts mid-import
	useEffect(() => {
		return () => {
			if (toastId.current) toast.dismiss(toastId.current)
		}
	}, [])

	const startTracking = useCallback((id: string | undefined) => {
		prevStatus.current = undefined
		setActiveImportId(id)
	}, [])

	return { startTracking }
}
