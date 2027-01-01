import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useCanWrite } from '@/hooks/use-can-write'
import { useUpdateObject } from '@/hooks/use-objects'
import type { ObjectResponse } from '@/lib/api'
import i18n from '@/lib/i18n'
import { uiLocale } from '@/lib/ui-language'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export function MetadataBadgesView({
	object,
	onRemove,
}: {
	object: ObjectResponse
	onRemove?: (key: string) => void
}) {
	const { t } = useTranslation('objects')
	const canWrite = useCanWrite()
	const metadata = object.metadata
	if (!metadata) return null

	const entries = Object.entries(metadata).filter(([key]) => !key.startsWith('_'))
	if (entries.length === 0) return null

	return (
		<div className="flex flex-wrap gap-1.5">
			{entries.map(([key, value]) => (
				<Badge key={key} variant="secondary" className="gap-1 group">
					<span className="text-muted-foreground">{key}:</span>
					<span>{formatValue(value)}</span>
					{onRemove && (
						<Button
							variant="ghost"
							size="icon"
							className="text-muted-foreground hover:text-error opacity-0 group-hover:opacity-100 transition-opacity ml-0.5"
							disabled={!canWrite}
							onClick={() => onRemove(key)}
							title={t('detail.badges.removeField', { key })}
							aria-label={t('detail.badges.removeField', { key })}
						>
							<X className="h-3 w-3" />
						</Button>
					)}
				</Badge>
			))}
		</div>
	)
}

export function MetadataBadges({
	object,
	workspaceId,
}: {
	object: ObjectResponse
	workspaceId: string
}) {
	const updateObject = useUpdateObject(workspaceId)

	const handleRemove = (key: string) => {
		const next = { ...object.metadata }
		delete next[key]
		updateObject.mutate({ id: object.id, data: { metadata: next } })
	}

	return <MetadataBadgesView object={object} onRemove={handleRemove} />
}

export function formatValue(value: unknown): string {
	if (value === null || value === undefined) return ''
	if (typeof value === 'boolean')
		return value ? i18n.t('objects:detail.value.yes') : i18n.t('objects:detail.value.no')
	if (value instanceof Date || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value))) {
		try {
			return new Date(value as string).toLocaleDateString(uiLocale())
		} catch {
			return String(value)
		}
	}
	return String(value)
}
