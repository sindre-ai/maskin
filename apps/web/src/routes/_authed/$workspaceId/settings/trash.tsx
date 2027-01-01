import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { RouteError } from '@/components/shared/route-error'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useRestoreFromTrash, useTrash } from '@/hooks/use-trash'
import { uiLocale } from '@/lib/ui-language'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/settings/trash')({
	component: TrashPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function formatWhen(iso: string): string {
	return new Date(iso).toLocaleString(uiLocale(), { dateStyle: 'medium', timeStyle: 'short' })
}

/**
 * Settings → Trash. A person restores a row an agent deleted, inside the 30 day window.
 */
function TrashPage() {
	const { workspaceId } = useWorkspace()
	return <TrashView workspaceId={workspaceId} />
}

function TrashView({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('area')
	const { data, isLoading, isError } = useTrash(workspaceId)
	const restore = useRestoreFromTrash(workspaceId)
	const [restoringId, setRestoringId] = useState<string | null>(null)
	const [failedId, setFailedId] = useState<string | null>(null)

	const rows = data?.rows ?? []
	const retentionDays = data?.trash_retention_days ?? 30

	const onRestore = (id: string) => {
		setRestoringId(id)
		setFailedId(null)
		restore.mutate(id, {
			onSettled: () => setRestoringId(null),
			onError: () => setFailedId(id),
		})
	}

	return (
		<div className="flex flex-col gap-6">
			<SettingsPageTitle
				title={t('skills.trash.title')}
				subtitle={t('skills.trash.subtitle', { count: retentionDays })}
			/>

			{isLoading ? (
				<p className="text-sm text-muted-foreground">{t('shared:state.loading')}</p>
			) : isError ? (
				<p className="text-sm text-destructive">{t('skills.trash.loadFailed')}</p>
			) : rows.length === 0 ? (
				<p className="text-sm text-muted-foreground">{t('skills.trash.empty')}</p>
			) : (
				<ul className="flex flex-col divide-y divide-border rounded-xl border border-border">
					{rows.map((row) => (
						<li
							key={row.id}
							className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
						>
							<div className="min-w-0">
								<div className="flex flex-wrap items-center gap-2">
									<Badge variant="secondary">{row.kindLabel}</Badge>
									<span className="truncate font-medium">{row.title}</span>
								</div>
								<p className="mt-1 text-sm text-muted-foreground">
									{row.subtitle ? `${row.subtitle} · ` : ''}
									{row.deletedBy
										? t('skills.trash.deletedBy', {
												when: formatWhen(row.deletedAt),
												name: row.deletedBy.name,
											})
										: t('skills.trash.deleted', { when: formatWhen(row.deletedAt) })}
								</p>
								<p className="text-xs text-muted-foreground">
									{t('skills.trash.purgeAt', { when: formatWhen(row.purgeAt) })}
								</p>
								{failedId === row.id ? (
									<p className="mt-1 text-xs text-destructive">{t('skills.trash.restoreFailed')}</p>
								) : null}
							</div>
							<Button
								variant="outline"
								size="sm"
								className="shrink-0"
								disabled={restoringId === row.id}
								onClick={() => onRestore(row.id)}
							>
								{restoringId === row.id ? t('skills.trash.restoring') : t('skills.trash.restore')}
							</Button>
						</li>
					))}
				</ul>
			)}
		</div>
	)
}
