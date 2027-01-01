import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useExportHistory } from '@/hooks/use-export-history'
import { useWorkspace } from '@/lib/workspace-context'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * Settings, History: download the workspace's history as one file an auditor can check offline.
 * Only owners and admins see it (the server refuses anyone else).
 */
export function HistoryExportSection() {
	const { t } = useTranslation()
	const { workspace, workspaceId } = useWorkspace()
	const exportHistory = useExportHistory(workspaceId)
	const [from, setFrom] = useState('')
	const [to, setTo] = useState('')

	if (workspace.role !== 'owner' && workspace.role !== 'admin') return null

	return (
		<section className="mb-8">
			<h2 className="px-2 pb-1.5 text-[15px] font-semibold text-foreground">
				{t('settings.history.title')}
			</h2>
			<p className="mb-2 max-w-prose px-2 text-[13px] text-muted-foreground">
				{t('settings.history.description')}
			</p>
			<div className="divide-y divide-border-subtle border-y border-border-subtle">
				<div className="flex flex-col gap-3 px-2 py-3.5 lg:flex-row lg:items-center lg:justify-between lg:gap-4">
					<div className="flex flex-col gap-2 sm:flex-row md:flex-col lg:flex-row">
						<Input
							type="date"
							value={from}
							onChange={(e) => setFrom(e.target.value)}
							aria-label={t('settings.history.fromDate')}
							className="rounded-full bg-secondary"
						/>
						<Input
							type="date"
							value={to}
							onChange={(e) => setTo(e.target.value)}
							aria-label={t('settings.history.toDate')}
							className="rounded-full bg-secondary"
						/>
					</div>
					<Button
						variant="ghost"
						disabled={exportHistory.isPending}
						onClick={() => exportHistory.mutate({ from: from || undefined, to: to || undefined })}
					>
						{t('settings.history.export')}
					</Button>
				</div>
			</div>
		</section>
	)
}
