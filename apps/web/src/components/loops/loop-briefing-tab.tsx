import { LoopBriefingStage } from '@/components/loops/loop-briefing-stage'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import type { FileListItem } from '@/lib/api'
import { uiLocale } from '@/lib/ui-language'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

function briefingLabel(file: FileListItem): string {
	const date = new Date(file.createdAt).toLocaleDateString(uiLocale(), {
		day: 'numeric',
		month: 'short',
		year: 'numeric',
	})
	return `${file.name.replace(/\.html?$/i, '')} · ${date}`
}

/**
 * The flow's one briefing tab: the latest briefing in the tall, fitted viewer, and a list of the
 * older ones (newest first, with dates) to open instead. `pages` is newest first.
 */
export function LoopBriefingTab({
	workspaceId,
	pages,
}: {
	workspaceId: string
	pages: FileListItem[]
}) {
	const { t } = useTranslation('agents')
	const [pickedId, setPickedId] = useState<string | null>(null)
	const active = pages.find((page) => page.id === pickedId) ?? pages[0]
	if (!active) return null
	return (
		<>
			{pages.length > 1 && (
				<div className="mb-4 px-1">
					<Select value={active.id} onValueChange={setPickedId}>
						<SelectTrigger size="pill" aria-label={t('flowView.briefing.version')}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{pages.map((page, i) => (
								<SelectItem key={page.id} value={page.id}>
									{i === 0
										? t('flowView.briefing.latest', { label: briefingLabel(page) })
										: briefingLabel(page)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			)}
			<LoopBriefingStage key={active.id} workspaceId={workspaceId} fileId={active.id} />
		</>
	)
}
