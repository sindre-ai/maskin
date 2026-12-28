import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useExportHistory } from '@/hooks/use-export-history'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useWorkspace } from '@/lib/workspace-context'
import { useState } from 'react'

/**
 * Settings, History: download the workspace's history as one file an auditor can check offline.
 * Only owners and admins see it, behind the history-export flag (the server refuses anyone else).
 */
export function HistoryExportSection() {
	const { workspace, workspaceId } = useWorkspace()
	const enabled = useFeatureFlag('history-export')
	const exportHistory = useExportHistory(workspaceId)
	const [from, setFrom] = useState('')
	const [to, setTo] = useState('')

	if (!enabled || (workspace.role !== 'owner' && workspace.role !== 'admin')) return null

	return (
		<section className="mb-8">
			<h2 className="px-2 pb-1.5 text-[15px] font-semibold text-foreground">History</h2>
			<p className="mb-2 max-w-prose px-2 text-[13px] text-muted-foreground">
				One file with everything that happened in this workspace. An auditor can check it offline
				and see if any row was changed. Leave the dates empty for all of it.
			</p>
			<div className="divide-y divide-border-subtle border-y border-border-subtle">
				<div className="flex flex-col gap-3 px-2 py-3.5 lg:flex-row lg:items-center lg:justify-between lg:gap-4">
					<div className="flex flex-col gap-2 sm:flex-row">
						<Input
							type="date"
							value={from}
							onChange={(e) => setFrom(e.target.value)}
							aria-label="From date"
							className="rounded-full bg-secondary"
						/>
						<Input
							type="date"
							value={to}
							onChange={(e) => setTo(e.target.value)}
							aria-label="To date"
							className="rounded-full bg-secondary"
						/>
					</div>
					<Button
						variant="ghost"
						disabled={exportHistory.isPending}
						onClick={() => exportHistory.mutate({ from: from || undefined, to: to || undefined })}
					>
						Export history
					</Button>
				</div>
			</div>
		</section>
	)
}
