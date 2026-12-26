import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { useActors } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useSetIntegrationOwner } from '@/hooks/use-integrations'
import type { IntegrationResponse } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { sortByName } from '@/lib/sort'
import { useWorkspace } from '@/lib/workspace-context'
import { useTranslation } from 'react-i18next'

const NONE = 'no-owner'

/**
 * The one agent that owns an integration, on its Settings card. Same edit rule as the access
 * editor: whoever connected it, or a workspace admin or owner. Behind integration-owner-card.
 */
export function IntegrationOwner({
	integration,
	workspaceId,
}: {
	integration: IntegrationResponse
	workspaceId: string
}) {
	const { t } = useTranslation('area')
	const { workspace } = useWorkspace()
	const canWrite = useCanWrite()
	const { data: actors } = useActors(workspaceId)
	const setOwner = useSetIntegrationOwner(workspaceId, integration.id)
	const agents = sortByName((actors ?? []).filter((a) => a.type === 'agent'))
	const me = getStoredActor()
	const canEdit =
		canWrite &&
		me?.type === 'human' &&
		(integration.createdBy === me.id || workspace.role === 'owner' || workspace.role === 'admin')

	return (
		<div className="flex flex-wrap items-center gap-2 px-1 py-2 text-[13px]">
			<span className="font-semibold text-muted-foreground">{t('integrations.owner.label')}</span>
			<ViewerTooltip className="flex">
				<Select
					value={integration.ownerActorId ?? NONE}
					onValueChange={(v) => {
						if (!setOwner.isPending) setOwner.mutate(v === NONE ? null : v)
					}}
					disabled={!canEdit}
				>
					<SelectTrigger size="pill" aria-label={t('integrations.owner.agentLabel')}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={NONE}>{t('integrations.owner.none')}</SelectItem>
						{agents.map((a) => (
							<SelectItem key={a.id} value={a.id}>
								{a.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</ViewerTooltip>
		</div>
	)
}
