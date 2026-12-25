import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/cn'
import { Link } from '@tanstack/react-router'
import { Lock } from 'lucide-react'
import { useEffect, useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'

interface SecretDetectedCardProps {
	/** high blocks the send (indigo); low only asks (amber). */
	variant: 'high' | 'low'
	/** One-line diagnostic, for example "Looks like a Cloudflare API token". */
	diagnostic: string
	/** First and last characters only, never the whole value. */
	mask: string
	/** Display name for the service, high variant only. */
	service?: string
	/** The agent the message was addressed to. */
	agentName: string
	/** False when this composer has no session to vault into. */
	canVault: boolean
	/** The agent is restarting after a vault; vaulting another secret waits for it. */
	restarting?: boolean
	busy?: boolean
	error?: string | null
	onVault?: () => void
	onSendAsIs?: () => void
	onEdit?: () => void
	onCancel: () => void
}

/**
 * The chat card shown when the composer guard stops a send. Visually distinct from a
 * normal message on purpose: it is the security-load-bearing moment of the in-chat
 * vault flow. No CTA fires on Enter, only on an explicit press, and Esc cancels.
 */
export function SecretDetectedCard({
	variant,
	diagnostic,
	mask,
	service,
	agentName,
	canVault,
	restarting = false,
	busy = false,
	error = null,
	onVault,
	onSendAsIs,
	onEdit,
	onCancel,
}: SecretDetectedCardProps) {
	const { t } = useTranslation('chats')
	const headingId = useId()
	const describedById = useId()
	const primaryRef = useRef<HTMLButtonElement>(null)
	const high = variant === 'high'

	// Focus the primary button on open, and again when a busy state ends: the buttons
	// are disabled while busy, which drops focus to the page and silences Esc.
	useEffect(() => {
		if (!busy) primaryRef.current?.focus()
	}, [busy])

	return (
		// biome-ignore lint/a11y/useSemanticElements: role=dialog on a non-modal inline card is deliberate, see the SPEC accessibility notes
		<div
			role="dialog"
			aria-labelledby={headingId}
			aria-describedby={describedById}
			onKeyDown={(e) => {
				if (e.key === 'Escape' && !busy) {
					e.preventDefault()
					onCancel()
				}
			}}
			className={cn(
				'flex flex-col gap-3 rounded-xl border p-4',
				high ? 'border-border bg-muted/40' : 'border-warning/40 bg-warning/10',
			)}
		>
			<div className="flex items-start gap-2">
				{high ? (
					<Lock size={16} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden />
				) : null}
				<h3 id={headingId} className="text-sm font-semibold">
					{high
						? t('secretDetectedCard.looksLikeAKeyNotSent')
						: t('secretDetectedCard.maybeNotASecret')}
				</h3>
			</div>

			<div id={describedById} className="flex flex-col gap-2 text-sm">
				{high ? (
					<>
						<p>
							{t('secretDetectedCard.messageHiddenNothingSent', { diagnostic, mask, agentName })}
						</p>
						{canVault ? (
							<div className="rounded-md border border-border bg-background px-3 py-2 text-xs">
								<p className="mb-1 font-mono text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
									{t('secretDetectedCard.whatWillBeSaved')}
								</p>
								<p>{t('secretDetectedCard.serviceName', { service })}</p>
								<p>{t('secretDetectedCard.typeApiKey')}</p>
								<p>{t('secretDetectedCard.valueMask', { mask })}</p>
							</div>
						) : null}
					</>
				) : (
					<p>{t('secretDetectedCard.pausedToDoubleCheck', { mask, diagnostic })}</p>
				)}
				{high && !canVault ? (
					<p className="text-xs text-muted-foreground">
						{restarting
							? t('secretDetectedCard.messagesStillSend', { agentName })
							: t('secretDetectedCard.chatCantSaveKeyYet')}
					</p>
				) : null}
			</div>

			{error ? (
				<p
					role="alert"
					className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-xs text-error"
				>
					{error}
				</p>
			) : null}

			<div className="flex flex-col gap-2 sm:flex-row">
				{high ? (
					canVault ? (
						<Button ref={primaryRef} type="button" disabled={busy} onClick={onVault}>
							{busy ? <Spinner /> : null}
							{t('secretDetectedCard.saveKey')}
						</Button>
					) : null
				) : (
					<Button ref={primaryRef} type="button" disabled={busy} onClick={onSendAsIs}>
						{busy ? <Spinner /> : null}
						{t('secretDetectedCard.sendAsIs')}
					</Button>
				)}
				{!high && onEdit ? (
					<Button type="button" variant="outline" disabled={busy} onClick={onEdit}>
						{t('secretDetectedCard.editMessage')}
					</Button>
				) : null}
				{high ? (
					<Button
						ref={canVault ? undefined : primaryRef}
						type="button"
						variant={canVault ? 'ghost' : 'outline'}
						disabled={busy}
						onClick={onCancel}
					>
						{t('secretDetectedCard.cancelMessage')}
					</Button>
				) : null}
			</div>

			{high ? (
				<p className="text-xs text-muted-foreground">
					{t('secretDetectedCard.nextYouCanRenameThe')}
				</p>
			) : null}
			{high && restarting ? null : (
				<p className="text-xs text-muted-foreground">
					{high
						? t('secretDetectedCard.decideAboutTheKey')
						: t('secretDetectedCard.lowConfidenceMatch')}
				</p>
			)}
		</div>
	)
}

/** The four moments of the green card (SPEC 7c-1 to 7c-4). The card never changes shape, only its status line. */
export type VaultedPhase = 'resuming' | 'live' | 'failed' | 'undone'

interface VaultedCardProps {
	credentialName: string
	/** Where View in Keychain points. */
	workspaceId: string
	integrationId: string
	agentCount: number
	agentName: string
	phase: VaultedPhase
	undoAvailable: boolean
	undoing: boolean
	retrying: boolean
	/** Undone only: false when the session holding the key could not be stopped. */
	sessionEnded: boolean
	error: string | null
	onUndo: () => void
	onRetry: () => void
}

const PILL = 'shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium'

/** 7c-1 resuming, 7c-2 resumed, 7c-3 relaunch failed, 7c-4 undone. */
export function VaultedCard({
	credentialName,
	workspaceId,
	agentCount,
	agentName,
	phase,
	undoAvailable,
	undoing,
	retrying,
	sessionEnded,
	error,
	onUndo,
	onRetry,
}: VaultedCardProps) {
	const { t } = useTranslation('chats')
	// The detail page only exists behind this flag, so the link would 404 without it.
	if (phase === 'undone') {
		return (
			<output className="flex flex-col gap-1 rounded-xl border border-border bg-muted p-4 text-sm">
				<div className="flex items-center justify-between gap-2">
					<h3 className="font-semibold">
						{t('secretDetectedCard.undoneIsRemoved', { name: credentialName })}
					</h3>
					<span className={cn(PILL, 'border-border text-muted-foreground')}>
						{sessionEnded ? t('secretDetectedCard.ended') : t('secretDetectedCard.stillRunning')}
					</span>
				</div>
				<p className="text-xs text-muted-foreground">
					{sessionEnded
						? t('secretDetectedCard.sessionHasEnded')
						: t('secretDetectedCard.couldntStopSession', { agentName })}
				</p>
			</output>
		)
	}
	const resuming = phase === 'resuming' || retrying
	const failed = phase === 'failed' && !retrying
	return (
		<output className="flex flex-col gap-2 rounded-xl border border-success/40 bg-success/10 p-4 text-sm">
			<div className="flex items-center justify-between gap-2">
				<h3 className="font-semibold">
					{t('secretDetectedCard.savedCanBeUsedBy', { name: credentialName, count: agentCount })}
				</h3>
				{resuming ? (
					<span className={cn(PILL, 'border-brand/40 text-brand')}>
						{t('secretDetectedCard.restarting')}
					</span>
				) : (
					<span className={cn(PILL, 'border-success/40')}>{t('secretDetectedCard.live')}</span>
				)}
			</div>
			<p className="text-xs text-muted-foreground">
				{t('secretDetectedCard.encryptedAndHiddenFromThis')}
			</p>
			{resuming ? (
				<output className="flex flex-col gap-0.5" aria-live="polite">
					<p className="flex items-center gap-2 text-sm">
						<Spinner />
						{t('secretDetectedCard.restartingWithTheNewKey')}
					</p>
					<p className="text-xs text-muted-foreground">
						{t('secretDetectedCard.restartingAgentMessagesStillSend', { agentName })}
					</p>
				</output>
			) : null}
			{failed ? (
				<p
					role="alert"
					className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-xs text-error"
				>
					{t('secretDetectedCard.couldntRestartAgent', { agentName })}
				</p>
			) : null}
			{error ? (
				<p
					role="alert"
					className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-xs text-error"
				>
					{error}
				</p>
			) : null}
			<div className="flex flex-col gap-1">
				<div className="flex flex-wrap gap-2">
					{failed ? (
						<Button type="button" size="sm" onClick={onRetry}>
							{t('secretDetectedCard.retry')}
						</Button>
					) : null}
					<Button asChild variant="outline" size="sm">
						<Link to="/$workspaceId/settings/keychain" params={{ workspaceId }}>
							{t('secretDetectedCard.viewInKeychain')}
						</Link>
					</Button>
					{undoAvailable ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={undoing}
							onClick={onUndo}
							data-testid="vaulted-undo"
						>
							{undoing ? t('secretDetectedCard.undoing') : t('secretDetectedCard.undo')}
						</Button>
					) : null}
				</div>
				{undoAvailable ? (
					<p className="text-xs text-muted-foreground">
						{t('secretDetectedCard.undoWithin5MinUndoing')}
					</p>
				) : null}
			</div>
		</output>
	)
}
