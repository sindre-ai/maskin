import { slugify } from '@/components/extensions/webhook-form'
import { FormError } from '@/components/shared/form-error'
import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useCreateExtension } from '@/hooks/use-extensions'
import { ApiError, type ExtensionResponse } from '@/lib/api'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

const MAX_SLUG_ATTEMPTS = 5
const CALCOM_DOCS_URL =
	'https://github.com/sindre-ai/maskin/blob/main/docs/integrations/calcom/README.md'

/**
 * Names a new extension and creates it as a draft. The slug is derived from the
 * name and cannot change later (it keys the stored secret and the delivery
 * ledger), so it is never asked for; a taken slug gets a numeric suffix.
 */
export function AddExtensionDialog({
	workspaceId,
	existingNames,
	open,
	onOpenChange,
	onCreated,
}: {
	workspaceId: string
	existingNames: string[]
	open: boolean
	onOpenChange: (open: boolean) => void
	onCreated: (ext: ExtensionResponse) => void
}) {
	const { t } = useTranslation('area')
	const create = useCreateExtension(workspaceId)
	const [name, setName] = useState('')
	const [error, setError] = useState<string | null>(null)

	const trimmed = name.trim()
	const baseSlug = slugify(trimmed)
	const duplicate = existingNames.some((n) => n.toLowerCase() === trimmed.toLowerCase())
	const nameError = duplicate ? t('extensions.add.duplicate', { name: trimmed }) : null
	const canContinue = trimmed.length > 0 && baseSlug.length >= 2 && !duplicate && !create.isPending

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (!canContinue) return
		setError(null)
		for (let attempt = 1; attempt <= MAX_SLUG_ATTEMPTS; attempt++) {
			const slug = attempt === 1 ? baseSlug : `${baseSlug.slice(0, 44)}-${attempt}`
			try {
				const ext = await create.mutateAsync({ slug, name: trimmed, status: 'draft' })
				setName('')
				onCreated(ext)
				return
			} catch (err) {
				if (err instanceof ApiError && err.status === 409) continue
				setError(err instanceof Error ? err.message : t('extensions.add.createFailed'))
				return
			}
		}
		setError(t('extensions.add.noFreeSlug'))
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<form onSubmit={handleSubmit} className="grid gap-4">
					<DialogHeader>
						<DialogTitle>{t('extensions.add.title')}</DialogTitle>
						<DialogDescription>{t('extensions.add.description')}</DialogDescription>
					</DialogHeader>
					<div className="grid gap-1.5">
						<Label htmlFor="extension-name">{t('extensions.add.name')}</Label>
						<Input
							id="extension-name"
							value={name}
							onChange={(e) => setName(e.target.value)}
							placeholder="Fireflies"
							maxLength={80}
							autoFocus
							aria-invalid={!!nameError}
						/>
						<p className="text-xs text-muted-foreground">{t('extensions.add.nameHint')}</p>
						<a
							href={CALCOM_DOCS_URL}
							target="_blank"
							rel="noreferrer"
							className="text-xs text-primary underline underline-offset-2"
						>
							{t('extensions.add.calcomDocs')}
						</a>
						<FormError error={nameError ?? error ?? undefined} />
					</div>
					<DialogFooter className="gap-2 sm:gap-0">
						<Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
							{t('shared:action.cancel')}
						</Button>
						<Button type="submit" disabled={!canContinue}>
							{t('extensions.add.continue')}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
}
