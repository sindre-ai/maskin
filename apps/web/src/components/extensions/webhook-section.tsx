import { useFormText } from '@/components/extensions/form-text'
import {
	PRESET_SCHEMES,
	SIGNATURE_SCHEMES,
	type WebhookFormErrors,
	type WebhookFormState,
	formFromRecipe,
	usesTimestamp,
} from '@/components/extensions/webhook-form'
import { FormError } from '@/components/shared/form-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { MaskedSecret } from '@/components/ui/masked-secret'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { useCanWrite } from '@/hooks/use-can-write'
import type { ExtensionResponse, ExtensionSignatureScheme, VendorRecipe } from '@/lib/api'
import { RefreshCw, Wand2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

const CUSTOM_RECIPE = 'custom'

/** Webhook half of the detail page: saved summary, or the editable form. */
export function WebhookSection({
	ext,
	editing,
	form,
	errors,
	recipes,
	onChange,
	onEdit,
	onGenerateSecret,
	generatingSecret,
	onRegenerateToken,
}: {
	ext: ExtensionResponse
	editing: boolean
	form: WebhookFormState
	errors: WebhookFormErrors
	recipes: VendorRecipe[]
	onChange: (next: WebhookFormState) => void
	onEdit: () => void
	onGenerateSecret: () => void
	generatingSecret: boolean
	onRegenerateToken: () => void
}) {
	const { t } = useTranslation('area')
	const formText = useFormText()
	const canWrite = useCanWrite()
	const saved = !!ext.webhookConfig
	const set = <K extends keyof WebhookFormState>(key: K, value: WebhookFormState[K]) =>
		onChange({ ...form, [key]: value })

	if (saved && !editing) {
		const cfg = ext.webhookConfig
		const scheme = [...SIGNATURE_SCHEMES, ...PRESET_SCHEMES].find(
			(s) => s.value === cfg?.signatureScheme,
		)
		return (
			<section aria-labelledby="webhook-heading">
				<div className="flex items-center justify-between gap-3 px-1 pb-1.5">
					<h2 id="webhook-heading" className="settings-label">
						{t('extensions.webhook.title')}
					</h2>
					<ViewerTooltip>
						<Button
							variant="secondary"
							size="sm"
							disabled={!canWrite}
							onClick={onEdit}
							className="max-md:h-11"
						>
							{t('shared:action.edit')}
						</Button>
					</ViewerTooltip>
				</div>

				<dl className="divide-y divide-border-subtle rounded-xl border border-border bg-card">
					<div className="flex flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
						<dt className="text-[13px] text-muted-foreground sm:w-28 sm:shrink-0">
							{t('extensions.webhook.endpoint')}
						</dt>
						<dd className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center">
							<code className="block min-w-0 flex-1 break-all rounded-md bg-muted px-2 py-1 font-mono text-xs">
								{ext.webhookUrl}
							</code>
							{ext.webhookUrl && (
								<CopyButton
									text={ext.webhookUrl}
									label={t('shared:action.copy')}
									ariaLabel={t('extensions.webhook.copyUrl')}
								/>
							)}
						</dd>
					</div>
					<div className="flex flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
						<dt className="text-[13px] text-muted-foreground sm:w-28 sm:shrink-0">
							{t('extensions.webhook.secret')}
						</dt>
						<dd className="min-w-0 flex-1">
							<MaskedSecret aria-label={t('extensions.webhook.secretHidden')} />
							<p className="mt-1 text-xs text-muted-foreground">
								{t('extensions.webhook.secretNote')}
							</p>
						</dd>
					</div>
					<div className="flex flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
						<dt className="text-[13px] text-muted-foreground sm:w-28 sm:shrink-0">
							{t('extensions.webhook.signature')}
						</dt>
						<dd className="min-w-0 flex-1 text-[13px]">
							{scheme ? formText.scheme(scheme.value, scheme.label) : null}
							{cfg?.signatureHeader ? (
								<>
									{' · '}
									<span className="font-mono text-xs">{cfg.signatureHeader}</span>
								</>
							) : null}
						</dd>
					</div>
					<div className="px-4 py-2">
						<ViewerTooltip>
							<Button
								variant="ghost"
								size="sm"
								disabled={!canWrite}
								onClick={onRegenerateToken}
								className="-ml-3 text-muted-foreground max-md:h-11"
							>
								<RefreshCw size={14} />
								{t('extensions.detail.regenerateToken')}
							</Button>
						</ViewerTooltip>
					</div>
				</dl>
			</section>
		)
	}

	const applyRecipe = (slug: string) => {
		if (slug === CUSTOM_RECIPE) return
		const recipe = recipes.find((r) => r.slug === slug)
		if (recipe) onChange(formFromRecipe(recipe, form))
	}

	return (
		<section
			className="rounded-xl border border-border bg-card p-4"
			aria-labelledby="webhook-heading"
		>
			<h2 id="webhook-heading" className="text-[13px] font-bold">
				{t('extensions.webhook.incoming')}
			</h2>
			<p className="text-xs text-muted-foreground">{t('extensions.webhook.incomingHint')}</p>

			{/* A viewer sees the form filled in but cannot change it. */}
			<fieldset disabled={!canWrite} className="mt-4 grid min-w-0 gap-4 border-0 p-0">
				{!saved && recipes.length > 0 && (
					<div className="grid gap-1.5">
						<Label htmlFor="recipe">{t('extensions.webhook.recipe')}</Label>
						<Select defaultValue={CUSTOM_RECIPE} onValueChange={applyRecipe}>
							<SelectTrigger id="recipe" className="sm:max-w-xs">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={CUSTOM_RECIPE}>
									{t('extensions.webhook.recipeCustom')}
								</SelectItem>
								{recipes.map((r) => (
									<SelectItem key={r.slug} value={r.slug}>
										{r.displayName}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				)}

				<div className="grid gap-1.5">
					<Label htmlFor="signature-scheme">{t('extensions.webhook.scheme')}</Label>
					<Select
						value={form.scheme}
						onValueChange={(v) => set('scheme', v as ExtensionSignatureScheme)}
					>
						<SelectTrigger id="signature-scheme" className="sm:max-w-xs">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{[
								...SIGNATURE_SCHEMES,
								...PRESET_SCHEMES.filter((s) => s.value === form.kept?.scheme),
							].map((s) => (
								<SelectItem key={s.value} value={s.value}>
									{formText.scheme(s.value, s.label)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<p className="text-xs text-muted-foreground">{t('extensions.webhook.schemeHint')}</p>
				</div>

				<div className="grid items-start gap-4 sm:grid-cols-2">
					<div className="grid gap-1.5">
						<Label htmlFor="signature-header">{t('extensions.webhook.signatureHeader')}</Label>
						<Input
							id="signature-header"
							value={form.signatureHeader}
							onChange={(e) => set('signatureHeader', e.target.value)}
							placeholder="X-Hub-Signature"
							aria-invalid={!!errors.signatureHeader}
						/>
						<FormError error={formText.error(errors.signatureHeader)} />
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor="signature-prefix">{t('extensions.webhook.signaturePrefix')}</Label>
						<Input
							id="signature-prefix"
							value={form.signaturePrefix}
							onChange={(e) => set('signaturePrefix', e.target.value)}
							placeholder="sha256="
						/>
						<p className="text-xs text-muted-foreground">
							{t('extensions.webhook.signaturePrefixHint')}
						</p>
					</div>
				</div>

				{usesTimestamp(form.scheme) && (
					<div className="grid items-start gap-4 sm:grid-cols-2">
						<div className="grid gap-1.5">
							<Label htmlFor="timestamp-header">{t('extensions.webhook.timestampHeader')}</Label>
							<Input
								id="timestamp-header"
								value={form.timestampHeader}
								onChange={(e) => set('timestampHeader', e.target.value)}
								placeholder="X-Slack-Request-Timestamp"
								aria-invalid={!!errors.timestampHeader}
							/>
							<FormError error={formText.error(errors.timestampHeader)} />
						</div>
						<div className="grid gap-1.5">
							<Label htmlFor="timestamp-template">{t('extensions.webhook.signedText')}</Label>
							<Input
								id="timestamp-template"
								value={form.timestampBodyTemplate}
								onChange={(e) => set('timestampBodyTemplate', e.target.value)}
								placeholder={
									form.scheme === 'ed25519' ? '{timestamp}|{body}' : 'v0:{timestamp}:{body}'
								}
								aria-invalid={!!errors.timestampBodyTemplate}
							/>
							<FormError error={formText.error(errors.timestampBodyTemplate)} />
						</div>
					</div>
				)}

				<div className="grid gap-1.5">
					<Label htmlFor="signing-secret">
						{form.scheme === 'ed25519'
							? t('extensions.webhook.vendorKey')
							: t('extensions.webhook.signingSecret')}
					</Label>
					<div className="flex flex-col gap-2 sm:flex-row">
						<Input
							id="signing-secret"
							type={form.scheme === 'ed25519' ? 'text' : 'password'}
							autoComplete="off"
							value={form.signingSecret}
							onChange={(e) => set('signingSecret', e.target.value)}
							placeholder={
								form.scheme === 'ed25519'
									? saved
										? t('extensions.webhook.keepKey')
										: t('extensions.webhook.pasteKey')
									: saved
										? t('extensions.webhook.keepSecret')
										: t('extensions.webhook.pasteSecret')
							}
							aria-invalid={!!errors.signingSecret}
							className="sm:flex-1"
						/>
						{form.scheme !== 'ed25519' && (
							<Button
								type="button"
								variant="secondary"
								onClick={onGenerateSecret}
								disabled={generatingSecret}
							>
								<Wand2 size={14} />
								{t('extensions.webhook.generate')}
							</Button>
						)}
					</div>
					<p className="text-xs text-muted-foreground">
						{form.scheme === 'ed25519'
							? t('extensions.webhook.keyHint')
							: t('extensions.webhook.secretHint')}
					</p>
					<FormError error={formText.error(errors.signingSecret)} />
				</div>
			</fieldset>
		</section>
	)
}
