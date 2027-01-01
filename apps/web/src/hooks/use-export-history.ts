import { api } from '@/lib/api'
import i18n from '@/lib/i18n'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { saveBlob } from './use-dinero-review'

/** Downloads the workspace's history as one file for an auditor. Dates are optional, YYYY-MM-DD. */
export function useExportHistory(workspaceId: string) {
	return useMutation({
		mutationFn: async (p: { from?: string; to?: string }) => {
			const blob = await api.events.exportHistory(workspaceId, p.from, p.to)
			const day = new Date().toISOString().slice(0, 10)
			saveBlob(blob, `history-${day}.jsonl`)
		},
		onSuccess: () => toast.success(i18n.t('leftovers:mergechat.historyExported')),
		onError: (err: Error) => toast.error(err.message),
	})
}
