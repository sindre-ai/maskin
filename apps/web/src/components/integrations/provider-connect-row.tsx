import { AgentAccess, accessChipLabel } from '@/components/integrations/agent-access'
import { DisconnectControl } from '@/components/integrations/disconnect-control'
import { StatusPill } from '@/components/integrations/drive/status-pill'
import { IntegrationOwner } from '@/components/integrations/integration-owner'
import { IntegrationReadme } from '@/components/integrations/integration-readme'
import { ProviderCard } from '@/components/integrations/provider-card'
import {
	ApiKeyDialog,
	DeepdotsConnectDialog,
	InstallGithubOrgButton,
	LinkGithubDialog,
	OwnAppDialog,
	SkjaldConnectDialog,
	WordPressConnectDialog,
} from '@/components/integrations/provider-dialogs'
import { ProviderLogo } from '@/components/integrations/provider-logo'
import { ResendConnectDialog } from '@/components/integrations/resend/resend-connect-dialog'
import {
	ToolServerFailedBadge,
	ToolServerFailedNote,
} from '@/components/integrations/tool-server-failed'
import { DineroIntegrationPanel } from '@/components/settings/dinero-integration-panel'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useActors } from '@/hooks/use-actors'
import { useAuth } from '@/hooks/use-auth'
import { useCanWrite } from '@/hooks/use-can-write'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useIdentityAddonPricing } from '@/hooks/use-identity-addon-pricing'
import {
	useConnectIntegration,
	useDisconnectIntegration,
	useLinkableGithubInstallations,
	useOAuthApp,
} from '@/hooks/use-integrations'
import type { IntegrationResponse, ProviderInfo, ToolServerHealth } from '@/lib/api'
import { cn } from '@/lib/cn'
import { DRIVE_COPY } from '@/lib/drive-copy'
import { DRIVE_PROVIDER } from '@/lib/drive-humans'
import { formatMoney } from '@/lib/format-number'
import { categoryFor, descriptionFor, logoDomainFor } from '@/lib/integration-catalog'
import type { IntegrationToolState } from '@/lib/integration-tool-state'
import { PILL_BUTTON } from '@/lib/pill-button'
import { MULTI_INSTALL_PROVIDERS } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import { Check, ChevronDown, Link2, Plus } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

export const SLACK_HISTORY_SCOPES: readonly string[] = [
	'channels:history',
	'groups:history',
	'mpim:history',
]

// Wording keys, not text: the row translates them when it draws.
const INTRO_SUBTITLE_KEYS: Record<IntegrationToolState, string> = {
	ready: 'connect.row.introReady',
	connected_not_on_agent: 'connect.row.introWorkspace',
	sharing_off: 'connect.row.introWorkspace',
	needs_reconnect: 'connect.row.introNeedsReconnect',
	missing: 'connect.row.introMissing',
}

// The per-identity add-on price, written in the reader's own number format ($49 in English).
const IDENTITY_ADDON_PRICE_USD = 49
function identityAddonPrice(): string {
	return formatMoney(IDENTITY_ADDON_PRICE_USD, 'USD', {
		minimumFractionDigits: 0,
		maximumFractionDigits: 0,
	})
}

export function ProviderRow({
	provider,
	integration,
	workspaceId,
	onRequestApiKey,
	onRequestSkjaldConnect,
	onRequestResendConnect,
	onRequestDeepdotsConnect,
	onRequestWordPressConnect,
	onRequestOwnApp,
	ownAppSaved = false,
	linkableCount,
	onRequestLink,
	returnTo,
	variant = 'settings',
	reconnect = false,
	introState,
	layout = 'card',
	showCategory = false,
	focused = false,
}: {
	provider: ProviderInfo
	integration?: IntegrationResponse
	workspaceId: string
	onRequestApiKey: () => void
	/** Skjald connects from the Skjald app, so Connect opens a dialog that says where to
	 *  tap rather than calling /connect. Undefined for every other provider. */
	onRequestSkjaldConnect?: () => void
	/** Resend needs its own multi-step dialog — bypass the manual-branch /connect
	 *  round-trip and hand off to the caller's ResendConnectDialog state.
	 *  Undefined for every other provider. */
	onRequestResendConnect?: () => void
	/** Deepdots signs in with an email and password, so Connect opens a two-field form. */
	onRequestDeepdotsConnect?: () => void
	/** A self-hosted WordPress site signs in with its address and an application password. */
	onRequestWordPressConnect?: () => void
	/** The tool signs in with the workspace's own app (customerApp). Opens the paste form. */
	onRequestOwnApp?: () => void
	/** The workspace already saved that app, so Connect goes straight to the sign-in. */
	ownAppSaved?: boolean
	/** Installations bindable to this workspace; 0 for every non-GitHub provider. */
	linkableCount: number
	onRequestLink: () => void
	/** Where the connect flow should land afterwards; absent means Settings → Integrations. */
	returnTo?: string
	/** `chat` swaps Disconnect for a read-only "Connected" state — disconnecting stays in Settings. */
	variant?: 'settings' | 'chat'
	/** The workspace has a row for this provider that is no longer active, so the sign-in button reads Reconnect. */
	reconnect?: boolean
	/** Draws the quiet row of an agent intro: tighter, an outline Connect and plain state subtitles. */
	introState?: IntegrationToolState
	/** `row` draws a tool that is not connected as the compact shelf row of Settings → Integrations. */
	layout?: 'card' | 'row'
	/** In the shelf row, a tool with no written description shows its category on the second line. */
	showCategory?: boolean
	/** A link named this provider: open the card and its agent access so the person lands on it. */
	focused?: boolean
}) {
	const { t } = useTranslation('area')
	const showReadme = useFeatureFlag('integration-readme')
	const connect = useConnectIntegration(workspaceId)
	const disconnect = useDisconnectIntegration(workspaceId)
	const canWrite = useCanWrite()
	const ownerEnabled = useFeatureFlag('integration-owner-card')
	const isConnected = !!integration
	const { data: ownerActors } = useActors(workspaceId, {
		enabled: ownerEnabled && !!integration?.ownerActorId,
	})
	const ownerName = ownerEnabled
		? (ownerActors ?? []).find((a) => a.id === integration?.ownerActorId)?.name
		: undefined
	// The Drive card carries a pill, a one-line pitch and a link to its detail page
	// in Settings; the chat card stays the plain row every provider gets.
	const isDrive = provider.name === DRIVE_PROVIDER && variant === 'settings'
	const driveDetailsLink = isDrive ? (
		<Button asChild variant="outline" size="sm" className={PILL_BUTTON}>
			<Link to="/$workspaceId/settings/integrations/google-drive" params={{ workspaceId }}>
				{t('connect.row.details')}
			</Link>
		</Button>
	) : null
	const handleConnect = () => {
		if (provider.authType === 'api_key') {
			onRequestApiKey()
			return
		}
		if (provider.name === 'resend' && onRequestResendConnect) {
			onRequestResendConnect()
			return
		}
		if (provider.name === 'skjald' && onRequestSkjaldConnect) {
			onRequestSkjaldConnect()
			return
		}
		if (provider.name === 'deepdots' && onRequestDeepdotsConnect) {
			onRequestDeepdotsConnect()
			return
		}
		if (provider.name === 'wordpress-self-hosted' && onRequestWordPressConnect) {
			onRequestWordPressConnect()
			return
		}
		if (onRequestOwnApp && !ownAppSaved) {
			onRequestOwnApp()
			return
		}
		connect.mutate({ provider: provider.name, returnTo })
	}
	// Changing the saved app is a Settings job; the chat card only connects. It sits under the name,
	// not beside Connect, so a narrow screen keeps the whole tool name.
	const changeAppLink =
		onRequestOwnApp && ownAppSaved && variant === 'settings' ? (
			<ViewerTooltip>
				<button
					type="button"
					className="w-fit text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
					onClick={onRequestOwnApp}
					disabled={!canWrite}
				>
					{t('connect.row.changeApp')}
				</button>
			</ViewerTooltip>
		) : null

	// An install whose token predates a scope the provider now requires still
	// works for everything it was granted, so it stays "connected" — but say
	// plainly that some features are dark and that reconnecting is the fix.
	// Reconnecting runs the normal OAuth flow, which updates this row in place.
	const missingCount = integration?.missingScopes?.length ?? 0
	const needsReconnect = Boolean(integration?.needsReconnect) && missingCount > 0

	// Slack agents need channel history to dedupe threads and load context. When
	// that specific slice of scopes is missing the generic "grant N permissions"
	// copy is too abstract to prompt action — name what the reconnect unlocks.
	const missingSlackHistoryScopes =
		provider.name === 'slack' &&
		integration?.missingScopes?.some((scope) => SLACK_HISTORY_SCOPES.includes(scope))

	// The $49/identity price has to be stated before the click that incurs it, on
	// the card in both states — see useIdentityAddonPricing for the rules.
	const { isFree: isFreeIdentityAddon, isPaid: isPaidIdentityAddon } = useIdentityAddonPricing(
		workspaceId,
		provider.name,
	)

	// A line a provider keeps on its own row (Microsoft: what it covers, or that the company's
	// IT admin has not switched transcripts on). Written by the server, shown as is.
	const statusNote =
		isConnected && typeof integration.config?.status_note === 'string'
			? integration.config.status_note
			: null

	const tagline = variant === 'settings' ? descriptionFor(provider.name) : undefined

	// What the last session that tried to start this tool server found. Shown on a connected
	// card only: a row that is not connected has nothing a session could have started.
	const toolServerHealth = isConnected ? (integration?.toolServerHealth ?? null) : null

	const connectedLabel = isConnected
		? needsReconnect
			? missingSlackHistoryScopes
				? t('connect.row.reconnectSlack')
				: t('connect.row.updateNeeded', { count: missingCount })
			: provider.externalIdDisplay === 'email' && integration.externalId
				? t('connect.row.connectedAs', { account: integration.externalId })
				: integration.externalId
					? t('connect.row.connectedInstallation', { id: integration.externalId })
					: tagline || t('connect.common.connected')
		: layout === 'row'
			? (tagline ?? (showCategory ? categoryFor(provider.name) : undefined))
			: tagline
				? tagline
				: provider.events.length > 0
					? t('connect.row.eventTypes', { total: provider.events.length })
					: t('connect.row.available')

	// The intro's quiet row says plainly where the tool stands for this agent, in
	// place of the event count and the install id.
	const introSubtitle =
		introState !== undefined
			? connect.isPending
				? t('connect.common.connecting')
				: t(INTRO_SUBTITLE_KEYS[introState])
			: undefined
	const introNeedsReconnect = introState === 'needs_reconnect' || reconnect
	const connectLabel = reconnect ? t('connect.common.reconnect') : t('connect.common.connect')
	const disconnectAccount = integration?.externalId
		? provider.externalIdDisplay === 'email'
			? integration.externalId
			: t('connect.common.installation', { id: integration.externalId })
		: undefined
	const connectAriaLabel = reconnect
		? t('connect.common.reconnectNamed', { name: provider.displayName })
		: t('connect.common.connectTitle', { name: provider.displayName })

	return (
		<ProviderCard
			logo={
				variant === 'settings' && introState === undefined ? (
					<ProviderLogo name={provider.displayName} domain={logoDomainFor(provider.name)} />
				) : undefined
			}
			chip={
				integration
					? [
							accessChipLabel(
								integration.defaultAgentAccess ?? 'read',
								integration.agentGrants ?? [],
							),
							ownerName ? t('connect.row.ownerChip', { name: ownerName }) : null,
						]
							.filter(Boolean)
							.join(' · ')
					: undefined
			}
			name={provider.displayName}
			badge={
				isDrive || toolServerHealth ? (
					<>
						{isDrive && <StatusPill tone="new">{DRIVE_COPY.providerCard.pill}</StatusPill>}
						{toolServerHealth && <ToolServerFailedBadge health={toolServerHealth} />}
					</>
				) : undefined
			}
			layout={layout}
			compact={introState !== undefined}
			chat={variant === 'chat'}
			defaultOpen={focused}
			subtitle={introSubtitle ?? connectedLabel}
			tone={
				needsReconnect || (introState && introNeedsReconnect)
					? 'warning'
					: isConnected
						? 'connected'
						: 'available'
			}
			subtitleTitle={needsReconnect ? integration?.missingScopes?.join(', ') : undefined}
			status={
				isConnected
					? needsReconnect
						? { tone: 'warn', label: t('connect.common.reconnectNeeded') }
						: { tone: 'ok', label: t('connect.common.connected') }
					: undefined
			}
			notes={
				<>
					{statusNote && <p className="text-xs text-muted-foreground">{statusNote}</p>}
					{toolServerHealth && <ToolServerFailedNote health={toolServerHealth} />}
					{changeAppLink}
					{isDrive && (
						<>
							<p className="text-xs text-muted-foreground">{DRIVE_COPY.providerCard.description}</p>
							<p className="text-xs text-muted-foreground">{DRIVE_COPY.providerCard.meta}</p>
						</>
					)}
					{isFreeIdentityAddon && (
						<p className="text-xs text-muted-foreground">{t('connect.row.enterpriseFree')}</p>
					)}
					{isPaidIdentityAddon && (
						<p className="text-xs text-muted-foreground">
							{isConnected
								? t('connect.row.identityPriceBilledStop', { price: identityAddonPrice() })
								: t('connect.row.identityPriceAdded', { price: identityAddonPrice() })}
						</p>
					)}
				</>
			}
			actions={
				isConnected ? (
					<div className="flex shrink-0 items-center gap-2">
						{driveDetailsLink}
						{needsReconnect && (
							<ViewerTooltip>
								<Button
									variant="outline"
									size="sm"
									className={PILL_BUTTON}
									onClick={handleConnect}
									disabled={connect.isPending || !canWrite}
								>
									{t('connect.common.reconnect')}
								</Button>
							</ViewerTooltip>
						)}
						{variant === 'chat' ? (
							// The intro's row already warns and offers Reconnect; a disabled
							// "Connected" beside it would say the opposite.
							introState && needsReconnect ? null : (
								<ConnectedButton />
							)
						) : (
							<>
								<DisconnectControl
									name={provider.displayName}
									billingNote={isPaidIdentityAddon}
									pending={disconnect.isPending}
									onDisconnect={(onSettled) => disconnect.mutate(integration.id, { onSettled })}
								/>
							</>
						)}
					</div>
				) : (
					<div className="flex shrink-0 items-center gap-2">
						{driveDetailsLink}
						{linkableCount > 0 && (
							<ViewerTooltip>
								<Button
									variant="outline"
									size="sm"
									className={PILL_BUTTON}
									onClick={onRequestLink}
									disabled={!canWrite}
								>
									<Link2 className="mr-1 h-3.5 w-3.5" />
									{t('connect.row.addExisting')}
								</Button>
							</ViewerTooltip>
						)}
						<ViewerTooltip>
							<Button
								size="sm"
								className={cn(
									PILL_BUTTON,
									!introState && variant === 'settings' && 'text-brand hover:text-brand-hover',
								)}
								variant={introState ? 'outline' : variant === 'settings' ? 'ghost' : undefined}
								onClick={handleConnect}
								disabled={connect.isPending || !canWrite}
								aria-label={introState ? connectAriaLabel : undefined}
							>
								{introState && connect.isPending ? (
									<>
										<Spinner className="mr-1" />
										{t('connect.common.connecting')}
									</>
								) : (
									connectLabel
								)}
							</Button>
						</ViewerTooltip>
					</div>
				)
			}
			footer={
				// Who can use it is managed in Settings, not from the chat card.
				isConnected && variant === 'settings' ? (
					<>
						{ownerEnabled && (
							<IntegrationOwner integration={integration} workspaceId={workspaceId} />
						)}
						<AgentAccess
							integration={integration}
							workspaceId={workspaceId}
							defaultOpen={focused}
						/>
						{showReadme && integration && (
							<IntegrationReadme workspaceId={workspaceId} integrationId={integration.id} />
						)}
						{provider.name === 'dinero' && <DineroIntegrationPanel workspaceId={workspaceId} />}
					</>
				) : undefined
			}
		/>
	)
}

export function GroupedProviderRow({
	provider,
	installations,
	workspaceId,
	linkableCount,
	onRequestLink,
	onRequestSkjaldConnect,
	returnTo,
	variant = 'settings',
	focused = false,
}: {
	provider: ProviderInfo
	installations: IntegrationResponse[]
	workspaceId: string
	linkableCount: number
	onRequestLink: () => void
	/** Skjald connects from its own app, so "Add another" opens the how-to dialog instead of /connect. */
	onRequestSkjaldConnect?: () => void
	/** Where the connect flow should land afterwards; absent means Settings → Integrations. */
	returnTo?: string
	variant?: 'settings' | 'chat'
	/** A link named this provider: start expanded, with each install's agent access open. */
	focused?: boolean
}) {
	const { t } = useTranslation('area')
	const connect = useConnectIntegration(workspaceId)
	const disconnect = useDisconnectIntegration(workspaceId)
	const canWrite = useCanWrite()
	const [expanded, setExpanded] = useState(focused)
	const count = installations.length

	// LinkedIn installs are per-member: the row carries `actorId`, and the only
	// human-readable identity we hold for a connected LinkedIn account is who
	// connected it — the callback stores the opaque LinkedIn account_id and
	// writes nothing to `config` (routes/integrations-linkedin-unipile.ts), so
	// there is no `owner_login` equivalent to label rows with.
	const isActorScoped = provider.name === 'linkedin-unipile'
	const { actor } = useAuth()
	const currentActorId = actor?.id
	const { data: actors } = useActors(workspaceId, { enabled: isActorScoped })
	const actorNames = new Map((actors ?? []).map((a) => [a.id, a.name]))

	// One LinkedIn account per member, so the add affordance is offered only to
	// someone who has not connected yet. For a member who already has a row it
	// would reuse and overwrite that row rather than add a sibling.
	const hasOwnInstall =
		isActorScoped && installations.some((i) => i.actorId && i.actorId === currentActorId)
	const canAdd = isActorScoped ? Boolean(currentActorId) && !hasOwnInstall : true
	const addLabel = isActorScoped ? t('connect.row.connectAccount') : t('connect.row.addAnother')
	// Settings spells out what is being added; the chat card keeps the short "+ Add another".
	// A mailbox is an account, not an installation: the Gmail row is labelled by its address.
	const isEmailAccount = provider.externalIdDisplay === 'email'
	const settingsAddLabel = isActorScoped
		? addLabel
		: isEmailAccount
			? t('connect.row.connectAnotherAccount')
			: t('connect.row.connectAnotherInstallation')

	const countLabel =
		isActorScoped || isEmailAccount
			? t('connect.group.accounts', { count })
			: t('connect.group.installations', { count })

	// The install lists are collapsed by default, so a failure on any one of them shows on the
	// header too (the most recent report, since the reader can open the list for each install).
	const toolServerHealth = installations.reduce<ToolServerHealth | null>((latest, installation) => {
		const health = installation.toolServerHealth
		if (!health) return latest
		return !latest || health.at > latest.at ? health : latest
	}, null)

	// Same $49/identity disclosure ProviderRow makes, which a workspace on its
	// second LinkedIn account would otherwise never see again.
	const { isFree: isFreeIdentityAddon, isPaid: isPaidIdentityAddon } = useIdentityAddonPricing(
		workspaceId,
		provider.name,
	)

	const addInstall = () =>
		onRequestSkjaldConnect
			? onRequestSkjaldConnect()
			: connect.mutate({ provider: provider.name, returnTo })

	// In a chat there is no expandable list to manage installs from: show that the
	// provider is connected, and offer the "+ Add another" that a single-row card
	// would otherwise have no place for. Managing or removing installs stays in
	// Settings → Integrations.
	if (variant === 'chat') {
		return (
			<ProviderCard
				name={`${provider.displayName} · ${count}`}
				subtitle={countLabel}
				tone="connected"
				chat
				notes={
					<>
						{isFreeIdentityAddon && (
							<p className="text-xs text-muted-foreground">{t('connect.row.enterpriseFree')}</p>
						)}
						{isPaidIdentityAddon && (
							<p className="text-xs text-muted-foreground">
								{t('connect.row.identityPriceBilled', { price: identityAddonPrice() })}
							</p>
						)}
					</>
				}
				actions={
					<div className="flex shrink-0 flex-wrap items-center gap-2">
						<ConnectedButton />
						{canAdd && (
							<ViewerTooltip>
								<Button
									variant="outline"
									size="sm"
									onClick={addInstall}
									disabled={connect.isPending || !canWrite}
								>
									<Plus className="mr-1 h-3.5 w-3.5" />
									{addLabel}
								</Button>
							</ViewerTooltip>
						)}
						{linkableCount > 0 && (
							<ViewerTooltip>
								<Button
									variant="outline"
									size="sm"
									className={PILL_BUTTON}
									onClick={onRequestLink}
									disabled={!canWrite}
								>
									<Link2 className="mr-1 h-3.5 w-3.5" />
									{t('connect.row.addExisting')}
								</Button>
							</ViewerTooltip>
						)}
					</div>
				}
			/>
		)
	}

	return (
		<div className="overflow-hidden rounded-2xl border border-border bg-card">
			<button
				type="button"
				onClick={() => setExpanded((v) => !v)}
				aria-expanded={expanded}
				className="flex w-full items-center gap-3 p-[18px] text-left transition-colors hover:bg-bg-hover max-md:min-h-11"
			>
				<ProviderLogo name={provider.displayName} domain={logoDomainFor(provider.name)} />
				<span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success" />
				<div className="flex-1 min-w-0">
					<p className="text-base font-semibold text-foreground truncate">
						{provider.displayName} · {count}
					</p>
					<p className="text-[13px] text-muted-foreground truncate">{countLabel}</p>
					{isFreeIdentityAddon && (
						<p className="text-xs text-muted-foreground">{t('connect.row.enterpriseFree')}</p>
					)}
					{isPaidIdentityAddon && (
						<p className="text-xs text-muted-foreground">
							{t('connect.row.identityPriceBilledStop', { price: identityAddonPrice() })}
						</p>
					)}
				</div>
				{toolServerHealth && <ToolServerFailedBadge health={toolServerHealth} />}
				<ChevronDown
					className={cn(
						'h-4 w-4 shrink-0 text-muted-foreground transition-transform',
						expanded && 'rotate-180',
					)}
					aria-hidden="true"
				/>
			</button>
			{expanded && (
				<div className="divide-y divide-border-subtle border-t border-border">
					{installations.map((installation) => (
						<NestedInstallationRow
							key={installation.id}
							integration={installation}
							actorScoped={isActorScoped}
							emailAccount={isEmailAccount}
							actorName={installation.actorId ? actorNames.get(installation.actorId) : undefined}
							isOwn={Boolean(installation.actorId && installation.actorId === currentActorId)}
							workspaceId={workspaceId}
							providerName={provider.displayName}
							billingNote={isPaidIdentityAddon}
							onDisconnect={(onSettled) => disconnect.mutate(installation.id, { onSettled })}
							disconnecting={disconnect.isPending}
							onReconnect={() => connect.mutate({ provider: provider.name, returnTo })}
							reconnecting={connect.isPending}
							agentAccessOpen={focused}
						/>
					))}
					<div className="flex flex-col gap-2 px-4 py-3 md:flex-row md:flex-wrap">
						{canAdd && (
							<ViewerTooltip className="flex w-full md:w-auto">
								<Button
									variant="outline"
									size="sm"
									className={cn(PILL_BUTTON, 'w-full md:w-auto')}
									onClick={addInstall}
									disabled={connect.isPending || !canWrite}
								>
									<Plus className="h-3.5 w-3.5 mr-1" />
									{settingsAddLabel}
								</Button>
							</ViewerTooltip>
						)}
						{linkableCount > 0 && (
							<ViewerTooltip className="flex w-full md:w-auto">
								<Button
									variant="outline"
									size="sm"
									className={cn(PILL_BUTTON, 'w-full md:w-auto')}
									onClick={onRequestLink}
									disabled={!canWrite}
								>
									<Link2 className="h-3.5 w-3.5 mr-1" />
									{t('connect.row.addExisting')}
								</Button>
							</ViewerTooltip>
						)}
						{provider.name === 'github' && (
							<InstallGithubOrgButton workspaceId={workspaceId} returnTo={returnTo} />
						)}
					</div>
				</div>
			)}
		</div>
	)
}

function NestedInstallationRow({
	integration,
	actorScoped = false,
	emailAccount = false,
	actorName,
	isOwn = false,
	workspaceId,
	providerName,
	billingNote = false,
	onDisconnect,
	disconnecting,
	onReconnect,
	reconnecting,
	agentAccessOpen = false,
}: {
	integration: IntegrationResponse
	/** True for providers whose installs belong to a member, not the workspace. */
	actorScoped?: boolean
	/** True when the provider's external id is the account's email address (Gmail). */
	emailAccount?: boolean
	/** Display name of the member who connected an actor-scoped install. */
	actorName?: string
	isOwn?: boolean
	workspaceId: string
	/** The tool's display name, for the disconnect question. */
	providerName: string
	/** The card states a per-identity charge, so the disconnect question repeats how Disconnect stops it. */
	billingNote?: boolean
	/** Runs the disconnect; `onSettled` fires once it has finished, either way. */
	onDisconnect: (onSettled: () => void) => void
	disconnecting: boolean
	/** Runs the provider's normal sign-in, which updates this row in place. */
	onReconnect: () => void
	reconnecting: boolean
	/** Start with the agent access panel open. */
	agentAccessOpen?: boolean
}) {
	const { t } = useTranslation('area')
	const showReadme = useFeatureFlag('integration-readme')
	const canWrite = useCanWrite()
	// Same rule as the single row: a token that predates a scope the provider now asks for
	// keeps working for what it was granted, so the install stays listed but says so.
	const needsReconnect =
		Boolean(integration.needsReconnect) && (integration.missingScopes?.length ?? 0) > 0
	const ownerLogin =
		typeof integration.config.owner_login === 'string' ? integration.config.owner_login : undefined
	// An actor-scoped install is identified by the member who connected it —
	// the provider gives us only an opaque account id, which is meaningless to
	// read but is still the stable id worth showing underneath.
	const label = actorScoped
		? (actorName ?? (isOwn ? t('connect.nested.you') : t('connect.nested.workspaceMember')))
		: emailAccount && integration.externalId
			? integration.externalId
			: (ownerLogin ??
				(integration.externalId
					? t('connect.common.installation', { id: integration.externalId })
					: t('connect.common.installationBare')))
	const idLine = integration.externalId
		? actorScoped || emailAccount
			? t('connect.nested.account', { id: integration.externalId })
			: t('connect.common.installation', { id: integration.externalId })
		: undefined
	const disconnectName = actorScoped
		? isOwn
			? t('connect.nested.disconnectOwn', { provider: providerName })
			: t('connect.nested.disconnectOther', { provider: providerName, label })
		: t('connect.nested.disconnectInstall', { provider: providerName, label })

	return (
		<div className="flex flex-wrap items-center gap-3 px-4 py-3.5">
			<div className="flex-1 min-w-0 basis-40">
				<p className="text-[15px] font-semibold text-foreground truncate">
					{label}
					{actorScoped && isOwn && (
						<span className="ml-1 font-normal text-muted-foreground">
							{t('connect.nested.youTag')}
						</span>
					)}
				</p>
				{integration.externalId && integration.externalId !== label && (
					<p className="text-[13px] text-muted-foreground truncate">{idLine}</p>
				)}
			</div>
			<StatusPill soft tone={needsReconnect ? 'warn' : 'ok'}>
				{needsReconnect ? t('connect.common.reconnectNeeded') : t('connect.nested.active')}
			</StatusPill>
			{integration.toolServerHealth && (
				<ToolServerFailedBadge health={integration.toolServerHealth} />
			)}
			{needsReconnect && (
				<ViewerTooltip>
					<Button
						variant="outline"
						size="sm"
						className={cn(PILL_BUTTON, 'shrink-0')}
						onClick={onReconnect}
						disabled={reconnecting || !canWrite}
						title={integration.missingScopes?.join(', ')}
					>
						{t('connect.common.reconnect')}
					</Button>
				</ViewerTooltip>
			)}
			<DisconnectControl
				name={disconnectName}
				billingNote={billingNote}
				pending={disconnecting}
				className="shrink-0 text-muted-foreground hover:text-error"
				onDisconnect={onDisconnect}
			/>
			<div className="basis-full space-y-3">
				<AgentAccess
					integration={integration}
					workspaceId={workspaceId}
					defaultOpen={agentAccessOpen}
				/>
				{showReadme && (
					<IntegrationReadme workspaceId={workspaceId} integrationId={integration.id} />
				)}
			</div>
		</div>
	)
}

/** The read-only state a chat card shows once a provider is connected. */
function ConnectedButton() {
	const { t } = useTranslation('area')
	return (
		<Button variant="outline" size="sm" disabled>
			<Check className="mr-1 h-3.5 w-3.5" />
			{t('connect.common.connected')}
		</Button>
	)
}

/**
 * Draws a provider's row, and for a tool that wants the workspace's own sign-in app, the paste form
 * and what the row needs to open it. Any other tool is drawn untouched and never asks the server.
 */
function RowWithOwnApp({
	enabled,
	provider,
	workspaceId,
	returnTo,
	connected,
	renderRow,
}: {
	enabled: boolean
	provider: ProviderInfo
	workspaceId: string
	returnTo?: string
	connected: boolean
	renderRow: (ownApp: { onRequestOwnApp?: () => void; ownAppSaved?: boolean }) => ReactNode
}) {
	if (!enabled) return <>{renderRow({})}</>
	return (
		<OwnAppRow
			provider={provider}
			workspaceId={workspaceId}
			returnTo={returnTo}
			connected={connected}
			renderRow={renderRow}
		/>
	)
}

function OwnAppRow({
	provider,
	workspaceId,
	returnTo,
	connected,
	renderRow,
}: Omit<Parameters<typeof RowWithOwnApp>[0], 'enabled'>) {
	const [open, setOpen] = useState(false)
	const { data: app } = useOAuthApp(workspaceId, provider.name)
	return (
		<>
			{renderRow({ onRequestOwnApp: () => setOpen(true), ownAppSaved: app?.configured === true })}
			<OwnAppDialog
				workspaceId={workspaceId}
				provider={provider}
				open={open}
				onClose={() => setOpen(false)}
				returnTo={returnTo}
				connected={connected}
			/>
		</>
	)
}

/**
 * One provider's whole connect experience — the row plus every dialog its flow
 * can open (API key, Skjald how-to, GitHub "add existing", Resend wizard).
 *
 * Settings → Integrations and the Connect card an agent puts in chat both render
 * this, so every provider connects the same way in both places. `returnTo` is
 * what makes the chat case land back in the chat after an OAuth round-trip.
 */
export function ProviderConnectRow({
	provider,
	installations,
	workspaceId,
	returnTo,
	variant = 'settings',
	reconnect,
	introState,
	layout,
	showCategory,
	focused,
}: {
	provider: ProviderInfo
	/** This provider's active integrations in the workspace. */
	installations: IntegrationResponse[]
	workspaceId: string
	returnTo?: string
	variant?: 'settings' | 'chat'
	reconnect?: boolean
	/** The quiet row of an agent intro; see ProviderRow. */
	introState?: IntegrationToolState
	/** `row`: a tool that is not connected is drawn as a compact shelf row; see ProviderRow. */
	layout?: 'card' | 'row'
	/** In the shelf row, show the category when the tool has no description; see ProviderRow. */
	showCategory?: boolean
	/** A link named this provider; see ProviderRow. */
	focused?: boolean
}) {
	const [apiKeyOpen, setApiKeyOpen] = useState(false)
	const [apiKey, setApiKey] = useState('')
	const [skjaldOpen, setSkjaldOpen] = useState(false)
	const [linkGithubOpen, setLinkGithubOpen] = useState(false)
	const [resendOpen, setResendOpen] = useState(false)
	const [deepdotsOpen, setDeepdotsOpen] = useState(false)
	const [wordpressOpen, setWordpressOpen] = useState(false)

	// GitHub only installs its App once per org, so a workspace that wants an org
	// someone already connected elsewhere binds to the existing installation.
	const isGithub = provider.name === 'github'
	const { data: linkable } = useLinkableGithubInstallations(workspaceId, { enabled: isGithub })
	const linkableCount = isGithub ? (linkable ?? []).filter((i) => !i.alreadyLinked).length : 0

	const openSkjald = provider.name === 'skjald' ? () => setSkjaldOpen(true) : undefined

	return (
		<>
			{/* The intro's quiet row stays one row per tool, so it never takes the install list. */}
			{MULTI_INSTALL_PROVIDERS.has(provider.name) &&
			installations.length > 0 &&
			introState === undefined ? (
				<GroupedProviderRow
					provider={provider}
					installations={installations}
					workspaceId={workspaceId}
					linkableCount={linkableCount}
					onRequestLink={() => setLinkGithubOpen(true)}
					onRequestSkjaldConnect={openSkjald}
					returnTo={returnTo}
					variant={variant}
					focused={focused}
				/>
			) : (
				// A tool whose vendor wants the customer's own sign-in app: Connect asks for it first.
				// Its own component, so the saved-app lookup only runs for those tools.
				<RowWithOwnApp
					enabled={provider.customerApp === true}
					provider={provider}
					workspaceId={workspaceId}
					returnTo={returnTo}
					connected={installations.length > 0}
					renderRow={(ownApp) => (
						<ProviderRow
							provider={provider}
							integration={installations[0]}
							workspaceId={workspaceId}
							onRequestApiKey={() => {
								setApiKey('')
								setApiKeyOpen(true)
							}}
							onRequestSkjaldConnect={openSkjald}
							onRequestResendConnect={
								provider.name === 'resend' ? () => setResendOpen(true) : undefined
							}
							onRequestDeepdotsConnect={
								provider.name === 'deepdots' ? () => setDeepdotsOpen(true) : undefined
							}
							onRequestWordPressConnect={
								provider.name === 'wordpress-self-hosted' ? () => setWordpressOpen(true) : undefined
							}
							{...ownApp}
							linkableCount={linkableCount}
							onRequestLink={() => setLinkGithubOpen(true)}
							returnTo={returnTo}
							variant={variant}
							reconnect={reconnect}
							introState={introState}
							layout={layout}
							showCategory={showCategory}
							focused={focused}
						/>
					)}
				/>
			)}
			{provider.authType === 'api_key' && (
				<ApiKeyDialog
					workspaceId={workspaceId}
					provider={apiKeyOpen ? provider : null}
					apiKey={apiKey}
					onApiKeyChange={setApiKey}
					onClose={() => {
						setApiKeyOpen(false)
						setApiKey('')
					}}
					returnTo={returnTo}
				/>
			)}
			{provider.name === 'skjald' && (
				<SkjaldConnectDialog
					workspaceId={workspaceId}
					open={skjaldOpen}
					onClose={() => setSkjaldOpen(false)}
				/>
			)}
			{isGithub && (
				<LinkGithubDialog
					workspaceId={workspaceId}
					open={linkGithubOpen}
					onClose={() => setLinkGithubOpen(false)}
					returnTo={returnTo}
				/>
			)}
			{provider.name === 'deepdots' && (
				<DeepdotsConnectDialog
					workspaceId={workspaceId}
					open={deepdotsOpen}
					onClose={() => setDeepdotsOpen(false)}
				/>
			)}
			{provider.name === 'wordpress-self-hosted' && (
				<WordPressConnectDialog
					workspaceId={workspaceId}
					open={wordpressOpen}
					onClose={() => setWordpressOpen(false)}
				/>
			)}
			{provider.name === 'resend' && (
				<ResendConnectDialog
					workspaceId={workspaceId}
					open={resendOpen}
					prefill={null}
					onClose={() => setResendOpen(false)}
				/>
			)}
		</>
	)
}
