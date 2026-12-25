import { IntegrationConnectCard } from '@/components/chat/integration-connect-card'
import { Button } from '@/components/ui/button'
import { useActor } from '@/hooks/use-actors'
import { useIntegrations, useProviders } from '@/hooks/use-integrations'
import { integrationToolState } from '@/lib/integration-tool-state'
import { WorkspaceContext } from '@/lib/workspace-context'
import type { NeededTool } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import { Check } from 'lucide-react'
import { useContext } from 'react'
import { useTranslation } from 'react-i18next'

const MAX_ROWS = 3
const MAIL_PROVIDERS = ['gmail', 'microsoft']

interface NeededToolsProps {
	workspaceId: string
	conversationId: string
	agentId: string
	agentName: string
	/** The providers the intro says the job needs, in the writer's order. */
	tools: NeededTool[]
}

/**
 * The tools an agent's intro says the job needs. Tools that are ready fold into one line that
 * says which agent can use them; the ones that are not get a row each, three at most and in
 * the writer's order, then "N more tools need setup". Status is read live, never stored on the
 * message, so a scrolled-back intro never shows a stale button. A missing tool is the existing
 * Connect card; a blocked tool says who can fix it.
 */
export function NeededTools({
	workspaceId,
	conversationId,
	agentId,
	agentName,
	tools,
}: NeededToolsProps) {
	const { t } = useTranslation('chats')
	const providersQuery = useProviders()
	const integrationsQuery = useIntegrations(workspaceId)
	const { data: providers } = providersQuery
	const { data: integrations } = integrationsQuery
	const { data: agent } = useActor(agentId)
	const role = useContext(WorkspaceContext)?.workspace.role
	const isAdmin = role === 'owner' || role === 'admin'

	// A failed load is said out loud: silence would read as "no tools needed".
	if (providersQuery.isError || integrationsQuery.isError) {
		return (
			<div role="alert" className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
				<span>{t('neededTools.couldntCheckTools')}</span>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					onClick={() => {
						if (providersQuery.isError) providersQuery.refetch()
						if (integrationsQuery.isError) integrationsQuery.refetch()
					}}
				>
					{t('neededTools.tryAgain')}
				</Button>
			</div>
		)
	}

	// Until both lists have loaded there is nothing honest to draw. The card itself also
	// draws nothing for an unknown provider.
	if (!providers || !integrations) return null

	const agentMcpServers = (agent?.tools as { mcpServers?: Record<string, unknown> } | undefined)
		?.mcpServers

	// The model names one mail provider, and it guesses Gmail. A person on Outlook must be able to
	// connect their own, so Gmail always comes with Microsoft beside it (Outlook mail and drafts).
	const wanted = tools.flatMap((tool) =>
		tool.provider === 'gmail' && !tools.some((t) => t.provider === 'microsoft')
			? [tool, { provider: 'microsoft' }]
			: [tool],
	)
	const allRows = wanted.flatMap(({ provider }) => {
		const info = providers.find((p) => p.name === provider)
		if (!info) return []
		return [
			{
				info,
				state: integrationToolState({ provider: info, integrations, agentMcpServers }),
			},
		]
	})
	// Either mailbox does the job: once one is ready, the other is not asked for.
	const mailReady = allRows.filter(
		(row) => MAIL_PROVIDERS.includes(row.info.name) && row.state === 'ready',
	).length
	const rows = allRows.filter(
		(row) => !(mailReady === 1 && MAIL_PROVIDERS.includes(row.info.name) && row.state !== 'ready'),
	)
	if (rows.length === 0) return null

	const ready = rows.filter((row) => row.state === 'ready')
	const blocked = rows.filter((row) => row.state !== 'ready')
	const readyLine =
		ready.length > 0 ? (
			<p className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
				<Check size={13} aria-hidden className="shrink-0 text-success" />
				<span>
					{t('neededTools.readyForNameTools', {
						name: agentName,
						tools: ready.map((row) => row.info.displayName).join(', '),
					})}
				</span>
			</p>
		) : null
	if (blocked.length === 0) return readyLine

	const shown = blocked.slice(0, MAX_ROWS)
	const hidden = blocked.length - shown.length
	const needsSetup = blocked.some((row) => row.state === 'connected_not_on_agent')
	const sharingOff = blocked.some((row) => row.state === 'sharing_off')

	return (
		<section className="flex flex-col gap-1" data-testid="needed-tools">
			<h3 className="eyebrow">{t('neededTools.toolsForThisJob')}</h3>
			{readyLine}
			{shown.map(({ info, state }) => (
				<IntegrationConnectCard
					key={info.name}
					introState={state}
					workspaceId={workspaceId}
					conversationId={conversationId}
					provider={info.name}
				/>
			))}
			{hidden > 0 ? (
				<p className="text-[12.5px] text-muted-foreground">
					{t('neededTools.moreToolsNeedSetup', { count: hidden })}
				</p>
			) : null}
			{needsSetup ? (
				<Button asChild variant="outline" size="lg" className="mt-1 self-start md:h-9">
					<Link to="/$workspaceId/agents/$agentId" params={{ workspaceId, agentId }}>
						{t('neededTools.setUpNamesTools', { name: agentName })}
					</Link>
				</Button>
			) : null}
			{sharingOff ? (
				<p className="mt-1 text-[12.5px] text-muted-foreground">
					{t('neededTools.connectedButAgentsAreNotAllowed')}{' '}
					{isAdmin ? (
						<Link
							to="/$workspaceId/settings/integrations"
							params={{ workspaceId }}
							search={{
								select_github: undefined,
								error: undefined,
								return_to: undefined,
								provider: undefined,
							}}
							className="font-semibold text-foreground hover:underline"
						>
							{t('neededTools.changeThisInIntegrationsSettings')}
						</Link>
					) : (
						t('neededTools.askAnAdminToAllowIt')
					)}
				</p>
			) : null}
		</section>
	)
}
