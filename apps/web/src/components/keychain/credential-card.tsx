import { AgentAccess } from '@/components/integrations/agent-access'
import { ProviderCard } from '@/components/integrations/provider-card'
import { CredentialEditDialog } from '@/components/keychain/credential-edit-dialog'
import { credentialName, credentialTypeLabel } from '@/components/keychain/keychain-parts'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { useCanWrite } from '@/hooks/use-can-write'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useRemoveCredential } from '@/hooks/use-integrations'
import type { IntegrationResponse } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { useWorkspace } from '@/lib/workspace-context'
import { type KeySitesConfig, resolveKeySites } from '@maskin/shared'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * One saved credential, drawn like a connected integration: dot, name, what it is, Remove,
 * and the same collapsible Agent access underneath. Overview-only; there is no detail page.
 */
export function CredentialCard({
	credential,
	onRemoved,
}: {
	credential: IntegrationResponse
	/** Runs once the secret is gone, so the list can put keyboard focus somewhere sensible. */
	onRemoved?: (id: string) => void
}) {
	const { t } = useTranslation('area')
	const { workspace, workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const remove = useRemoveCredential(workspaceId)
	const [confirming, setConfirming] = useState(false)
	const [editing, setEditing] = useState(false)
	// Read once, here: the sites line, the "Needs sites" mark and the field in the edit dialog.
	const hiddenKeys = useFeatureFlag('hidden-saved-keys')

	const name = credentialName(credential, t)
	const isSavedSecret =
		credential.providerMode === 'byo_apikey' || credential.providerMode === 'byo_login'
	const me = getStoredActor()
	const isOwnerOrAdmin = workspace.role === 'owner' || workspace.role === 'admin'
	// A saved key or login can be removed by whoever saved it or a workspace admin or owner: the
	// secret is destroyed, not hidden. OAuth connections are disconnected on the Integrations page.
	const canRemove =
		isSavedSecret &&
		(credential.status === 'active' || credential.status === 'pending_undo') &&
		me?.type === 'human' &&
		(credential.createdBy === me.id || isOwnerOrAdmin)
	// Only an active key or login can be edited: one in its undo window is not saved yet.
	const canEdit = canRemove && credential.status === 'active'
	// A key still in its undo window is scoped by the chat card, and an OAuth connection keeps
	// its workspace grant, so only an active key or login has agents to assign here.
	const assignable = isSavedSecret && credential.status === 'active'
	const assigned = (credential.agentGrants ?? []).length > 0
	const sitesConfig = credential.config as KeySitesConfig | null
	const sites =
		hiddenKeys && credential.providerMode === 'byo_apikey'
			? resolveKeySites(credential.provider, sitesConfig)
			: null
	const subtitle = [
		credentialTypeLabel(credential.providerMode, t),
		credential.source === 'chat_capture' ? t('access.keychain.capturedViaChat') : null,
		sites?.status === 'sites'
			? t('access.keychain.sites', { hosts: sites.hosts.join(', ') })
			: null,
		sites?.status === 'plain_http'
			? t('access.keychain.plainHttp', { sites: sites.sites.join(', ') })
			: null,
	]
		.filter(Boolean)
		.join(' · ')

	return (
		<>
			<ProviderCard
				name={name}
				subtitle={subtitle}
				badge={
					sites?.status === 'needs_sites' ? (
						<Badge variant="outline" title={t('access.keychain.needsSitesTitle')}>
							{t('access.keychain.needsSites')}
						</Badge>
					) : undefined
				}
				tone={assigned ? 'connected' : 'available'}
				actions={
					canRemove ? (
						<div className="flex shrink-0 items-center gap-1">
							{canEdit && (
								<ViewerTooltip>
									<Button
										variant="ghost"
										size="sm"
										className="text-muted-foreground"
										aria-label={t('access.keychain.editName', { name })}
										disabled={!canWrite}
										onClick={() => setEditing(true)}
									>
										{t('shared:action.edit')}
									</Button>
								</ViewerTooltip>
							)}
							<ViewerTooltip>
								<Button
									variant="ghost"
									size="sm"
									className="shrink-0 text-muted-foreground hover:text-error"
									aria-label={t('access.keychain.removeName', { name })}
									disabled={!canWrite}
									onClick={() => {
										remove.reset()
										setConfirming(true)
									}}
								>
									{t('access.members.remove')}
								</Button>
							</ViewerTooltip>
						</div>
					) : null
				}
				footer={
					assignable ? (
						<AgentAccess integration={credential} workspaceId={workspaceId} kind="key" />
					) : undefined
				}
			/>

			{canEdit && (
				<CredentialEditDialog
					open={editing}
					onOpenChange={setEditing}
					workspaceId={workspaceId}
					integrationId={credential.id}
					name={name}
					kind={credential.providerMode === 'byo_login' ? 'login' : 'api_key'}
					{...(hiddenKeys ? { sitesConfig } : {})}
				/>
			)}

			{canRemove && (
				<ResponsiveDialog open={confirming} onOpenChange={setConfirming}>
					<ResponsiveDialogContent>
						<ResponsiveDialogHeader>
							<ResponsiveDialogTitle>
								{t('access.keychain.removeTitle', { name })}
							</ResponsiveDialogTitle>
							<ResponsiveDialogDescription>
								{t('access.keychain.removeDescription')}
							</ResponsiveDialogDescription>
						</ResponsiveDialogHeader>
						{remove.isError && (
							<p className="text-sm text-error" role="alert">
								{t('access.keychain.removeFailed')}
							</p>
						)}
						<ResponsiveDialogFooter>
							<Button variant="ghost" onClick={() => setConfirming(false)}>
								{t('shared:action.cancel')}
							</Button>
							<Button
								variant="destructive"
								disabled={remove.isPending}
								onClick={() =>
									remove.mutate(credential.id, {
										onSuccess: () => {
											setConfirming(false)
											onRemoved?.(credential.id)
										},
									})
								}
							>
								{remove.isPending ? t('access.keychain.removing') : t('access.members.remove')}
							</Button>
						</ResponsiveDialogFooter>
					</ResponsiveDialogContent>
				</ResponsiveDialog>
			)}
		</>
	)
}
