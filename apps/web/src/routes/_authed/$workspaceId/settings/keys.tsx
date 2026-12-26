import { usePlanPercentEnabled } from '@/components/billing/plan-percent-context'
import { EmptyState } from '@/components/shared/empty-state'
import { FormError } from '@/components/shared/form-error'
import { RouteError } from '@/components/shared/route-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Switch } from '@/components/ui/switch'
import { useCanWrite } from '@/hooks/use-can-write'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useUpdateWorkspace } from '@/hooks/use-workspaces'
import {
	type ClaudeOAuthImportInput,
	type ClaudeOAuthSlot,
	type ClaudeOAuthSlotInfo,
	api,
} from '@/lib/api'
import { getCredentialsCommand, parseClaudeCredentials } from '@/lib/claude-oauth'
import { cn } from '@/lib/cn'
import { queryKeys } from '@/lib/query-keys'
import { useWorkspace } from '@/lib/workspace-context'
import { VIEWER_READ_ONLY_MESSAGE } from '@/lib/workspace-role'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { ArrowUp, ChevronDown, ChevronRight, Eye, EyeOff, Pencil, Unplug } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/settings/keys')({
	component: KeysPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function KeysPage() {
	const { t } = useTranslation('area')
	const { workspace, workspaceId } = useWorkspace()
	const enterprise = Boolean(workspace.enterprise)
	return (
		<div className="space-y-6">
			{enterprise ? (
				<div className="max-w-[760px] space-y-6">
					<div id="claude-subscriptions" className="border-t border-border pt-6">
						<ClaudeOAuthSection workspaceId={workspaceId} />
					</div>

					<div id="llm-api-keys" className="border-t border-border pt-6">
						<LLMKeysEditor workspace={workspace} workspaceId={workspaceId} />
					</div>

					<div className="border-t border-border pt-6">
						<CustomLlmEditor workspace={workspace} workspaceId={workspaceId} />
					</div>
				</div>
			) : (
				// Every section above is gated on `enterprise`, so a workspace without
				// that grant would otherwise render a blank page. `byollm_allowed` is an
				// ops grant, not a self-serve toggle, so this says who enables it
				// instead of offering a dead button.
				<EmptyState
					title={t('access.keys.disabled.title')}
					description={t('access.keys.disabled.description')}
					action={
						<Button variant="outline" size="sm" className="rounded-full font-semibold" asChild>
							<Link to="/$workspaceId/settings/billing" params={{ workspaceId }}>
								{t('access.keys.disabled.action')}
							</Link>
						</Button>
					}
				/>
			)}
		</div>
	)
}

// Map a classified failover reason (written by the classifier in T4/T6) to
// the wording keys of the customer-facing line shown next to the unhealthy subscription. Reasons
// outside this map render generically rather than leaking raw codes.
const FAILOVER_REASON_COPY: Record<string, { slotLine: string; bannerBody: string }> = {
	auth_failed: {
		slotLine: 'access.keys.failover.authFailed.slot',
		bannerBody: 'access.keys.failover.reconnect.banner',
	},
	token_expired: {
		slotLine: 'access.keys.failover.tokenExpired.slot',
		bannerBody: 'access.keys.failover.reconnect.banner',
	},
	quota_exhausted_5h: {
		slotLine: 'access.keys.failover.quota5h.slot',
		bannerBody: 'access.keys.failover.quota5h.banner',
	},
	quota_exhausted_weekly: {
		slotLine: 'access.keys.failover.quotaWeekly.slot',
		bannerBody: 'access.keys.failover.quotaWeekly.banner',
	},
	quota_exhausted: {
		slotLine: 'access.keys.failover.quota.slot',
		bannerBody: 'access.keys.failover.quota.banner',
	},
}

/**
 * Cards are labelled by POSITION in the failover chain, not by slot id: the
 * first one connected is the primary, the second is the backup, and anything
 * after that is a numbered fallback. Ids stay stable when a subscription in
 * the middle is disconnected, so position is the only thing that reliably
 * describes when a credential gets used.
 */
function slotLabel(position: number, t: TFunction): string {
	if (position === 0) return t('access.keys.slot.primary')
	if (position === 1) return t('access.keys.slot.backup')
	return t('access.keys.slot.fallback', { n: position + 1 })
}

/** "expires in 3d" / "expires in 4h" / "expires in 20m", as one sentence so each language orders it its own way. */
function formatExpiry(expiresAt: number | undefined, t: TFunction): string {
	if (!expiresAt) return t('access.keys.expiresNone')
	const remaining = expiresAt - Date.now()
	if (remaining <= 0) return t('access.keys.expiresExpired')
	const hours = Math.floor(remaining / (1000 * 60 * 60))
	if (hours > 24) return t('access.keys.expiresDays', { n: Math.floor(hours / 24) })
	if (hours > 0) return t('access.invite.expiresHours', { n: hours })
	return t('access.invite.expiresMinutes', { n: Math.floor(remaining / (1000 * 60)) })
}

function ClaudeOAuthSection({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('area')
	const queryClient = useQueryClient()
	// With the percent display on, no dollar figure is shown anywhere, including the free default.
	const percentOn = usePlanPercentEnabled()
	const [pasteSlot, setPasteSlot] = useState<ClaudeOAuthSlot | null>(null)

	const invalidate = useCallback(
		() => queryClient.invalidateQueries({ queryKey: queryKeys.claudeOauth.status(workspaceId) }),
		[queryClient, workspaceId],
	)

	const statusQuery = useQuery({
		queryKey: queryKeys.claudeOauth.status(workspaceId),
		queryFn: () => api.claudeOauth.status(workspaceId),
	})

	const status = statusQuery.data
	const chain = status?.chain ?? []
	const connectedSlots = chain
		.map((id) => status?.slots[id])
		.filter((info): info is ClaudeOAuthSlotInfo => Boolean(info))
	const head = connectedSlots[0]
	const canAddMore = (status?.slots_remaining ?? MAX_SLOTS_FALLBACK) > 0

	// "Running on a fallback": sessions are served by something other than the
	// first subscription in the list, and we know why the first one stepped
	// aside.
	const lastSlot = connectedSlots[connectedSlots.length - 1]
	// Nothing left to fall over to: the active slot is the last in the chain
	// and carries a failure record. A multi-slot chain always counts. A lone
	// credential counts too, but only while it is still failing: `valid` is the
	// status endpoint's live refresh of the active slot, so a record left over
	// from before a re-import (or one this credential has since recovered from)
	// reads as stale and does not count.
	const loneCredentialDead = connectedSlots.length === 1 && status?.valid === false
	const chainExhausted = Boolean(
		status?.connected &&
			lastSlot &&
			status.active_slot === lastSlot.slot &&
			lastSlot.failure_reason &&
			(connectedSlots.length > 1 || loneCredentialDead),
	)
	const failedOver = Boolean(
		!chainExhausted &&
			status?.connected &&
			head &&
			status.active_slot !== head.slot &&
			head.failure_reason,
	)
	const reasonCopy = head?.failure_reason ? FAILOVER_REASON_COPY[head.failure_reason] : undefined
	// -1 when `active_slot` isn't in the rendered chain. slotLabel(-1) reads
	// "Fallback 0"; stay vague rather than name a position we haven't found.
	const activePosition = connectedSlots.findIndex((info) => info.slot === status?.active_slot)

	const closePaste = useCallback(() => setPasteSlot(null), [])

	return (
		<div>
			<div>
				<Label className="mb-1 text-[15px] font-semibold text-foreground">
					{percentOn ? t('access.keys.defaultLlm.titlePercent') : t('access.keys.defaultLlm.title')}
				</Label>
				<p className="text-[13px] text-muted-foreground mb-6">
					<Trans
						t={t}
						i18nKey={
							percentOn
								? 'access.keys.defaultLlm.descriptionPercent'
								: 'access.keys.defaultLlm.description'
						}
						components={{ b: <b /> }}
					/>
				</p>
			</div>
			<Label className="mb-1 text-[15px] font-semibold text-foreground">
				{t('access.keys.subscriptions.title')}
			</Label>
			<p className="text-[13px] text-muted-foreground mb-3">
				{t('access.keys.subscriptions.description')}
			</p>

			{chainExhausted && <ExhaustedBanner />}

			{failedOver && reasonCopy && head && (
				<FailoverBanner
					reasonCopy={reasonCopy}
					reasonCode={head.failure_reason ?? ''}
					activeLabel={
						activePosition >= 0
							? slotLabel(activePosition, t)
							: t('access.keys.anotherSubscription')
					}
				/>
			)}

			<div className="grid grid-cols-1 md:grid-cols-2 gap-3" data-testid="claude-oauth-slots">
				{connectedSlots.map((info, position) => (
					<SlotCard
						key={info.slot}
						info={info}
						position={position}
						activeSlot={status?.active_slot}
						chainExhausted={chainExhausted}
						workspaceId={workspaceId}
						onSuccess={invalidate}
						onReplaceClick={() => setPasteSlot(info.slot)}
					/>
				))}
				{canAddMore && (
					<AddSlotCard
						position={connectedSlots.length}
						onConnectClick={() => setPasteSlot(connectedSlots.length === 0 ? 'primary' : NEW_SLOT)}
					/>
				)}
			</div>

			{pasteSlot && (
				<PasteFlow
					workspaceId={workspaceId}
					initialSlot={pasteSlot}
					connectedSlots={connectedSlots}
					canAddMore={canAddMore}
					onClose={closePaste}
					onSuccess={invalidate}
				/>
			)}
		</div>
	)
}

/** Sentinel understood by POST /claude-oauth/import — append to the chain. */
const NEW_SLOT = 'new'

/**
 * Only used before the first status response lands, to decide whether to offer
 * the "add" card. The server is the authority on the real cap.
 */
const MAX_SLOTS_FALLBACK = 10

function AddSlotCard({
	position,
	onConnectClick,
}: {
	position: number
	onConnectClick: () => void
}) {
	const { t } = useTranslation('area')
	const canWrite = useCanWrite()
	const isFirst = position === 0
	return (
		<div
			className="rounded-xl border border-dashed border-border bg-transparent p-4 space-y-2"
			data-slot="add"
			data-testid="slot-add"
		>
			<div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
				{slotLabel(position, t)}
			</div>
			<div className="text-sm font-medium text-muted-foreground">
				{isFirst ? t('access.keys.add.noneConnected') : t('access.keys.add.another')}
			</div>
			<p className="text-xs text-muted-foreground leading-snug">
				{isFirst ? t('access.keys.add.firstDescription') : t('access.keys.add.anotherDescription')}
			</p>
			<ViewerTooltip>
				<Button
					variant="outline"
					size="sm"
					className="rounded-full font-semibold"
					disabled={!canWrite}
					onClick={onConnectClick}
				>
					{isFirst ? t('access.keys.add.importFirst') : t('access.keys.add.importAnother')}
				</Button>
			</ViewerTooltip>
		</div>
	)
}

interface SlotCardProps {
	info: ClaudeOAuthSlotInfo
	position: number
	activeSlot: ClaudeOAuthSlot | undefined
	chainExhausted: boolean
	workspaceId: string
	onSuccess: () => void
	onReplaceClick: () => void
}

function SlotCard({
	info,
	position,
	activeSlot,
	chainExhausted,
	workspaceId,
	onSuccess,
	onReplaceClick,
}: SlotCardProps) {
	const { t } = useTranslation('area')
	const slot = info.slot
	const canWrite = useCanWrite()
	const disconnectMutation = useMutation({
		mutationFn: () => api.claudeOauth.disconnect(workspaceId, slot),
		onSuccess,
	})

	const promoteMutation = useMutation({
		mutationFn: () => api.claudeOauth.promote(workspaceId, slot),
		onSuccess,
	})

	const renameMutation = useMutation({
		mutationFn: (nickname: string) => api.claudeOauth.rename(workspaceId, slot, nickname),
		onSuccess,
		onError: () => {
			editingNickname.current = false
			setNicknameDraft(info.nickname ?? '')
		},
	})

	const [nicknameDraft, setNicknameDraft] = useState(info.nickname ?? '')
	// True from focus until the rename settles. Any status refetch that lands
	// in that window — a sibling mutation on this page invalidates the same
	// query — must not reset the field to the server's value and delete what
	// the user is halfway through typing.
	const editingNickname = useRef(false)
	useEffect(() => {
		if (editingNickname.current) return
		setNicknameDraft(info.nickname ?? '')
	}, [info.nickname])

	const nicknameInputRef = useRef<HTMLInputElement>(null)
	// Set by Esc so the blur that follows leaves the field without saving.
	const cancelNicknameEdit = useRef(false)

	const handleNicknameBlur = () => {
		if (cancelNicknameEdit.current) {
			cancelNicknameEdit.current = false
			editingNickname.current = false
			return
		}
		const trimmed = nicknameDraft.trim()
		if (trimmed === (info.nickname ?? '')) {
			editingNickname.current = false
			return
		}
		renameMutation.mutate(trimmed, {
			// Release the guard only once the server has the new value, so the
			// refetch this mutation triggers can't roll the field back either.
			onSettled: () => {
				editingNickname.current = false
			},
		})
	}

	const label = slotLabel(position, t)
	const nicknamePlaceholder = t('access.keys.nickname.placeholder')
	const isActive = activeSlot === slot
	const reasonCopy = info.failure_reason ? FAILOVER_REASON_COPY[info.failure_reason] : undefined
	// A recorded failure only means "unhealthy" while something else is
	// serving: once this subscription is the active one again, session start
	// has either cleared the record or is about to re-probe it. The exception
	// is the end of the chain: the last subscription (or a lone one that is
	// still failing) stays active when it is rejected too, so its record is
	// current, not stale.
	const isUnhealthy = Boolean(info.failure_reason) && (!isActive || chainExhausted)
	const unhealthyLine = isUnhealthy
		? (reasonCopy?.slotLine ?? 'access.keys.failover.rejected.slot')
		: null

	return (
		<div
			className="rounded-xl border border-border bg-card p-4 space-y-2"
			data-slot={slot}
			data-testid={`slot-${slot}`}
			data-position={position}
		>
			<div className="flex items-center justify-between gap-2">
				<span className="text-xs font-semibold uppercase tracking-wide text-foreground">
					{label}
				</span>
				{isActive && (
					<span
						className="inline-flex items-center rounded-full bg-success/15 text-success px-2 py-0.5 text-[11px] font-medium"
						aria-label={t('access.keys.inUseAria')}
					>
						{t('access.keys.inUse')}
					</span>
				)}
			</div>
			<div>
				<ViewerTooltip className="inline-flex max-w-full">
					<div className="flex items-center gap-1 w-fit max-w-full">
						<input
							ref={nicknameInputRef}
							type="text"
							value={nicknameDraft}
							onChange={(e) => {
								setNicknameDraft(e.target.value)
								if (renameMutation.isError) renameMutation.reset()
							}}
							onBlur={handleNicknameBlur}
							onKeyDown={(e) => {
								if (e.key === 'Enter') e.currentTarget.blur()
								if (e.key === 'Escape') {
									cancelNicknameEdit.current = true
									setNicknameDraft(info.nickname ?? '')
									e.currentTarget.blur()
								}
							}}
							placeholder={nicknamePlaceholder}
							onFocus={() => {
								editingNickname.current = true
							}}
							maxLength={60}
							size={Math.max(nicknameDraft.length, nicknamePlaceholder.length)}
							disabled={renameMutation.isPending || !canWrite}
							aria-label={t('access.keys.nickname.aria', { label })}
							data-testid={`slot-${slot}-nickname`}
							className="min-w-0 max-w-full bg-transparent border-none outline-none text-sm font-medium text-foreground placeholder:text-muted-foreground/70 focus:outline-none px-0 py-0 disabled:opacity-60"
						/>
						<button
							type="button"
							onClick={() => nicknameInputRef.current?.focus()}
							className="shrink-0 text-muted-foreground/60 hover:text-foreground transition-colors"
							aria-label={t('access.keys.nickname.editAria', { label })}
							tabIndex={-1}
						>
							<Pencil size={12} />
						</button>
					</div>
				</ViewerTooltip>
				{renameMutation.isError && (
					<FormError error={renameMutation.error?.message || t('access.keys.nickname.failed')} />
				)}
			</div>
			<div className="flex items-center gap-2 flex-wrap">
				<div
					className={cn('size-2 rounded-full', isUnhealthy ? 'bg-warning' : 'bg-success')}
					aria-hidden="true"
				/>
				<span className="text-sm font-medium text-foreground">
					{isUnhealthy ? t('access.keys.unhealthy') : t('access.keys.connected')}
				</span>
				{info.subscription_type && (
					<span
						className={cn(
							'rounded-full px-2 py-0.5 text-xs',
							isUnhealthy ? 'bg-warning/15 text-warning' : 'bg-muted text-muted-foreground',
						)}
					>
						{info.subscription_type}
					</span>
				)}
				<span className="text-xs text-muted-foreground">{formatExpiry(info.expires_at, t)}</span>
				{info.fingerprint && (
					<span className="text-xs font-mono text-muted-foreground">
						{t('access.keys.fingerprint', { id: info.fingerprint })}
					</span>
				)}
			</div>
			{unhealthyLine && <p className="text-xs text-warning">{t(unhealthyLine)}</p>}
			<div className="flex flex-wrap gap-2 pt-1">
				{position > 0 && (
					<ViewerTooltip>
						<Button
							variant="outline"
							size="sm"
							onClick={() => promoteMutation.mutate()}
							disabled={promoteMutation.isPending || !canWrite}
						>
							<ArrowUp size={14} className="mr-1" />
							{promoteMutation.isPending ? t('access.keys.moving') : t('access.keys.useFirst')}
						</Button>
					</ViewerTooltip>
				)}
				<ViewerTooltip>
					<Button
						variant="ghost"
						size="sm"
						className="rounded-full font-semibold"
						disabled={!canWrite}
						onClick={onReplaceClick}
					>
						{t('access.keys.replace')}
					</Button>
				</ViewerTooltip>
				<ViewerTooltip>
					<Button
						variant="ghost"
						size="sm"
						onClick={() => disconnectMutation.mutate()}
						disabled={disconnectMutation.isPending || !canWrite}
					>
						<Unplug size={14} className="mr-1" />
						{t('access.keys.disconnect')}
					</Button>
				</ViewerTooltip>
			</div>
		</div>
	)
}

function ExhaustedBanner() {
	const { t } = useTranslation('area')
	return (
		<div
			className="rounded-md border border-warning/30 bg-warning/5 px-3 py-3 mb-3"
			data-testid="exhausted-banner"
		>
			<p className="text-sm font-bold text-warning">{t('access.keys.exhausted')}</p>
		</div>
	)
}

function FailoverBanner({
	reasonCopy,
	reasonCode,
	activeLabel,
}: {
	reasonCopy: (typeof FAILOVER_REASON_COPY)[string]
	reasonCode: string
	activeLabel: string
}) {
	const { t } = useTranslation('area')
	const [showVerbatim, setShowVerbatim] = useState(false)
	return (
		<div
			className="rounded-md border border-warning/30 bg-warning/5 px-3 py-3 mb-3 space-y-2"
			data-testid="failover-banner"
		>
			<p className="text-sm font-bold text-warning">
				{t('access.keys.runningOn', { slot: activeLabel.toLowerCase() })}
			</p>
			<p className="text-xs text-foreground/80">{t(reasonCopy.bannerBody)}</p>
			<button
				type="button"
				className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
				onClick={() => setShowVerbatim((v) => !v)}
				aria-expanded={showVerbatim}
			>
				{showVerbatim ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
				{t('access.keys.failureDetail')}
			</button>
			{showVerbatim && (
				<pre className="mt-1 text-xs font-mono text-muted-foreground bg-muted/30 rounded p-2 whitespace-pre-wrap overflow-auto max-h-40">
					{t('access.keys.classifiedReason', { reason: reasonCode })}
				</pre>
			)}
		</div>
	)
}

interface PasteFlowProps {
	workspaceId: string
	initialSlot: ClaudeOAuthSlot
	connectedSlots: ClaudeOAuthSlotInfo[]
	canAddMore: boolean
	onClose: () => void
	onSuccess: () => void
}

function PasteFlow({
	workspaceId,
	initialSlot,
	connectedSlots,
	canAddMore,
	onClose,
	onSuccess,
}: PasteFlowProps) {
	const { t } = useTranslation('area')
	const canWrite = useCanWrite()
	const [pasteValue, setPasteValue] = useState('')
	const [slot, setSlot] = useState<string>(initialSlot)
	const [parseError, setParseError] = useState('')

	const importMutation = useMutation({
		mutationFn: (tokens: ClaudeOAuthImportInput) => api.claudeOauth.import(workspaceId, tokens),
		onSuccess: () => {
			setPasteValue('')
			onSuccess()
			onClose()
		},
	})

	const handleImport = () => {
		if (!canWrite) return
		setParseError('')
		const parsed = parseClaudeCredentials(pasteValue)
		if (!parsed) {
			setParseError(t('access.keys.paste.parseError'))
			return
		}
		importMutation.mutate({ ...parsed, slot })
	}

	return (
		<div
			className="mt-3 rounded-lg border border-border bg-muted/30 p-3 space-y-3"
			data-testid="paste-flow"
		>
			<p className="text-xs text-muted-foreground">{t('access.keys.paste.run')}</p>
			<code className="block rounded-md border border-border bg-muted px-3 py-2 text-xs font-mono select-all">
				{getCredentialsCommand()}
			</code>
			<textarea
				value={pasteValue}
				onChange={(e) => setPasteValue(e.target.value)}
				placeholder={t('access.keys.paste.placeholder')}
				className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs font-mono min-h-[80px] resize-y focus:outline-none focus:ring-1 focus:ring-accent"
			/>
			<div className="space-y-1.5">
				<Label className="text-xs text-muted-foreground">{t('access.keys.paste.saveAs')}</Label>
				<RadioGroup
					value={slot}
					onValueChange={setSlot}
					className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-4"
					aria-label={t('access.keys.paste.saveAsAria')}
				>
					{connectedSlots.map((info, position) => (
						<label
							key={info.slot}
							htmlFor={`paste-slot-${info.slot}`}
							className="flex items-center gap-2 text-sm text-foreground cursor-pointer"
						>
							<RadioGroupItem value={info.slot} id={`paste-slot-${info.slot}`} />
							{t('access.keys.paste.replaceLabel', {
								label: info.nickname?.trim() || slotLabel(position, t),
							})}
						</label>
					))}
					{canAddMore && connectedSlots.length > 0 && (
						<label
							htmlFor="paste-slot-new"
							className="flex items-center gap-2 text-sm text-foreground cursor-pointer"
						>
							<RadioGroupItem value={NEW_SLOT} id="paste-slot-new" />
							{t('access.keys.paste.addAs', { label: slotLabel(connectedSlots.length, t) })}
						</label>
					)}
					{connectedSlots.length === 0 && (
						<label
							htmlFor="paste-slot-primary"
							className="flex items-center gap-2 text-sm text-foreground cursor-pointer"
						>
							<RadioGroupItem value="primary" id="paste-slot-primary" />
							{t('access.keys.slot.primary')}
						</label>
					)}
				</RadioGroup>
			</div>
			{(parseError || importMutation.isError) && (
				<p className="text-xs text-error">
					{parseError || importMutation.error?.message || t('access.keys.paste.failed')}
				</p>
			)}
			<div className="flex gap-2">
				<Button
					onClick={handleImport}
					disabled={!pasteValue.trim() || importMutation.isPending || !canWrite}
					size="sm"
				>
					{importMutation.isPending
						? t('access.keys.paste.importing')
						: t('access.keys.paste.import')}
				</Button>
				<Button
					variant="ghost"
					size="sm"
					onClick={() => {
						setPasteValue('')
						setParseError('')
						onClose()
					}}
				>
					{t('shared:action.cancel')}
				</Button>
			</div>
		</div>
	)
}

const llmProviders = [
	{ key: 'anthropic' as const, label: 'Anthropic', placeholder: 'sk-ant-...' },
	{ key: 'openai' as const, label: 'OpenAI', placeholder: 'sk-...' },
]

/** What the settings screen shows of a saved key: it never has the key itself. */
function SavedKey({
	hint,
	onReplace,
	onClear,
	disabled,
	testId,
	replaceRef,
}: {
	hint: string | null | undefined
	onReplace: () => void
	onClear: () => void
	disabled?: boolean
	testId: string
	replaceRef?: React.Ref<HTMLButtonElement>
}) {
	const canWrite = useCanWrite()
	const { t } = useTranslation('area')
	return (
		<div className="flex items-center gap-2" data-testid={testId}>
			<span className="flex-1 text-sm text-foreground">
				{hint ? (
					<Trans
						t={t}
						i18nKey="access.keys.savedHint"
						values={{ hint }}
						components={{ muted: <span className="text-muted-foreground" /> }}
					/>
				) : (
					t('access.keys.saved')
				)}
			</span>
			<ViewerTooltip>
				<Button
					ref={replaceRef}
					type="button"
					variant="outline"
					size="sm"
					className="rounded-full font-semibold"
					onClick={onReplace}
					disabled={disabled || !canWrite}
				>
					{t('access.keys.replace')}
				</Button>
			</ViewerTooltip>
			<ViewerTooltip>
				<Button
					type="button"
					variant="outline"
					size="sm"
					className="rounded-full font-semibold"
					onClick={onClear}
					disabled={disabled || !canWrite}
				>
					{t('access.keys.clear')}
				</Button>
			</ViewerTooltip>
		</div>
	)
}

function LLMKeysEditor({
	workspace,
	workspaceId,
}: {
	workspace: import('@/lib/api').WorkspaceWithRole
	workspaceId: string
}) {
	const canWrite = useCanWrite()
	const { t } = useTranslation('area')
	const updateWorkspace = useUpdateWorkspace(workspaceId)

	// Saved keys are write-only: the API says whether one is stored and its last
	// four characters, never the key. Saving sends only the provider that
	// changed, so nothing else in the stored keys is touched.
	const [keys, setKeys] = useState<Record<string, string>>({ anthropic: '', openai: '' })
	const [replacing, setReplacing] = useState<Record<string, boolean>>({})
	const [visible, setVisible] = useState<Record<string, boolean>>({})
	// Esc leaves replace mode and hands focus back to that provider's Replace button,
	// which only exists once the saved-key row has rendered again.
	const focusReplaceFor = useRef<string | null>(null)

	const finish = (provider: string) => {
		setKeys((prev) => ({ ...prev, [provider]: '' }))
		setReplacing((prev) => ({ ...prev, [provider]: false }))
		setVisible((prev) => ({ ...prev, [provider]: false }))
	}

	const handleSave = (provider: string) => {
		const value = keys[provider]?.trim()
		if (!value || !canWrite) return
		updateWorkspace.mutate(
			{ settings: { llm_keys: { [provider]: value } } },
			{ onSuccess: () => finish(provider) },
		)
	}

	const handleClear = (provider: string) => {
		if (!canWrite) return
		updateWorkspace.mutate(
			{ settings: { llm_keys: { [provider]: null } } },
			{ onSuccess: () => finish(provider) },
		)
	}

	return (
		<div>
			<Label className="mb-1 text-[15px] font-semibold text-foreground">
				{t('access.keys.llm.title')}
			</Label>
			<p className="text-[13px] text-muted-foreground mb-3">{t('access.keys.llm.description')}</p>
			<div className="space-y-3">
				{llmProviders.map((provider) => {
					const saved = Boolean(workspace.llm_configured?.[provider.key])
					const showInput = !saved || replacing[provider.key]
					return (
						<div key={provider.key}>
							<Label className="mb-1 text-xs text-muted-foreground">{provider.label}</Label>
							{showInput ? (
								<form
									className="flex gap-2"
									onSubmit={(e) => {
										e.preventDefault()
										if (updateWorkspace.isPending) return
										handleSave(provider.key)
									}}
									onKeyDown={(e) => {
										if (e.key !== 'Escape' || !saved) return
										e.preventDefault()
										focusReplaceFor.current = provider.key
										finish(provider.key)
									}}
								>
									<div className="relative flex-1">
										<Input
											type={visible[provider.key] ? 'text' : 'password'}
											value={keys[provider.key]}
											onChange={(e) =>
												setKeys((prev) => ({ ...prev, [provider.key]: e.target.value }))
											}
											placeholder={canWrite ? provider.placeholder : VIEWER_READ_ONLY_MESSAGE}
											disabled={!canWrite}
											aria-label={t('access.keys.llm.keyAria', { provider: provider.label })}
											autoComplete="off"
											className="pr-9"
										/>
										<button
											type="button"
											aria-label={
												visible[provider.key]
													? t('access.keys.hideTyped')
													: t('access.keys.showTyped')
											}
											className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
											onClick={() =>
												setVisible((prev) => ({
													...prev,
													[provider.key]: !prev[provider.key],
												}))
											}
										>
											{visible[provider.key] ? <EyeOff size={14} /> : <Eye size={14} />}
										</button>
									</div>
									<ViewerTooltip>
										<Button
											type="submit"
											disabled={
												!keys[provider.key]?.trim() || updateWorkspace.isPending || !canWrite
											}
										>
											{t('shared:action.save')}
										</Button>
									</ViewerTooltip>
									{saved && (
										<Button type="button" variant="ghost" onClick={() => finish(provider.key)}>
											{t('shared:action.cancel')}
										</Button>
									)}
								</form>
							) : (
								<SavedKey
									replaceRef={(el) => {
										if (el && focusReplaceFor.current === provider.key) {
											focusReplaceFor.current = null
											el.focus()
										}
									}}
									testId={`llm-key-saved-${provider.key}`}
									hint={workspace.llm_key_hints?.[provider.key]}
									disabled={updateWorkspace.isPending}
									onReplace={() => setReplacing((prev) => ({ ...prev, [provider.key]: true }))}
									onClear={() => handleClear(provider.key)}
								/>
							)}
						</div>
					)
				})}
			</div>
		</div>
	)
}

interface CustomLlmConfig {
	enabled?: boolean
	base_url?: string | null
	api_key?: string | null
	model?: string | null
	small_fast_model?: string | null
	eu_only?: boolean
	aws_region?: string | null
}

const EU_ONLY_DEFAULT_REGION = 'eu-central-1'
const EU_PROFILE_PREFIX = 'eu.'

function CustomLlmEditor({
	workspace,
	workspaceId,
}: {
	workspace: import('@/lib/api').WorkspaceWithRole
	workspaceId: string
}) {
	const canWrite = useCanWrite()
	const { t } = useTranslation('area')
	const updateWorkspace = useUpdateWorkspace(workspaceId)
	const settings = workspace.settings as Record<string, unknown>
	const saved = (settings?.custom_llm as CustomLlmConfig | undefined) ?? {}
	const keySaved = Boolean(workspace.llm_configured?.custom_llm)
	// A workspace that already has EU-only saved always sees the toggle, flag or not.
	const euOnlyFlag = useFeatureFlag('eu-only-model-route')
	const showEuOnly = euOnlyFlag || Boolean(saved.eu_only)

	const [enabled, setEnabled] = useState(Boolean(saved.enabled))
	const [euOnly, setEuOnly] = useState(Boolean(saved.eu_only))
	const [region, setRegion] = useState(saved.aws_region ?? '')
	const [baseUrl, setBaseUrl] = useState(saved.base_url ?? '')
	const [model, setModel] = useState(saved.model ?? '')
	const [smallModel, setSmallModel] = useState(saved.small_fast_model ?? '')
	// The saved key is write-only. It is kept unless the user replaces or clears
	// it, and a save only carries api_key in those two cases.
	const [keyMode, setKeyMode] = useState<'keep' | 'replace' | 'clear'>('keep')
	const [apiKey, setApiKey] = useState('')
	const [keyVisible, setKeyVisible] = useState(false)
	// Esc leaves replace mode and hands focus back to Replace, which only exists
	// once the saved-key row has rendered again.
	const focusReplace = useRef(false)

	const showKeyInput = !keySaved || keyMode === 'replace'
	const typedKey = apiKey.trim()

	const cancelReplace = () => {
		setKeyMode('keep')
		setApiKey('')
		setKeyVisible(false)
	}

	const handleSave = () => {
		if (!canWrite) return
		const next: CustomLlmConfig = {
			enabled,
			base_url: baseUrl.trim() || null,
			model: model.trim() || null,
			small_fast_model: smallModel.trim() || null,
		}
		if (showEuOnly) {
			next.eu_only = euOnly
			next.aws_region = region.trim() || null
		}
		if (keyMode === 'clear') next.api_key = null
		else if (typedKey) next.api_key = typedKey
		updateWorkspace.mutate(
			{ settings: { custom_llm: next } },
			{
				onSuccess: () => {
					setKeyMode('keep')
					setApiKey('')
					setKeyVisible(false)
				},
			},
		)
	}

	const isDirty =
		enabled !== Boolean(saved.enabled) ||
		baseUrl !== (saved.base_url ?? '') ||
		keyMode === 'clear' ||
		typedKey !== '' ||
		model !== (saved.model ?? '') ||
		smallModel !== (saved.small_fast_model ?? '') ||
		euOnly !== Boolean(saved.eu_only) ||
		region !== (saved.aws_region ?? '')

	const hasKey = keyMode === 'clear' ? false : keySaved || typedKey !== ''
	const euOnlyReady =
		hasKey &&
		model.trim().startsWith(EU_PROFILE_PREFIX) &&
		(!smallModel.trim() || smallModel.trim().startsWith(EU_PROFILE_PREFIX))
	const canEnable = euOnly ? euOnlyReady : baseUrl.trim() && hasKey && model.trim()
	const euOnlyOn = Boolean(saved.enabled && saved.eu_only)

	return (
		<div>
			<Label className="mb-1 text-[15px] font-semibold text-foreground">
				{t('access.keys.custom.title')}
			</Label>
			<p className="text-[13px] text-muted-foreground mb-3">
				<Trans
					t={t}
					i18nKey="access.keys.custom.description"
					components={{ url: <code className="font-mono text-xs" />, path: <code /> }}
				/>
			</p>

			{euOnlyOn && (
				<p
					className="mb-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-[13px] text-foreground"
					data-testid="eu-only-status"
				>
					{t('access.keys.custom.euStatus', {
						region: saved.aws_region?.trim() || EU_ONLY_DEFAULT_REGION,
					})}
				</p>
			)}

			<form
				className="space-y-3"
				onSubmit={(e) => {
					e.preventDefault()
					if (!isDirty || updateWorkspace.isPending) return
					handleSave()
				}}
				onKeyDown={(e) => {
					if (e.key !== 'Escape' || !keySaved || keyMode !== 'replace') return
					e.preventDefault()
					focusReplace.current = true
					cancelReplace()
				}}
			>
				<div className="flex items-center gap-2">
					<ViewerTooltip>
						<Switch
							checked={enabled}
							onCheckedChange={setEnabled}
							disabled={(!canEnable && !enabled) || !canWrite}
						/>
					</ViewerTooltip>
					<span className="text-sm text-foreground">
						{enabled ? t('access.keys.custom.enabled') : t('access.keys.custom.disabled')}
					</span>
				</div>

				{showEuOnly && (
					<div className="flex items-start gap-2">
						<ViewerTooltip>
							<Switch
								checked={euOnly}
								onCheckedChange={(next) => {
									setEuOnly(next)
									if (!next) return
									// A key and model for another endpoint do not carry over to Bedrock.
									if (!model.trim().startsWith(EU_PROFILE_PREFIX)) setModel('')
									if (!smallModel.trim().startsWith(EU_PROFILE_PREFIX)) setSmallModel('')
								}}
								disabled={!canWrite}
								aria-label={t('access.keys.custom.euToggleAria')}
							/>
						</ViewerTooltip>
						<div>
							<span className="text-sm text-foreground">{t('access.keys.custom.euToggle')}</span>
							<p className="text-[13px] text-muted-foreground">
								{t('access.keys.custom.euToggleDescription')}
							</p>
						</div>
					</div>
				)}

				{euOnly ? (
					<div>
						<Label className="mb-1 text-xs text-muted-foreground">
							{t('access.keys.custom.region')}
						</Label>
						<Input
							value={region}
							onChange={(e) => setRegion(e.target.value)}
							placeholder={canWrite ? EU_ONLY_DEFAULT_REGION : VIEWER_READ_ONLY_MESSAGE}
							disabled={!canWrite}
							aria-label={t('access.keys.custom.region')}
						/>
					</div>
				) : (
					<div>
						<Label className="mb-1 text-xs text-muted-foreground">
							{t('access.keys.custom.baseUrl')}
						</Label>
						<Input
							value={baseUrl}
							onChange={(e) => setBaseUrl(e.target.value)}
							placeholder={canWrite ? 'https://openrouter.ai/api' : VIEWER_READ_ONLY_MESSAGE}
							disabled={!canWrite}
						/>
					</div>
				)}

				<div>
					<Label className="mb-1 text-xs text-muted-foreground">
						{euOnly ? t('access.keys.custom.bedrockToken') : t('access.keys.custom.apiKey')}
					</Label>
					{showKeyInput ? (
						<div className="flex gap-2">
							<div className="relative flex-1">
								<Input
									type={keyVisible ? 'text' : 'password'}
									value={apiKey}
									onChange={(e) => setApiKey(e.target.value)}
									placeholder={
										canWrite
											? euOnly
												? t('access.keys.custom.bedrockPlaceholder')
												: 'sk-or-...'
											: VIEWER_READ_ONLY_MESSAGE
									}
									disabled={!canWrite}
									aria-label={
										euOnly ? t('access.keys.custom.bedrockToken') : t('access.keys.custom.keyAria')
									}
									autoComplete="off"
									className="pr-9"
								/>
								<button
									type="button"
									aria-label={keyVisible ? t('access.keys.hideTyped') : t('access.keys.showTyped')}
									className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
									onClick={() => setKeyVisible((v) => !v)}
								>
									{keyVisible ? <EyeOff size={14} /> : <Eye size={14} />}
								</button>
							</div>
							{keySaved && (
								<Button type="button" variant="ghost" onClick={cancelReplace}>
									{t('shared:action.cancel')}
								</Button>
							)}
						</div>
					) : keyMode === 'clear' ? (
						<div className="flex items-center gap-2" data-testid="custom-llm-key-clearing">
							<span className="flex-1 text-sm text-muted-foreground">
								{t('access.keys.custom.keyRemoved')}
							</span>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="rounded-full font-semibold"
								onClick={() => setKeyMode('keep')}
							>
								{t('access.keys.custom.undo')}
							</Button>
						</div>
					) : (
						<SavedKey
							replaceRef={(el) => {
								if (el && focusReplace.current) {
									focusReplace.current = false
									el.focus()
								}
							}}
							testId="custom-llm-key-saved"
							hint={workspace.llm_key_hints?.custom_llm}
							onReplace={() => setKeyMode('replace')}
							onClear={() => {
								setKeyMode('clear')
								setEnabled(false)
							}}
						/>
					)}
				</div>

				<div>
					<Label className="mb-1 text-xs text-muted-foreground">
						{euOnly ? t('access.keys.custom.modelEu') : t('access.keys.custom.model')}
					</Label>
					<Input
						value={model}
						onChange={(e) => setModel(e.target.value)}
						placeholder={
							canWrite
								? euOnly
									? 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0'
									: 'deepseek/deepseek-v4-flash'
								: VIEWER_READ_ONLY_MESSAGE
						}
						disabled={!canWrite}
					/>
				</div>

				<div>
					<Label className="mb-1 text-xs text-muted-foreground">
						{t('access.keys.custom.smallModel')}
					</Label>
					<Input
						value={smallModel}
						onChange={(e) => setSmallModel(e.target.value)}
						placeholder={
							canWrite ? t('access.keys.custom.smallModelPlaceholder') : VIEWER_READ_ONLY_MESSAGE
						}
						disabled={!canWrite}
					/>
				</div>

				<ViewerTooltip>
					<Button type="submit" disabled={!isDirty || updateWorkspace.isPending || !canWrite}>
						{t('shared:action.save')}
					</Button>
				</ViewerTooltip>
			</form>
		</div>
	)
}
