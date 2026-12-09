import {
	REQUEST_CARD_LINK,
	RequestCardHeader,
	RequestCardReadOnly,
	RequestCardRow,
	RequestCardSummary,
	capFirst,
	useAskingAgentName,
} from '@/components/chat/request-card-parts'
import {
	REQUEST_CARD,
	REQUEST_CARD_ACTIONS,
	REQUEST_CARD_DECLINE,
	REQUEST_CARD_PRIMARY,
} from '@/components/chat/request-card-styles'
import { SecretInput } from '@/components/keychain/secret-input'
import { FormError } from '@/components/shared/form-error'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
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
import { useContinueSession, useSendSessionInput } from '@/hooks/use-sessions'
import { ApiError, type CustomMcpServerSpec, type MessageMcpServerRequest, api } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { queryKeys } from '@/lib/query-keys'
import { sortByName } from '@/lib/sort'
import { useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Plug } from 'lucide-react'
import { useState } from 'react'

interface McpServerRequestCardProps {
	workspaceId: string
	conversationId: string
	/** The message this card is drawn in. */
	messageId: number
	/** When the message was posted, so a server added since can be matched back to it. */
	messageCreatedAt: string | null
	/** The agent that asked: the one the server is given to, unless the person picks another. */
	askingAgentId: string
	request: MessageMcpServerRequest
}

/** The server to save: what the agent gave, plus the secrets the person typed in. */
export function buildMcpServer(
	request: MessageMcpServerRequest,
	secrets: { env: Record<string, string>; headers: Record<string, string> },
): CustomMcpServerSpec {
	const env = { ...request.env, ...secrets.env }
	const headers = { ...request.headers, ...secrets.headers }
	return {
		...(request.type ? { type: request.type } : {}),
		...(request.command ? { command: request.command } : {}),
		...(request.args ? { args: request.args } : {}),
		...(request.url ? { url: request.url } : {}),
		...(Object.keys(env).length > 0 ? { env } : {}),
		...(Object.keys(headers).length > 0 ? { headers } : {}),
	}
}

/**
 * The card an agent puts in chat via `add_mcp_server` for a tool server it already knows how to
 * run or reach. It shows exactly what would be added (the command or address, and any values the
 * agent gave) and an input for each secret the server needs. Add saves the server like Settings →
 * Integrations does, gives it to the agent the person picked (the one that asked, unless they pick
 * another), stops that agent's idle session and posts a short message to the asker, which starts a
 * fresh session that has the server attached. Secrets are typed here
 * and go straight to the server definition: they never pass through the agent or the message.
 *
 * Whether it was added is read from the chat (the person's answer) and the integration list, so a
 * card scrolled back to says so instead of offering the form again.
 */
export function McpServerRequestCard({
	workspaceId,
	conversationId,
	messageId,
	messageCreatedAt,
	askingAgentId,
	request,
}: McpServerRequestCardProps) {
	const queryClient = useQueryClient()
	const { data: integrations } = useIntegrations(workspaceId)
	const sendMessage = useSendMessage(conversationId, workspaceId)
	// A helper another agent started is not in this chat: it is answered through its own session.
	const helper = request.reply_to_session === true
	const continueSession = useContinueSession(workspaceId, conversationId)
	const sendInput = useSendSessionInput(workspaceId)
	// Saving and declining both write to the workspace, which a viewer cannot do.
	const canWrite = useCanWrite()
	const askingAgentName = useAskingAgentName(conversationId, workspaceId, askingAgentId)
	const { data: actors } = useActors(workspaceId)

	const [name, setName] = useState(request.name)
	const [pickedAgentId, setPickedAgentId] = useState<string | null>(null)
	const [secretEnv, setSecretEnv] = useState<Record<string, string>>({})
	const [secretHeaders, setSecretHeaders] = useState<Record<string, string>>({})
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const [savedId, setSavedId] = useState<string | null>(null)
	const [addedName, setAddedName] = useState<string | null>(null)
	const [declinedNow, setDeclinedNow] = useState(false)
	const [agentStillRunning, setAgentStillRunning] = useState(false)
	const storedAnswer = useCardAnswer(conversationId, workspaceId, messageId)
	const declined = declinedNow || storedAnswer === 'declined'

	const addedEarlier = (integrations ?? []).find(
		(i) =>
			i.provider === 'custom-mcp' &&
			i.status === 'active' &&
			i.displayName === request.name &&
			!!i.createdAt &&
			(!messageCreatedAt || i.createdAt >= messageCreatedAt),
	)
	// Given to whoever the person picked, which a reloaded card reads back from the grants.
	const givenToEarlier = addedEarlier?.agentGrants?.find((g) => g.access !== 'none')?.actorId
	const givenEarlier = givenToEarlier !== undefined
	// Only "given" counts as done: a server saved whose grant failed offers to give it instead.
	const doneName =
		addedName ??
		(storedAnswer === 'done' ? request.name : null) ??
		(givenEarlier ? addedEarlier?.displayName : null)
	// Who gets the server: the pick, else the agent that asked.
	const targetAgentId = pickedAgentId ?? askingAgentId
	const nameOf = (id: string) =>
		id === askingAgentId
			? askingAgentName
			: (actors?.find((a) => a.id === id)?.name ?? 'the chosen agent')
	const agentName = nameOf(givenToEarlier ?? targetAgentId)
	// Saved but not given: only the grant is left, so no secrets are asked for again.
	const savedServerId = savedId ?? (addedEarlier && !givenEarlier ? addedEarlier.id : null)

	const secretEnvNames = request.secret_env ?? []
	const secretHeaderNames = request.secret_headers ?? []
	const filled =
		savedServerId !== null ||
		(secretEnvNames.every((n) => (secretEnv[n] ?? '').length > 0) &&
			secretHeaderNames.every((n) => (secretHeaders[n] ?? '').length > 0))
	const me = getStoredActor()
	const canAdd = me?.type === 'human'
	const canSubmit = !busy && canAdd && canWrite && name.trim().length > 0 && filled

	const add = async () => {
		if (!canSubmit) return
		setBusy(true)
		setError(null)
		const displayName = name.trim()
		try {
			let id = savedServerId
			if (!id) {
				const created = await api.customMcpServers.create(workspaceId, {
					name: displayName,
					server: buildMcpServer(request, { env: secretEnv, headers: secretHeaders }),
				})
				id = created.id
				setSavedId(id)
				// The values are gone from the page the moment they are saved.
				setSecretEnv({})
				setSecretHeaders({})
			}
			// A server that runs inside the agent cannot be limited to reading, so it is always Full access.
			const res = await api.integrations.allowAccess(
				id,
				workspaceId,
				request.session_id,
				'read_write',
				'always',
				// No action groups: the server is one Full grant.
				undefined,
				// Left out for the agent that asked, so the call is the one it always was.
				targetAgentId === askingAgentId ? undefined : targetAgentId,
			)
			setAddedName(displayName)
			queryClient.invalidateQueries({ queryKey: queryKeys.integrations.all(workspaceId) })
			if (res.changed && res.relaunch === 'failed') {
				// The idle session could not be stopped, so it still lacks the server.
				setAgentStillRunning(true)
				return
			}
			const givenElsewhere = targetAgentId !== askingAgentId
			// The asker is not restarted when the server went to someone else: it carries on as it was.
			const content = givenElsewhere
				? `I've added the ${displayName} tool server and given it to ${nameOf(targetAgentId)}. Carry on with the work.`
				: `I've added the ${displayName} tool server for you. Carry on with the work.`
			if (helper) {
				if (res.changed && !givenElsewhere)
					continueSession.mutate({ id: request.session_id, content })
				else sendInput.mutate({ id: request.session_id, content, conversationId })
				return
			}
			sendMessage.mutate({
				// Plain text: a person's own message is not rendered as markdown.
				content: `${content} Reply with one short line to say you have it.`,
				metadata: {
					hidden_from_chat: true,
					card_answer: { message_id: messageId, outcome: 'done' },
				},
			})
		} catch (err) {
			setError(
				err instanceof ApiError ? `Couldn't add: ${err.message}` : "Couldn't add. Try again.",
			)
		} finally {
			setBusy(false)
		}
	}

	const decline = () => {
		setDeclinedNow(true)
		const content = `Not now: please don't add the ${request.name} tool server yet. Carry on without it, or tell me what you need instead.`
		if (helper) {
			sendInput.mutate({
				id: request.session_id,
				content,
				card_answer: { message_id: messageId, outcome: 'declined' },
				conversationId,
			})
			return
		}
		sendMessage.mutate({
			content,
			metadata: {
				hidden_from_chat: true,
				card_answer: { message_id: messageId, outcome: 'declined' },
			},
		})
	}

	// Asking again is a plain message the agent answers with a new card.
	const askAgain = () => {
		setDeclinedNow(false)
		const content = `Please ask me to add the ${request.name} tool server again.`
		if (helper) {
			sendInput.mutate({ id: request.session_id, content, conversationId })
			return
		}
		sendMessage.mutate({ content })
	}

	if (doneName || declined) {
		return (
			<RequestCardSummary
				icon={Plug}
				note={
					agentStillRunning
						? 'The agent is still running without it. Stop it from the chat, then send a message to start it again with the server.'
						: null
				}
				actions={
					doneName ? (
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
					) : canWrite ? (
						<button type="button" className={REQUEST_CARD_LINK} onClick={askAgain}>
							Ask again
						</button>
					) : null
				}
			>
				{doneName ? (
					<>
						Added <strong>{doneName}</strong> and gave it to {agentName}.
					</>
				) : (
					<>
						Declined <strong>{request.name}</strong> for {askingAgentName}.
					</>
				)}
			</RequestCardSummary>
		)
	}

	if (!canWrite) {
		return (
			<RequestCardReadOnly icon={Plug} title="Viewer role">
				Only a person with edit access can add a tool server.
			</RequestCardReadOnly>
		)
	}

	// The agents of this workspace, A→Z; the asker is always there, even before the list has it.
	const agentChoices = sortByName([
		...(actors ?? []).filter((a) => a.type === 'agent'),
		...((actors ?? []).some((a) => a.id === askingAgentId)
			? []
			: [{ id: askingAgentId, name: askingAgentName }]),
	])
	const command = [request.command, ...(request.args ?? [])].filter(Boolean).join(' ')
	const secretFields = [
		...secretEnvNames.map((n) => ({ kind: 'env' as const, name: n })),
		...secretHeaderNames.map((n) => ({ kind: 'header' as const, name: n })),
	]
	const givenValues = [
		...Object.entries(request.env ?? {}).map(([key, value]) => ({ key, value })),
		...Object.entries(request.headers ?? {}).map(([key, value]) => ({ key, value })),
	]

	return (
		<form
			className={REQUEST_CARD}
			aria-label={`Add ${request.name}`}
			onSubmit={(e) => {
				e.preventDefault()
				void add()
			}}
		>
			<RequestCardHeader icon={Plug} title={`Add the ${request.name} tool server?`}>
				{request.hint ? `${request.hint} ` : `${capFirst(askingAgentName)} asked for it. `}It is
				saved for this workspace and given to the agent you pick, and no one else.
			</RequestCardHeader>

			<div className="space-y-1.5">
				{command ? (
					<>
						<p className="text-xs font-semibold">Runs inside the agent</p>
						<code className="block break-all rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs">
							{command}
						</code>
					</>
				) : null}
				{request.url ? (
					<>
						<p className="text-xs font-semibold">Connects to</p>
						<code className="block break-all rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs">
							{request.url}
						</code>
					</>
				) : null}
				{givenValues.length > 0 ? (
					<ul className="font-mono text-xs text-muted-foreground">
						{givenValues.map(({ key, value }) => (
							<li key={key} className="break-all">
								{key}={value}
							</li>
						))}
					</ul>
				) : null}
			</div>

			{/* A server that runs inside the agent cannot be limited to reading. */}
			<RequestCardRow label="Access">Full access</RequestCardRow>
			<RequestCardRow label="Give to">
				<Select value={targetAgentId} onValueChange={setPickedAgentId} disabled={busy}>
					<SelectTrigger aria-label="Give to agent" className="w-full">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{agentChoices.map((agent) => (
							<SelectItem key={agent.id} value={agent.id}>
								{agent.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</RequestCardRow>

			{savedServerId ? (
				<p className="text-xs text-muted-foreground">
					The server is added. Give it to the agent you picked to finish; nothing more to type.
				</p>
			) : (
				<>
					<div className="space-y-1.5">
						<Label htmlFor={`mcp-name-${messageId}`}>Name</Label>
						<Input
							id={`mcp-name-${messageId}`}
							value={name}
							onChange={(e) => setName(e.target.value)}
							maxLength={60}
							autoComplete="off"
							required
						/>
					</div>

					{secretFields.map((field) => {
						const values = field.kind === 'env' ? secretEnv : secretHeaders
						const setValues = field.kind === 'env' ? setSecretEnv : setSecretHeaders
						const id = `mcp-${field.kind}-${messageId}-${field.name}`
						return (
							<div key={id} className="space-y-1.5">
								<Label htmlFor={id}>{field.name}</Label>
								<SecretInput
									id={id}
									value={values[field.name] ?? ''}
									onChange={(v) => setValues((prev) => ({ ...prev, [field.name]: v }))}
									placeholder="Paste the key"
								/>
							</div>
						)
					})}
					{secretFields.length > 0 ? (
						<p className="text-xs text-muted-foreground">
							What you type goes into the server settings. The agent never sees it.
						</p>
					) : null}
				</>
			)}

			{!canAdd ? (
				<p className="text-xs text-muted-foreground">Only a person can add a tool server.</p>
			) : null}
			<FormError error={error ?? undefined} />
			<div className={REQUEST_CARD_ACTIONS}>
				<Button type="submit" className={REQUEST_CARD_PRIMARY} disabled={!canSubmit}>
					{busy ? 'Adding…' : savedServerId ? 'Give access' : 'Add'}
				</Button>
				<Button
					type="button"
					variant="ghost"
					className={REQUEST_CARD_DECLINE}
					disabled={busy}
					onClick={decline}
				>
					Not now
				</Button>
			</div>
		</form>
	)
}
