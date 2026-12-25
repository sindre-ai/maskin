import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { TriangleAlert } from 'lucide-react'
import { Trans, useTranslation } from 'react-i18next'

/**
 * Reveal-once dialog (design-system/patterns/reveal-once.md): shows the webhook
 * URL and, when the page still holds it, the signing secret, each with a Copy
 * button. The only way out is the primary button; Escape and clicking outside
 * are disabled on purpose, because closing it by accident loses the secret.
 * The URL stays visible on the detail page afterwards, so only the secret
 * carries a never-shown-again warning.
 */
export function WebhookRevealDialog({
	open,
	onDone,
	vendorName,
	webhookUrl,
	secret,
}: {
	open: boolean
	onDone: () => void
	vendorName: string
	webhookUrl: string
	/** Omit after a token regeneration: the secret is not held anywhere to show again. */
	secret?: string
}) {
	const { t } = useTranslation('area')
	const both = `${webhookUrl}\n${secret}`
	return (
		<Dialog open={open}>
			<DialogContent
				onEscapeKeyDown={(e) => e.preventDefault()}
				onPointerDownOutside={(e) => e.preventDefault()}
				onInteractOutside={(e) => e.preventDefault()}
				className="max-h-[100dvh] overflow-y-auto max-sm:top-auto max-sm:bottom-0 max-sm:h-[100dvh] max-sm:content-start max-sm:w-full max-sm:max-w-none max-sm:translate-y-0 max-sm:rounded-none [&>button.absolute]:hidden"
			>
				<DialogHeader>
					<DialogTitle>{t('extensions.reveal.title', { name: vendorName })}</DialogTitle>
					<DialogDescription>
						{secret
							? t('extensions.reveal.descriptionBoth', { name: vendorName })
							: t('extensions.reveal.descriptionUrl', { name: vendorName })}
					</DialogDescription>
				</DialogHeader>

				<div className="grid gap-1.5">
					<Label htmlFor="reveal-webhook-url">{t('extensions.reveal.webhookUrl')}</Label>
					<div className="flex flex-col gap-2 sm:flex-row sm:items-center">
						<code
							id="reveal-webhook-url"
							className="block min-w-0 flex-1 break-all rounded-md border border-border bg-muted px-3 py-2 font-mono text-xs"
						>
							{webhookUrl}
						</code>
						<CopyButton
							text={webhookUrl}
							label={t('shared:action.copy')}
							ariaLabel={t('extensions.webhook.copyUrl')}
							className="max-sm:w-full"
						/>
					</div>
					<p className="text-xs text-muted-foreground">
						{t('extensions.reveal.pasteHint', { name: vendorName })}
					</p>
				</div>

				{secret && (
					<div className="grid gap-1.5">
						<Label htmlFor="reveal-signing-secret">{t('extensions.webhook.signingSecret')}</Label>
						<div className="flex flex-col gap-2 sm:flex-row sm:items-center">
							<code
								id="reveal-signing-secret"
								className="block min-w-0 flex-1 break-all rounded-md border border-border bg-muted px-3 py-2 font-mono text-xs"
							>
								{secret}
							</code>
							<CopyButton
								text={secret}
								label={t('shared:action.copy')}
								ariaLabel={t('extensions.reveal.copySecret')}
								className="max-sm:w-full"
							/>
						</div>
						<p className="text-xs text-muted-foreground">
							{t('extensions.reveal.secretHint', { name: vendorName })}
						</p>
					</div>
				)}

				{secret && (
					<p
						role="note"
						className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
					>
						<TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden />
						<span>
							<Trans
								t={t}
								i18nKey="extensions.reveal.warning"
								components={{ strong: <strong /> }}
							/>
						</span>
					</p>
				)}

				<DialogFooter className="gap-2 sm:gap-0">
					{secret && (
						<CopyButton
							text={both}
							label={t('extensions.reveal.copyBoth')}
							ariaLabel={t('extensions.reveal.copyBoth')}
							className="max-sm:w-full"
						/>
					)}
					<Button type="button" onClick={onDone} className="max-sm:w-full">
						{t('extensions.reveal.saved', { name: vendorName })}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
