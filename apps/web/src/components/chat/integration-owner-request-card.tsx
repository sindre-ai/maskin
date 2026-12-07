import {
	REQUEST_CARD_LINK,
	RequestCardHeader,
	RequestCardReadOnly,
	RequestCardSummary,
} from '@/components/chat/request-card-parts'
import {
	REQUEST_CARD,
	REQUEST_CARD_ACTIONS,
	REQUEST_CARD_DECLINE,
	REQUEST_CARD_PRIMARY,
} from '@/components/chat/request-card-styles'
import { FormError } from '@/components/shared/form-error'
import { Button } from '@/components/ui/button'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { useActors } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useCardAnswer, useSendMessage } from '@/hooks/use-conversation'
import { useIntegrations } from '@/hooks/use-integrations'
import {
	type AgentGrantAccess,
	ApiError,
	type MessageIntegrationOwnerRequest,
	api,
} from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import {
	accessChanges,
	accessLabel,
	currentAccess,
	fitsIntegration,
	wideningChanges,
} from '@/lib/integration-owner-access'
import { queryKeys } from '@/lib/query-keys'
import { sortByName } from '@/lib/sort'
import { agentAccessChoices } from '@maskin/shared'
import { useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { UserCheck } from 'lucide-react'
import { useState } from 'react'

interface IntegrationOwnerRequestCardProps {
	workspaceId: string
	conversationId: string
	/** The message this card is drawn in. */
	messageId: number
	request: MessageIntegrationOwnerRequest
}

const NO_OWNER = 'none-picked'

/**
 * The card an agent puts in chat after an integration is connected. The person who connected it
 * picks the one owner agent and sets each agent's access. Nothing is saved until Apply, and any
 * access that goes up is listed on the card before that, not after. Apply writes the same
 * per-agent grants as Settings → Integrations, then the owner. Skip leaves things as they are.
 */
export function IntegrationOwnerRequestCard({
	workspaceId,
	conversationId,
	messageId,
	request,
}: IntegrationOwnerRequestCardProps) {
	const queryClient = useQueryClient()
	const { data: integrations } = useIntegrations(workspaceId)
	const { data: actors } = useActors(workspaceId)
	const sendMessage = useSendMessage(conversationId, workspaceId)
	const canWrite = useCanWrite()
	const storedAnswer = useCardAnswer(conversationId, workspaceId, messageId)

	const [owner, setOwner] = useState<string>(NO_OWNER)
	const [picked, setPicked] = useState<Record<string, AgentGrantAccess>>({})
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const [showAll, setShowAll] = useState(false)
	const [skippedNow, setSkippedNow] = useState(false)
	const [appliedNow, setAppliedNow] = useState(false)

	const integration = (integrations ?? []).find((i) => i.id === request.integration_id)
	const agents = sortByName((actors ?? []).filter((a) => a.type === 'agent'))
	const grants = integration?.agentGrants ?? []
	const defaultAccess = integration?.defaultAgentAccess ?? 'read'
	const current = Object.fromEntries(
		agents.map((a) => [a.id, currentAccess(grants, defaultAccess, a.id)]),
	) as Record<string, AgentGrantAccess>
	const levelOf = (id: string) => picked[id] ?? current[id] ?? 'none'
	// Agents that fit come first; the rest wait behind "Show all agents". An agent the person has
	// already touched stays in view, and with no fit at all the whole list shows.
	const fitNames = [request.provider, request.display_name]
	const fits = agents.filter(
		(a) => fitsIntegration(a, grants, fitNames) || a.id === owner || a.id in picked,
	)
	const listed = showAll || fits.length === 0 ? agents : fits
	const hiddenCount = agents.length - listed.length

	const changes = accessChanges(
		Object.fromEntries(agents.map((a) => [a.id, levelOf(a.id)])),
		current,
	)
	const widening = wideningChanges(changes)
	const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? 'An agent'

	const me = getStoredActor()
	const forMe = me?.type === 'human' && me.id === request.for_actor_id
	const ownerName = integration?.ownerActorId ? nameOf(integration.ownerActorId) : null
	const done = appliedNow || storedAnswer === 'done' || ownerName !== null
	const skipped = skippedNow || storedAnswer === 'declined'
	const gone = integrations !== undefined && (!integration || integration.status !== 'active')

	const answer = (outcome: 'done' | 'declined', content: string, mentions?: string[]) =>
		sendMessage.mutate({
			content,
			metadata: {
				hidden_from_chat: true,
				card_answer: { message_id: messageId, outcome },
				// A mention joins the agent to this chat and wakes it.
				...(mentions ? { mentions } : {}),
			},
		})

	const apply = async () => {
		if (owner === NO_OWNER) return
		setBusy(true)
		setError(null)
		try {
			// Access first, then the owner, so an owner is never named while its level is unsaved.
			for (const c of changes) {
				await api.integrations.setGrant(request.integration_id, workspaceId, c.actorId, c.to)
			}
			await api.integrations.setOwner(request.integration_id, workspaceId, owner)
			setAppliedNow(true)
			queryClient.invalidateQueries({ queryKey: queryKeys.integrations.all(workspaceId) })
			// The owner is woken here to send its first message in this chat: up to three concrete
			// first tasks it found inside the integration, never a bare question. The wording of
			// that message lives in the connect review skill.
			answer(
				'done',
				`${nameOf(owner)} is now the owner of ${request.display_name}. Send your first message in this chat now: up to three concrete first tasks from what you find inside ${request.display_name}, so the person can pick one. Do not ask how you can help. Send it even if nothing needs the person.`,
				[owner],
			)
		} catch (err) {
			queryClient.invalidateQueries({ queryKey: queryKeys.integrations.all(workspaceId) })
			setError(
				err instanceof ApiError ? `Couldn't save: ${err.message}` : "Couldn't save. Try again.",
			)
		} finally {
			setBusy(false)
		}
	}

	const skip = () => {
		setSkippedNow(true)
		answer('declined', `Not now: leave the owner of ${request.display_name} unset.`)
	}

	if (done || skipped || gone) {
		return (
			<RequestCardSummary
				icon={UserCheck}
				actions={
					done ? (
						<Link
							to="/$workspaceId/settings/integrations"
							params={{ workspaceId }}
							search={{
								select_github: undefined,
								error: undefined,
								return_to: undefined,
								provider: undefined,
							}}
							className={REQUEST_CARD_LINK}
						>
							Manage
						</Link>
					) : null
				}
			>
				{done ? (
					<>
						<strong>{ownerName ?? 'An agent'}</strong> owns <strong>{request.display_name}</strong>.
					</>
				) : skipped ? (
					<>
						No owner picked for <strong>{request.display_name}</strong> yet. You can set one in
						Settings.
					</>
				) : (
					<>
						<strong>{request.display_name}</strong> is no longer connected.
					</>
				)}
			</RequestCardSummary>
		)
	}

	if (!canWrite || !forMe) {
		return (
			<RequestCardReadOnly icon={UserCheck} title={`Pick an owner for ${request.display_name}`}>
				Only the person who connected it can pick the owner here. Anyone with edit access can set it
				in Settings.
			</RequestCardReadOnly>
		)
	}

	return (
		<fieldset aria-label={`Owner of ${request.display_name}`} className={REQUEST_CARD}>
			<RequestCardHeader icon={UserCheck} title={`Who owns ${request.display_name}?`}>
				Pick the one agent that owns it, then set what each agent may do with it.
			</RequestCardHeader>
			<div className="flex max-h-[28rem] flex-col gap-1 overflow-y-auto sm:max-h-72">
				{listed.map((agent) => (
					<div
						key={agent.id}
						className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-muted px-2.5 py-[7px] text-[12.5px]"
					>
						<span className="min-w-0 flex-1 basis-28 truncate font-semibold">{agent.name}</span>
						<Select
							value={levelOf(agent.id)}
							onValueChange={(v) => setPicked((p) => ({ ...p, [agent.id]: v as AgentGrantAccess }))}
						>
							<SelectTrigger size="pill" aria-label={`Access for ${agent.name}`}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{agentAccessChoices(request.provider).map((l) => (
									<SelectItem key={l} value={l}>
										{accessLabel(l)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Button
							type="button"
							size="sm"
							variant={owner === agent.id ? 'default' : 'outline'}
							aria-pressed={owner === agent.id}
							onClick={() => setOwner(agent.id)}
						>
							{owner === agent.id ? 'Owner' : 'Make owner'}
						</Button>
					</div>
				))}
			</div>
			{hiddenCount > 0 ? (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="self-start"
					onClick={() => setShowAll(true)}
				>
					Show all agents ({hiddenCount} more)
				</Button>
			) : null}
			{widening.length > 0 ? (
				<output className="block rounded-lg bg-muted px-2.5 py-[7px] text-[12.5px]">
					<p className="font-semibold">Applying gives these agents more access:</p>
					<ul className="mt-1 list-disc pl-4">
						{widening.map((c) => (
							<li key={c.actorId}>
								{nameOf(c.actorId)}: {accessLabel(c.from)} to {accessLabel(c.to)}
							</li>
						))}
					</ul>
				</output>
			) : null}
			<FormError error={error ?? undefined} />
			<div className={REQUEST_CARD_ACTIONS}>
				<Button
					type="button"
					className={REQUEST_CARD_PRIMARY}
					disabled={busy || owner === NO_OWNER}
					onClick={() => void apply()}
				>
					{widening.length > 0 ? 'Apply and widen access' : 'Apply'}
				</Button>
				<Button
					type="button"
					variant="ghost"
					className={REQUEST_CARD_DECLINE}
					disabled={busy}
					onClick={skip}
				>
					Not now
				</Button>
			</div>
		</fieldset>
	)
}
