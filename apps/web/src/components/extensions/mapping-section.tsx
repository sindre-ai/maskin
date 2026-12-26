import { useFormText } from '@/components/extensions/form-text'
import type {
	FieldMode,
	WebhookFormErrors,
	WebhookFormState,
} from '@/components/extensions/webhook-form'
import { FormError } from '@/components/shared/form-error'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useCanWrite } from '@/hooks/use-can-write'
import { cn } from '@/lib/cn'
import { useTranslation } from 'react-i18next'

function ModeToggle({
	mode,
	onChange,
	name,
}: { mode: FieldMode; onChange: (m: FieldMode) => void; name: string }) {
	const { t } = useTranslation('area')
	return (
		<fieldset className="inline-flex rounded-md border border-border p-0.5 text-xs">
			<legend className="sr-only">{t('extensions.mapping.source', { name })}</legend>
			{(['literal', 'path'] as const).map((m) => (
				<button
					key={m}
					type="button"
					aria-pressed={mode === m}
					onClick={() => onChange(m)}
					className={cn(
						'rounded px-2 py-1 font-medium transition-colors',
						mode === m ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground',
					)}
				>
					{m === 'literal' ? t('extensions.mapping.literal') : 'JSONPath'}
				</button>
			))}
		</fieldset>
	)
}

/**
 * Event mapping: three fields that turn a signed delivery into one events row.
 * External ID is always a JSONPath (it is the dedup key); Entity type and
 * Action can each be a fixed value or read from the payload.
 */
export function MappingSection({
	form,
	errors,
	onChange,
}: {
	form: WebhookFormState
	errors: WebhookFormErrors
	onChange: (next: WebhookFormState) => void
}) {
	const { t } = useTranslation('area')
	const formText = useFormText()
	const canWrite = useCanWrite()
	const set = <K extends keyof WebhookFormState>(key: K, value: WebhookFormState[K]) =>
		onChange({ ...form, [key]: value })

	return (
		<section
			className="rounded-xl border border-border bg-card p-4"
			aria-labelledby="mapping-heading"
		>
			<h2 id="mapping-heading" className="text-[13px] font-bold">
				{t('extensions.mapping.title')}
			</h2>
			<p className="text-xs text-muted-foreground">{t('extensions.mapping.description')}</p>

			{/* A viewer sees the mapping filled in but cannot change it. */}
			<fieldset disabled={!canWrite} className="mt-4 grid min-w-0 gap-4 border-0 p-0">
				<div className="grid gap-1.5">
					<Label htmlFor="external-id-path">{t('extensions.mapping.externalId')}</Label>
					<Input
						id="external-id-path"
						value={form.externalIdPath}
						onChange={(e) => set('externalIdPath', e.target.value)}
						placeholder="$.meeting_id"
						className="font-mono"
						aria-invalid={!!errors.externalIdPath}
					/>
					<p className="text-xs text-muted-foreground">{t('extensions.mapping.externalIdHint')}</p>
					<FormError error={formText.error(errors.externalIdPath)} />
				</div>

				<div className="grid gap-1.5">
					<div className="flex items-center justify-between gap-2">
						<Label htmlFor="entity-type">{t('extensions.mapping.entityType')}</Label>
						<ModeToggle
							name={t('extensions.mapping.entityType')}
							mode={form.entityTypeMode}
							onChange={(m) => set('entityTypeMode', m)}
						/>
					</div>
					<Input
						id="entity-type"
						value={form.entityType}
						onChange={(e) => set('entityType', e.target.value)}
						placeholder={form.entityTypeMode === 'path' ? '$.type' : 'fireflies.transcript'}
						className="font-mono"
						aria-invalid={!!errors.entityType}
					/>
					<FormError error={formText.error(errors.entityType)} />
				</div>

				<div className="grid gap-1.5">
					<div className="flex items-center justify-between gap-2">
						<Label htmlFor="event-action">{t('extensions.mapping.action')}</Label>
						<ModeToggle
							name={t('extensions.mapping.action')}
							mode={form.actionMode}
							onChange={(m) => set('actionMode', m)}
						/>
					</div>
					<Input
						id="event-action"
						value={form.action}
						onChange={(e) => set('action', e.target.value)}
						placeholder={form.actionMode === 'path' ? '$.event' : 'ready'}
						className="font-mono"
						aria-invalid={!!errors.action}
					/>
					<p className="text-xs text-muted-foreground">{t('extensions.mapping.actionHint')}</p>
					<FormError error={formText.error(errors.action)} />
				</div>
			</fieldset>
		</section>
	)
}
