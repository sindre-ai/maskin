import { ConnectWizard } from '@/components/integrations/drive/connect-wizard'
import {
	DisconnectDriveModal,
	driveDisconnectCallout,
} from '@/components/integrations/drive/disconnect-modal'
import { FirstCallState } from '@/components/integrations/drive/first-call-state'
import { FolderWatches } from '@/components/integrations/drive/folder-watches'
import { McpTag } from '@/components/integrations/drive/mcp-tag'
import { ScopeDriftBanner } from '@/components/integrations/drive/scope-drift-banner'
import { ScopeChip, ScopeRow, driveScopeLabel } from '@/components/integrations/drive/scope-row'
import { StatusPill, type StatusPillTone } from '@/components/integrations/drive/status-pill'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { RouteError } from '@/components/shared/route-error'
import { Button } from '@/components/ui/button'
import { useActors } from '@/hooks/use-actors'
import {
	useConnectIntegration,
	useDisconnectGoogle,
	useIntegrations,
} from '@/hooks/use-integrations'
import {
	type DriveDisconnectScope,
	connectedGoogleProviders,
	remainingProviders,
} from '@/lib/drive-disconnect'
import { hasDriveIngested } from '@/lib/drive-first-call'
import {
	DRIVE_PROVIDER,
	DRIVE_SCOPES,
	type DriveDetailVariant,
	type DriveHuman,
	deriveDriveHumans,
	pickDriveVariant,
} from '@/lib/drive-humans'
import { useWorkspace } from '@/lib/workspace-context'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { ChevronLeft } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/settings/integrations_/google-drive')({
	component: DriveDetail,
	// Google sends a cancelled consent back with oauth=cancelled (see the OAuth
	// callback). Any other value is dropped.
	validateSearch: (search: Record<string, unknown>) => ({
		...(search.oauth === 'cancelled' ? { oauth: 'cancelled' as const } : {}),
	}),
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function BackToIntegrations() {
	const { t } = useTranslation('area')
	const { workspaceId } = useWorkspace()
	return (
		<Button asChild variant="ghost" size="sm">
			<Link
				to="/$workspaceId/settings/integrations"
				params={{ workspaceId }}
				search={{
					select_github: undefined,
					error: undefined,
					return_to: undefined,
					provider: undefined,
				}}
			>
				<ChevronLeft aria-hidden="true" />
				{t('tools.drive.back')}
			</Link>
		</Button>
	)
}

// Symbolic key the OAuth callback maps to this page, so a cancel on Google's
// consent screen lands back here.
const DRIVE_ORIGIN = 'google-drive'

const PILL_BY_VARIANT: Record<DriveDetailVariant, { tone: StatusPillTone; key: string }> = {
	connected: { tone: 'ok', key: 'tools.drive.pill.connected' },
	'scope-add': { tone: 'warn', key: 'tools.drive.pill.partial' },
	'needs-reconnect': { tone: 'warn', key: 'tools.drive.pill.attention' },
	'all-disconnected': { tone: 'err', key: 'tools.drive.pill.attention' },
}

function DriveDetail() {
	const { t } = useTranslation('area')
	const { workspaceId } = useWorkspace()
	const { data: integrations, isLoading } = useIntegrations(workspaceId)
	const { data: actors } = useActors(workspaceId)
	const connect = useConnectIntegration(workspaceId)
	const navigate = useNavigate()
	const { oauth } = Route.useSearch()
	// Held in state and stripped from the URL, so a refresh does not bring the
	// message back.
	const [cancelled, setCancelled] = useState(oauth === 'cancelled')
	useEffect(() => {
		if (oauth) {
			navigate({
				to: '/$workspaceId/settings/integrations/google-drive',
				params: { workspaceId },
				search: {},
				replace: true,
			})
		}
	}, [oauth, navigate, workspaceId])
	const startConnect = () => {
		setCancelled(false)
		connect.mutate({ provider: DRIVE_PROVIDER, origin: DRIVE_ORIGIN })
	}
	const disconnect = useDisconnectGoogle(workspaceId)
	const [target, setTarget] = useState<{ email: string; name: string } | null>(null)
	const [done, setDone] = useState<{
		email: string
		name: string
		scope: DriveDisconnectScope
	} | null>(null)

	if (isLoading || !integrations) {
		return (
			<div data-testid="drive-detail-loading">
				<ListSkeleton />
			</div>
		)
	}

	const actorNames = new Map((actors ?? []).map((a) => [a.id, a.name]))
	const humans = deriveDriveHumans(integrations)
	const variant = pickDriveVariant(humans)
	const pill = PILL_BY_VARIANT[variant]
	const displayName = (h: DriveHuman) =>
		(h.actorId ? actorNames.get(h.actorId) : undefined) ?? h.email.split('@')[0] ?? h.email

	const needAdd = humans.filter((h) => h.state === 'add-drive')
	const needReconnect = humans.filter((h) => h.state === 'needs-reconnect')
	const withDrive = humans.length - needAdd.length
	const names = (list: DriveHuman[]) => list.map(displayName).join(', ')

	return (
		<div className="space-y-4" data-testid="drive-detail" data-variant={variant}>
			<BackToIntegrations />
			{/* The wizard carries its own logo and title; a status pill on a workspace that
			    never connected Drive would read as a fault. */}
			{variant !== 'all-disconnected' && (
				<div className="flex items-start gap-3">
					<img
						src="/integrations/google-drive.svg"
						alt=""
						aria-hidden="true"
						className="h-12 w-12 rounded-md"
					/>
					<div className="min-w-0 flex-1">
						<div className="flex items-center gap-2">
							<h2 className="text-lg font-semibold text-foreground">
								{t('tools.drive.page_title')}
							</h2>
							<StatusPill tone={pill.tone}>{t(pill.key)}</StatusPill>
						</div>
						<p className="text-sm text-muted-foreground" data-testid="drive-mline">
							{variant === 'connected'
								? t('tools.drive.mline_connected', { count: humans.length })
								: variant === 'needs-reconnect'
									? [
											t('tools.drive.mline_connected', { count: humans.length }),
											t('tools.drive.mline_needs_reconnect', { count: needReconnect.length }),
										].join(' · ')
									: [
											t('tools.drive.mline_on_google', { count: humans.length }),
											t('tools.drive.mline_has_drive', { count: withDrive }),
											t('tools.drive.mline_needs_drive', { count: needAdd.length }),
										].join(' · ')}
						</p>
					</div>
				</div>
			)}

			{/* The wizard shows the cancel itself; every other variant would drop it. */}
			{cancelled && variant !== 'all-disconnected' && (
				<p
					role="alert"
					className="rounded-md border border-error/40 bg-error/10 p-3 text-sm text-error"
					data-testid="drive-cancelled-alert"
				>
					{t('tools.drive.wizard.error')}
				</p>
			)}

			{variant === 'scope-add' && (
				<p className="text-sm text-muted-foreground">{t('tools.drive.page_description')}</p>
			)}
			{variant === 'connected' && hasDriveIngested(integrations) && (
				<p className="text-sm text-muted-foreground">{t('tools.drive.connected_description')}</p>
			)}

			{done && (
				<output
					className="block rounded-md border border-success/40 bg-success/10 p-3 text-sm text-foreground"
					aria-live="polite"
					data-testid="post-disconnect-callout"
				>
					{driveDisconnectCallout(
						done.scope,
						done.name,
						remainingProviders(connectedGoogleProviders(integrations, done.email), done.scope),
					)}
				</output>
			)}

			{variant === 'all-disconnected' ? (
				<ConnectWizard
					state={connect.isPending ? 'loading' : connect.isError || cancelled ? 'error' : 'default'}
					onContinue={startConnect}
					onCancel={() =>
						navigate({
							to: '/$workspaceId/settings/integrations',
							params: { workspaceId },
							search: {
								select_github: undefined,
								error: undefined,
								return_to: undefined,
								provider: undefined,
							},
						})
					}
				/>
			) : variant === 'connected' && !hasDriveIngested(integrations) ? (
				<FirstCallState />
			) : (
				<>
					{variant === 'scope-add' && (
						<ScopeDriftBanner
							title={t('tools.drive.scope_add_title', { count: needAdd.length })}
							body={t('tools.drive.scope_add_body', {
								names: names(needAdd),
								count: needAdd.length,
							})}
							ctaLabel={t('tools.drive.connect_cta')}
							onCta={startConnect}
							ctaPending={connect.isPending}
							testId="scope-add-banner"
						/>
					)}
					{variant === 'needs-reconnect' && (
						<ScopeDriftBanner
							title={t('tools.drive.reconnect_title')}
							body={t('tools.drive.reconnect_body', { names: names(needReconnect) })}
							ctaLabel={t('tools.drive.reconnect_cta')}
							onCta={startConnect}
							ctaPending={connect.isPending}
							testId="reconnect-banner"
						/>
					)}
					<ul
						className="space-y-2"
						aria-label={t('tools.drive.status_aria')}
						data-testid="scope-list"
					>
						{humans.map((human) => (
							<ScopeRow
								key={human.email}
								id={human.email}
								name={displayName(human)}
								email={human.email}
								needsAttention={human.state !== 'connected'}
								actionLabel={
									human.state === 'add-drive'
										? t('tools.drive.human_cta')
										: human.state === 'needs-reconnect'
											? t('tools.drive.reconnect_cta')
											: undefined
								}
								onAction={startConnect}
								actionPending={connect.isPending}
								disconnectLabel={
									human.driveIntegrationId ? t('tools.drive.disconnect_cta') : undefined
								}
								onDisconnect={() => {
									disconnect.reset()
									setDone(null)
									setTarget({ email: human.email, name: displayName(human) })
								}}
							>
								{DRIVE_SCOPES.map((s) => (
									<ScopeChip
										key={s.scope}
										label={driveScopeLabel(s.scope, s.label)}
										sublabel={s.sublabel}
										state={human.grantedScopes.includes(s.scope) ? 'granted' : 'missing'}
									/>
								))}
							</ScopeRow>
						))}
					</ul>
					<div
						className="rounded-md border border-border bg-bg-surface p-3 text-xs text-muted-foreground"
						data-testid="callout"
					>
						<Trans
							t={t}
							i18nKey="tools.drive.callout_body"
							components={{ strong: <strong className="font-medium text-foreground" /> }}
						/>
					</div>
					<FolderWatches
						nameForAccount={(account) => {
							const human = humans.find((h) => h.email === account.toLowerCase())
							return human ? displayName(human) : (account.split('@')[0] ?? account)
						}}
					/>
				</>
			)}
			{target && (
				<DisconnectDriveModal
					name={target.name}
					connected={connectedGoogleProviders(integrations, target.email)}
					pending={disconnect.isPending}
					failed={disconnect.isError}
					onCancel={() => setTarget(null)}
					onConfirm={(scope) =>
						disconnect.mutate(
							{ email: target.email, scope },
							{
								onSuccess: () => {
									setDone({ email: target.email, name: target.name, scope })
									setTarget(null)
								},
							},
						)
					}
				/>
			)}
		</div>
	)
}
