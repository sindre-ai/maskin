import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { useReceiptIntake, useReceiptIntakeActions } from '@/hooks/use-receipt-intake'
import type { ReceiptIntakeStatus } from '@/lib/api'
import { uiLocale } from '@/lib/ui-language'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * The ways an owner can hand receipts to an Accounting flow besides uploading in chat: a
 * receiving email address and a command. Shows which are on, lets the owner switch the address
 * off or replace it, and make or revoke command keys. Read once by the flow page.
 * A flow that is not an Accounting flow answers 404 and this renders nothing.
 */
export function ReceiptRoutesPanel({
	workspaceId,
	loopId,
}: {
	workspaceId: string
	loopId: string
}) {
	const { data } = useReceiptIntake(workspaceId, loopId, true)
	if (!data) return null
	return <Panel workspaceId={workspaceId} loopId={loopId} status={data} />
}

function Panel({
	workspaceId,
	loopId,
	status,
}: {
	workspaceId: string
	loopId: string
	status: ReceiptIntakeStatus
}) {
	const { t } = useTranslation('agents')
	const { updateEmail, createKey, revokeKey } = useReceiptIntakeActions(workspaceId, loopId)
	const { email, command, limits } = status
	const [senders, setSenders] = useState(email.allowed_senders.join('\n'))
	const [newKey, setNewKey] = useState<string | null>(null)

	useEffect(() => {
		setSenders(email.allowed_senders.join('\n'))
	}, [email.allowed_senders])

	const sendersChanged = senders.trim() !== email.allowed_senders.join('\n').trim()

	return (
		<section
			aria-label={t('flowView.receipts.title')}
			className="space-y-4 rounded-xl border border-border bg-card px-4 py-3.5"
		>
			<div>
				<h3 className="font-medium text-[13px]">{t('flowView.receipts.title')}</h3>
				<p className="text-[12.5px] text-muted-foreground">
					{email.available ? t('flowView.receipts.introWithEmail') : t('flowView.receipts.intro')}{' '}
					{t('flowView.receipts.limits', {
						types: limits.file_types.join(', '),
						mb: Math.round(limits.max_file_bytes / 1048576),
						cap: limits.daily_cap,
					})}
				</p>
			</div>

			<div className="space-y-2" data-testid="receipt-email-route">
				<div className="flex items-center justify-between gap-3">
					<div>
						<p className="font-medium text-[12.5px]">{t('flowView.receipts.email')}</p>
						<p className="text-[12px] text-muted-foreground">
							{email.available
								? email.enabled
									? t('flowView.receipts.emailOn')
									: t('flowView.receipts.emailOff')
								: t('flowView.receipts.emailUnavailable')}
						</p>
					</div>
					<Switch
						aria-label={t('flowView.receipts.receiveByEmail')}
						checked={email.enabled}
						disabled={!email.available || updateEmail.isPending}
						onCheckedChange={(enabled) => updateEmail.mutate({ enabled })}
					/>
				</div>

				{email.enabled && email.address && (
					<>
						<div className="flex items-center gap-2">
							<code className="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1.5 text-[12px]">
								{email.address}
							</code>
							<CopyButton
								text={email.address}
								label
								ariaLabel={t('flowView.receipts.copyAddress')}
							/>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={updateEmail.isPending}
								onClick={() => updateEmail.mutate({ new_address: true })}
							>
								{t('flowView.receipts.newAddress')}
							</Button>
						</div>
						<div className="space-y-1.5">
							<label htmlFor="receipt-senders" className="text-[12px] text-muted-foreground">
								{email.default_sender
									? t('flowView.receipts.whoMaySendWithDefault', { sender: email.default_sender })
									: t('flowView.receipts.whoMaySend')}
							</label>
							<Textarea
								id="receipt-senders"
								rows={3}
								value={senders}
								onChange={(e) => setSenders(e.target.value)}
								placeholder={email.default_sender ?? ''}
							/>
							<div className="flex items-center justify-between">
								<p className="text-[12px] text-muted-foreground">
									{t('flowView.receipts.counts', { accepted: email.accepted, held: email.held })}
								</p>
								<Button
									type="button"
									size="sm"
									variant="secondary"
									disabled={!sendersChanged || updateEmail.isPending}
									onClick={() =>
										updateEmail.mutate({
											allowed_senders: senders
												.split(/[\n,;]+/)
												.map((s) => s.trim())
												.filter(Boolean),
										})
									}
								>
									{t('flowView.receipts.saveList')}
								</Button>
							</div>
						</div>
					</>
				)}
			</div>

			<div className="space-y-2" data-testid="receipt-command-route">
				<div className="flex items-center justify-between gap-3">
					<div>
						<p className="font-medium text-[12.5px]">{t('flowView.receipts.command')}</p>
						<p className="text-[12px] text-muted-foreground">
							{t('flowView.receipts.commandHint')}
						</p>
					</div>
					<Button
						type="button"
						size="sm"
						variant="secondary"
						disabled={createKey.isPending}
						onClick={() => createKey.mutate(undefined, { onSuccess: (k) => setNewKey(k.key) })}
					>
						{t('flowView.receipts.makeKey')}
					</Button>
				</div>

				{newKey && (
					<div className="space-y-1.5 rounded-md border border-border p-2.5">
						<p className="text-[12px]">{t('flowView.receipts.copyNow')}</p>
						<div className="flex items-center gap-2">
							<code className="min-w-0 flex-1 break-all text-[11.5px]">
								{`curl -X POST ${command.upload_url} -H "Authorization: Bearer ${newKey}" -F file=@receipt.pdf`}
							</code>
							<CopyButton
								text={`curl -X POST ${command.upload_url} -H "Authorization: Bearer ${newKey}" -F file=@receipt.pdf`}
								label
								ariaLabel={t('flowView.receipts.copyCommand')}
							/>
						</div>
					</div>
				)}

				{command.keys.length > 0 ? (
					<ul className="divide-y divide-border text-[12px]">
						{command.keys.map((k) => (
							<li key={k.id} className="flex items-center justify-between gap-3 py-1.5">
								<span>
									rck_…{k.last4}
									<span className="text-muted-foreground">
										{' '}
										{k.last_used_at
											? t('flowView.receipts.lastUsed', {
													date: new Date(k.last_used_at).toLocaleDateString(uiLocale()),
												})
											: t('flowView.receipts.notUsed')}
									</span>
								</span>
								<Button
									type="button"
									size="xs"
									variant="ghost"
									disabled={revokeKey.isPending}
									onClick={() => revokeKey.mutate(k.id)}
								>
									{t('flowView.receipts.revoke')}
								</Button>
							</li>
						))}
					</ul>
				) : (
					<p className="text-[12px] text-muted-foreground">{t('flowView.receipts.noKeys')}</p>
				)}
			</div>
		</section>
	)
}
