import { Steps } from '@/components/settings/mcp-steps'
import { CodeBlock } from '@/components/shared/code-block'
import { RelativeTime } from '@/components/shared/relative-time'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { useDisconnectGrant, useOauthGrants } from '@/hooks/use-oauth'
import { trackEvent } from '@/lib/analytics'
import { uiLocale } from '@/lib/ui-language'
import { MCP_OAUTH_CLAUDE_CLIENT_ID, type OauthGrantRow } from '@maskin/shared'
import { ChevronDown, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

// The Claude tab of Settings > MCP: the real "Add to Claude" link and the list of Claude connections with
// Disconnect (docs/reference/mcp-oauth.md).

/** Claude's own prefilled "add custom connector" form: name and server URL filled in, no key or secret in it. */
export function buildAddToClaudeUrl(mcpUrl: string): string {
	const url = new URL('https://claude.ai/customize/connectors')
	url.searchParams.set('modal', 'add-custom-connector')
	url.searchParams.set('connectorName', 'Maskin')
	url.searchParams.set('connectorUrl', mcpUrl)
	return url.toString()
}

/**
 * The person's connections for one app. Without a client id every connection counts. With one, only that app's connections.
 */
export function filterGrants(
	grants: OauthGrantRow[] | undefined,
	clientId?: string,
): OauthGrantRow[] {
	if (!grants) return []
	return clientId ? grants.filter((grant) => grant.client_id === clientId) : grants
}

/** What the tab strip needs: whether the Claude tab reads Connected. */
export function useClaudeConnected() {
	const grants = useOauthGrants()
	return filterGrants(grants.data, MCP_OAUTH_CLAUDE_CLIENT_ID).length > 0
}

function formatConnectedDate(iso: string): string {
	return new Date(iso).toLocaleDateString(uiLocale(), {
		day: 'numeric',
		month: 'short',
		year: 'numeric',
	})
}

function ClaudeNotice({ onRetry }: { onRetry: () => void }) {
	const { t } = useTranslation('area')
	return (
		<div
			role="alert"
			className="flex items-start gap-2.5 rounded-lg border border-ask-border bg-ask-surface px-3.5 py-3 text-[12.5px] leading-[1.55] text-foreground"
		>
			<TriangleAlert size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
			<span className="min-w-0 flex-1">{t('tools.mcp.check_failed', { app: 'Claude' })}</span>
			<Button type="button" variant="outline" size="xs" onClick={onRetry}>
				{t('shared:action.retry')}
			</Button>
		</div>
	)
}

function AddToClaude({ mcpUrl }: { mcpUrl: string }) {
	const { t } = useTranslation('area')
	return (
		<>
			<Button asChild className="w-fit">
				<a
					href={buildAddToClaudeUrl(mcpUrl)}
					target="_blank"
					rel="noopener noreferrer"
					onClick={() => trackEvent('mcp_add_click', { tab: 'claude' })}
				>
					{t('tools.mcp.add_to_claude')}
				</a>
			</Button>
			<Steps steps={[t('tools.mcp.claude_step1'), t('tools.mcp.claude_step2')]} />
			<p className="text-xs text-muted-foreground">{t('tools.mcp.claude_team')}</p>
			<p className="text-xs text-muted-foreground">{t('tools.mcp.claude_no_key')}</p>
			{/* Closed until asked for. Runs edge to edge under the panel's padding, like a footer row. */}
			<Collapsible className="-mx-4 -mb-4 border-t border-border-subtle">
				<CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-[13px] font-semibold text-foreground transition-colors hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
					{t('tools.mcp.add_manually')}
					<ChevronDown
						size={12}
						aria-hidden="true"
						className="text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
					/>
				</CollapsibleTrigger>
				<CollapsibleContent className="space-y-3 px-4 pt-0.5 pb-4">
					<Steps steps={[t('tools.mcp.claude_manual_step1'), t('tools.mcp.claude_manual_step2')]} />
					<CodeBlock
						label={t('tools.mcp.server_url')}
						text={mcpUrl}
						toastMessage={t('tools.mcp.server_url_copied')}
						onCopy={() => trackEvent('mcp_copy', { tab: 'claude' })}
					/>
				</CollapsibleContent>
			</Collapsible>
		</>
	)
}

export function ConnectionRow({
	grant,
	onDisconnect,
}: { grant: OauthGrantRow; onDisconnect: (grant: OauthGrantRow) => void }) {
	const { t } = useTranslation('area')
	return (
		<li className="flex flex-col gap-3 rounded-lg border border-border bg-surface-sunken p-3.5 lg:flex-row lg:items-center lg:justify-between">
			<div className="flex min-w-0 items-center gap-3">
				<div
					aria-hidden="true"
					className="grid size-9 shrink-0 place-items-center rounded-lg bg-brand-subtle text-sm font-semibold text-brand-subtle-foreground"
				>
					{grant.client_name.charAt(0).toUpperCase()}
				</div>
				<div className="min-w-0">
					<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
						<span className="text-sm font-semibold text-foreground">{grant.client_name}</span>
						<span className="rounded-md bg-status-live-bg px-1.5 py-0.5 text-[10.5px] font-semibold text-status-live-text">
							{t('tools.mcp.connected')}
						</span>
					</div>
					<p className="truncate text-xs text-muted-foreground">
						{t('tools.mcp.workspace', { name: grant.workspace_name })}
					</p>
					<p className="text-xs text-muted-foreground">
						{t('tools.mcp.connected_on', { date: formatConnectedDate(grant.created_at) })}
						{grant.last_used_at && (
							<span className="whitespace-nowrap">
								{' · '}
								<Trans
									t={t}
									i18nKey="tools.mcp.last_used"
									components={{ reltime: <RelativeTime date={grant.last_used_at} /> }}
								/>
							</span>
						)}
					</p>
				</div>
			</div>
			<Button
				type="button"
				variant="outline"
				className="w-full lg:w-auto"
				onClick={() => onDisconnect(grant)}
			>
				{t('tools.mcp.disconnect')}
			</Button>
		</li>
	)
}

export function DisconnectDialog({
	grant,
	appName,
	onClose,
}: { grant: OauthGrantRow | null; appName: string; onClose: () => void }) {
	const { t } = useTranslation('area')
	const name = grant?.client_name ?? appName
	const disconnect = useDisconnectGrant(name)
	const close = () => {
		disconnect.reset()
		onClose()
	}
	return (
		<ResponsiveDialog
			open={grant !== null}
			onOpenChange={(open) => {
				if (!open && !disconnect.isPending) close()
			}}
		>
			<ResponsiveDialogContent>
				<ResponsiveDialogHeader>
					<ResponsiveDialogTitle>{t('tools.mcp.disconnect_title', { name })}</ResponsiveDialogTitle>
					<ResponsiveDialogDescription>
						{t('tools.mcp.disconnect_description', { name })}
					</ResponsiveDialogDescription>
				</ResponsiveDialogHeader>
				{disconnect.isError && (
					<p role="alert" className="text-xs text-error">
						{t('tools.mcp.disconnect_failed', { name })}
					</p>
				)}
				<ResponsiveDialogFooter>
					<Button type="button" variant="outline" disabled={disconnect.isPending} onClick={close}>
						{t('shared:action.cancel')}
					</Button>
					<Button
						type="button"
						variant="destructive"
						disabled={disconnect.isPending}
						onClick={() => grant && disconnect.mutate(grant.id, { onSuccess: close })}
					>
						{disconnect.isPending ? t('tools.mcp.disconnecting') : t('tools.mcp.disconnect')}
					</Button>
				</ResponsiveDialogFooter>
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}

/** The connected state of an app tab: one row per workspace, the notes and the Disconnect dialog. */
export function ConnectionList({ rows, appName }: { rows: OauthGrantRow[]; appName: string }) {
	const { t } = useTranslation('area')
	const [target, setTarget] = useState<OauthGrantRow | null>(null)
	return (
		<div className="space-y-3">
			<ul className="space-y-2">
				{rows.map((grant) => (
					<ConnectionRow key={grant.id} grant={grant} onDisconnect={setTarget} />
				))}
			</ul>
			{rows.length > 1 && (
				<p className="text-xs text-muted-foreground">{t('tools.mcp.one_row_per_workspace')}</p>
			)}
			<p className="text-xs text-muted-foreground">{t('tools.mcp.acts_as_you')}</p>
			<DisconnectDialog grant={target} appName={appName} onClose={() => setTarget(null)} />
		</div>
	)
}

/** Newest connection first. */
export function sortNewestFirst(rows: OauthGrantRow[]): OauthGrantRow[] {
	return [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at))
}

export function ClaudeTabPanel({ mcpUrl }: { mcpUrl: string }) {
	const { t } = useTranslation('area')
	const grants = useOauthGrants()

	if (grants.isPending) {
		return (
			<div className="space-y-3">
				<output className="sr-only">{t('tools.mcp.checking')}</output>
				<Skeleton className="h-16 w-full" />
			</div>
		)
	}

	const rows = sortNewestFirst(filterGrants(grants.data, MCP_OAUTH_CLAUDE_CLIENT_ID))

	if (rows.length > 0) {
		return <ConnectionList rows={rows} appName="Claude" />
	}

	return (
		// Takes back the panel's padding and puts it on itself, so the manual-add row below can run edge to
		// edge inside this box instead of sticking out of it (the mobile QA gate flags that as overflow).
		<div className="-m-4 space-y-4 p-4">
			{grants.isError && <ClaudeNotice onRetry={() => grants.refetch()} />}
			<AddToClaude mcpUrl={mcpUrl} />
		</div>
	)
}
