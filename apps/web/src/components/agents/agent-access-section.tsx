import { AgentSectionHeading } from '@/components/agents/agent-section-heading'
import { ActionGroupRows } from '@/components/integrations/action-group-rows'
import { accessOrderFor } from '@/components/integrations/agent-access'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { useUpdateActor } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useAgentAccess, useRemoveAgentGrant, useSetAgentGrant } from '@/hooks/use-integrations'
import {
	type ActorResponse,
	type AgentAccessView,
	type AgentGrantAccess,
	ApiError,
	type GroupLevels,
} from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { sortByName } from '@/lib/sort'
import { useWorkspace } from '@/lib/workspace-context'
import { AGENT_ACCESS_LABELS, agentAccessEffectLine } from '@maskin/shared'
import { Lock, TriangleAlert } from 'lucide-react'
import { useState } from 'react'

type IntegrationRowData = AgentAccessView['integrations'][number]
type CredentialRowData = AgentAccessView['credentials'][number]

/** Same rule as the Integrations and Keychain pages: whoever connected it, or an admin or owner. */
function useCanChange(createdBy: string): boolean {
	const { workspace } = useWorkspace()
	const canWrite = useCanWrite()
	const me = getStoredActor()
	return (
		canWrite &&
		me?.type === 'human' &&
		(createdBy === me.id || workspace.role === 'owner' || workspace.role === 'admin')
	)
}

/** What the server's refusal means for the person typing the address. */
function mailboxErrorMessage(error: unknown): string {
	if (error instanceof ApiError) {
		if (error.status === 400)
			return 'That is not a valid address. Use one plain address like name@example.com.'
		if (error.status === 409)
			return 'Another agent already uses that address. Pick a different one.'
		if (error.status === 403) return 'Only a workspace admin or owner can set a mailbox.'
	}
	return 'Could not save the mailbox. Try again.'
}

/** Admin-only: link the agent to the address it sends email from. The server enforces the same rule. */
function MailboxField({ agentId, workspaceId }: { agentId: string; workspaceId: string }) {
	const updateActor = useUpdateActor(workspaceId)
	const [address, setAddress] = useState('')
	const [error, setError] = useState<string | null>(null)

	const save = () => {
		if (!address.trim()) return
		setError(null)
		updateActor.mutate(
			{ id: agentId, data: { mailbox: address.trim() } },
			{ onError: (e) => setError(mailboxErrorMessage(e)) },
		)
	}

	return (
		<form
			className="mt-2 flex flex-col gap-1.5"
			onSubmit={(e) => {
				e.preventDefault()
				save()
			}}
		>
			<div className="flex flex-wrap items-center gap-2">
				<Input
					type="email"
					aria-label="Mailbox address"
					placeholder="name@example.com"
					value={address}
					onChange={(e) => setAddress(e.target.value)}
					className="min-w-0 flex-1 basis-56"
				/>
				<Button type="submit" disabled={!address.trim() || updateActor.isPending}>
					{updateActor.isPending ? 'Saving…' : 'Save mailbox'}
				</Button>
			</div>
			{error && (
				<p role="alert" className="text-xs text-destructive">
					{error}
				</p>
			)}
		</form>
	)
}

/** The built-in tools an agent can switch, in the order the server keeps them. */
const BUILTIN_SWITCHES = [
	{ key: 'web_fetch', label: 'Web fetch', hint: 'Read a web page' },
	{ key: 'web_search', label: 'Web search', hint: 'Search the web' },
	{ key: 'computer', label: 'Computer', hint: "Use the agent's own computer" },
] as const

/** The server refuses with one plain sentence; show it as it is. */
function builtinErrorMessage(error: unknown): string {
	return error instanceof ApiError && error.message
		? error.message
		: 'Could not save the switch. Try again.'
}

/**
 * Web fetch, web search and the computer: on for every agent unless switched off here. An agent that
 * holds iCloud Read must have all three off, and the server says so when a switch is refused.
 */
function BuiltinToolsBlock({ agent, workspaceId }: { agent: ActorResponse; workspaceId: string }) {
	const updateActor = useUpdateActor(workspaceId)
	const canWrite = useCanWrite()
	const [error, setError] = useState<string | null>(null)
	const off = agent.builtin_tools_off ?? []

	const setOn = (key: string, on: boolean) => {
		setError(null)
		const next = on ? off.filter((k) => k !== key) : [...off.filter((k) => k !== key), key]
		updateActor.mutate(
			{ id: agent.id, data: { builtin_tools_off: next } },
			{ onError: (e) => setError(builtinErrorMessage(e)) },
		)
	}

	return (
		<>
			<p className="settings-label pb-1 pt-3">Built-in tools</p>
			<ul className="divide-y divide-border" aria-label="Built-in tools">
				{BUILTIN_SWITCHES.map(({ key, label, hint }) => (
					<li key={key} className="flex items-center gap-2 py-2">
						<div className="min-w-0 flex-1">
							<p className="truncate text-sm font-medium text-foreground">{label}</p>
							<p className="truncate text-xs text-muted-foreground">{hint}</p>
						</div>
						<ViewerTooltip>
							<Switch
								checked={!off.includes(key)}
								disabled={!canWrite || updateActor.isPending}
								aria-label={`${label} for this agent`}
								onCheckedChange={(on) => setOn(key, on)}
							/>
						</ViewerTooltip>
					</li>
				))}
			</ul>
			{error && (
				<p role="alert" className="pt-1 text-xs text-destructive">
					{error}
				</p>
			)}
			<p className="pb-1 pt-2 text-xs text-muted-foreground">
				Applies to sessions that start after the change. A session already running keeps the old
				setting until it restarts. An agent with iCloud Read must have all three off. These switches
				do not stop a command run in the agent's shell from reaching the web.
			</p>
		</>
	)
}

function IntegrationRow({
	row,
	agentId,
	workspaceId,
}: {
	row: IntegrationRowData
	agentId: string
	workspaceId: string
}) {
	const setGrant = useSetAgentGrant(workspaceId, row.integration_id)
	const removeGrant = useRemoveAgentGrant(workspaceId, row.integration_id)
	const canChange = useCanChange(row.created_by)
	const busy = setGrant.isPending || removeGrant.isPending
	const value = row.source === 'default' ? 'default' : row.access
	// What is set for the action groups, from the same description the launch text is built from.
	const groups = row.groups ?? []
	const groupLevels = groups.reduce<GroupLevels>((acc, g) => {
		if (g.source === 'group' && g.level !== 'none') acc[g.key] = g.level
		return acc
	}, {})

	return (
		<li className="flex flex-wrap items-center gap-2 py-2">
			<div className="min-w-0 flex-1 basis-40">
				<p className="truncate text-sm font-medium text-foreground">{row.name}</p>
			</div>
			<ViewerTooltip className="flex w-full sm:w-44">
				<Select
					value={value}
					onValueChange={(v) =>
						v === 'default'
							? removeGrant.mutate(agentId)
							: setGrant.mutate({ actorId: agentId, access: v as AgentGrantAccess })
					}
					disabled={!canChange || busy}
				>
					<SelectTrigger aria-label={`Access to ${row.name}`} className="w-full sm:w-44">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem
							value="default"
							description={agentAccessEffectLine(row.default_access, row.provider)}
						>
							Default ({AGENT_ACCESS_LABELS[row.default_access]})
						</SelectItem>
						{accessOrderFor(row.provider, row.source === 'grant' ? row.access : undefined).map(
							(level) => (
								<SelectItem
									key={level}
									value={level}
									description={agentAccessEffectLine(level, row.provider)}
								>
									{AGENT_ACCESS_LABELS[level]}
								</SelectItem>
							),
						)}
					</SelectContent>
				</Select>
			</ViewerTooltip>
			<ActionGroupRows
				groups={groups}
				levels={groupLevels}
				access={row.access}
				onChange={(next) =>
					setGrant.mutate({
						actorId: agentId,
						access: row.access as AgentGrantAccess,
						groupLevels: next,
					})
				}
				disabled={!canChange || busy}
				subject="this agent"
			/>
		</li>
	)
}

/**
 * A custom tool server: on or off for this agent. Turning it on for one agent is the same
 * grant as on the Integrations page, so this is a shortcut, not a second place to configure.
 */
function ToolServerRow({
	row,
	agentId,
	workspaceId,
}: {
	row: IntegrationRowData
	agentId: string
	workspaceId: string
}) {
	const setGrant = useSetAgentGrant(workspaceId, row.integration_id)
	const removeGrant = useRemoveAgentGrant(workspaceId, row.integration_id)
	const canChange = useCanChange(row.created_by)
	const busy = setGrant.isPending || removeGrant.isPending
	const on = row.access !== 'none'
	// Back to the default when the choice matches it, so the grant list stays free of redundant rows.
	const matchesDefault = (next: boolean) => next === (row.default_access !== 'none')

	return (
		<li className="flex items-center gap-2 py-2">
			<div className="min-w-0 flex-1">
				<p className="truncate text-sm font-medium text-foreground">{row.name}</p>
			</div>
			<ViewerTooltip>
				<Switch
					checked={on}
					disabled={!canChange || busy}
					aria-label={`${row.name} for this agent`}
					onCheckedChange={(next) =>
						matchesDefault(next)
							? removeGrant.mutate(agentId)
							: setGrant.mutate({ actorId: agentId, access: next ? 'read_write' : 'none' })
					}
				/>
			</ViewerTooltip>
		</li>
	)
}

function CredentialRow({
	row,
	agentId,
	workspaceId,
}: {
	row: CredentialRowData
	agentId: string
	workspaceId: string
}) {
	const setGrant = useSetAgentGrant(workspaceId, row.integration_id)
	const removeGrant = useRemoveAgentGrant(workspaceId, row.integration_id)
	const canChange = useCanChange(row.created_by)
	const busy = setGrant.isPending || removeGrant.isPending

	return (
		<li className="flex items-center gap-2 py-2">
			<div className="min-w-0 flex-1">
				<p className="truncate text-sm font-medium text-foreground">{row.name}</p>
			</div>
			<ViewerTooltip>
				<Switch
					checked={row.has_access}
					disabled={!canChange || busy}
					aria-label={`${row.name} for this agent`}
					onCheckedChange={(on) =>
						// Back to the key's default when the choice matches it; otherwise an entry of its own.
						on === (row.default_access === 'read')
							? removeGrant.mutate(agentId)
							: setGrant.mutate({ actorId: agentId, access: on ? 'read_write' : 'none' })
					}
				/>
			</ViewerTooltip>
		</li>
	)
}

/**
 * What this agent can use, from the same description the launch prompt is built from, with
 * the same controls as the Integrations and Keychain pages. A change here is a change to the
 * integration's grants, so the other pages and the agent's next session see it too.
 */
export function AgentAccessSection({ agent }: { agent: ActorResponse }) {
	const { workspace, workspaceId } = useWorkspace()
	const { data } = useAgentAccess(workspaceId, agent.id)
	if (!data) return null
	// A tool server Maskin cannot sit in front of (one that runs in the container) is on or off;
	// everything else, custom servers included, has Read / Full access / No access.
	const isSwitchRow = (r: IntegrationRowData) => r.kind === 'tool_server' && !r.gated
	// One alphabetical list: the Maskin row stays first (fixed, built in), the rest sort by name
	// whichever control they use.
	const toolRows = sortByName(data.integrations, (r) => r.integration_id)
	const credentialRows = sortByName(data.credentials, (r) => r.integration_id)
	const me = getStoredActor()
	const canSetMailbox =
		me?.type === 'human' && (workspace.role === 'owner' || workspace.role === 'admin')

	return (
		<section aria-labelledby="agent-access-heading" className="flex flex-col gap-2.5">
			<AgentSectionHeading id="agent-access-heading" title="Access" quiet />
			{data.mailbox_missing && (
				<div className="rounded-xl border border-border bg-card px-4 py-3 text-sm text-foreground">
					<output className="flex items-start gap-2">
						<TriangleAlert
							className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
							aria-hidden="true"
						/>
						<span>
							No mailbox is set for this agent, so it cannot send email from its own address. A
							workspace admin needs to set one before an approved email can go out.
						</span>
					</output>
					{canSetMailbox && <MailboxField agentId={agent.id} workspaceId={workspaceId} />}
				</div>
			)}
			<div className="rounded-xl border border-border bg-card px-4 py-2">
				<p className="settings-label pb-1 pt-1">Tools</p>
				<ul className="divide-y divide-border" aria-label="Tools">
					{/* On every agent and not changeable: without it an agent cannot do anything in Maskin. */}
					<li className="flex items-center gap-2 py-2">
						<p className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
							{data.maskin_mcp.name}
						</p>
						<span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
							<Lock className="h-3.5 w-3.5" aria-hidden="true" />
							{AGENT_ACCESS_LABELS[data.maskin_mcp.access]}
						</span>
					</li>
					{toolRows.map((row) =>
						isSwitchRow(row) ? (
							<ToolServerRow
								key={row.integration_id}
								row={row}
								agentId={agent.id}
								workspaceId={workspaceId}
							/>
						) : (
							<IntegrationRow
								key={row.integration_id}
								row={row}
								agentId={agent.id}
								workspaceId={workspaceId}
							/>
						),
					)}
				</ul>
				<BuiltinToolsBlock agent={agent} workspaceId={workspaceId} />
				{data.credentials.length > 0 && (
					<>
						<p className="settings-label pb-1 pt-3">Keychain</p>
						<ul className="divide-y divide-border" aria-label="Keychain credentials">
							{credentialRows.map((row) => (
								<CredentialRow
									key={row.integration_id}
									row={row}
									agentId={agent.id}
									workspaceId={workspaceId}
								/>
							))}
						</ul>
					</>
				)}
				<p className="pb-2 pt-2 text-xs text-muted-foreground">
					Applies to new sessions. Add or edit custom tools under Settings → Integrations; the same
					access is shown there and under Keychain.
				</p>
			</div>
		</section>
	)
}
