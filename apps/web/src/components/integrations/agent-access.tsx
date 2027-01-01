import {
	ActionGroupRows,
	accessEffectLine,
	accessLabel,
} from '@/components/integrations/action-group-rows'
import { ActorAvatar } from '@/components/shared/actor-avatar'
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
import {
	useRemoveAgentGrant,
	useRemoveChatGrant,
	useSetAgentGrant,
	useSetDefaultAgentAccess,
} from '@/hooks/use-integrations'
import type {
	AgentGrant,
	AgentGrantAccess,
	DefaultAgentAccess,
	GroupLevels,
	IntegrationResponse,
} from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { sortByName } from '@/lib/sort'
import { uiLocale } from '@/lib/ui-language'
import { useWorkspace } from '@/lib/workspace-context'
import { agentAccessChoices } from '@maskin/shared'
import { ChevronRight } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * The levels offered for one agent, and for "All other agents": Read, Draft, Full access, then No
 * access. Draft only where the provider has it; a level already saved is always kept in the list.
 */
export function accessOrderFor(
	provider?: string | null,
	current?: AgentGrantAccess,
): AgentGrantAccess[] {
	const order: AgentGrantAccess[] = [
		...agentAccessChoices(provider).filter((l) => l !== 'none'),
		'none',
	]
	return current && !order.includes(current) ? ['draft', ...order] : order
}

/**
 * The one-line reading of who can do what, shown while the section is collapsed. The
 * default row covers every agent without an entry of its own, so the common case ("all
 * agents can read, two can also write") never needs a list.
 */
export function summarizeAgentAccess(
	defaultAccess: DefaultAgentAccess,
	grants: Pick<AgentGrant, 'access'>[],
): string {
	const count = (level: AgentGrantAccess) => grants.filter((g) => g.access === level).length
	const blocked = count('none')
	const noAccess = blocked > 0 ? i18n.t('area:tools.agents.n_no_access', { count: blocked }) : ''
	if (defaultAccess === 'none') {
		const withAccess = grants.length - blocked
		if (withAccess === 0) return i18n.t('area:tools.agents.none_have_access')
		return i18n.t('area:tools.agents.n_have_access', { count: withAccess })
	}
	const full = count('read_write')
	const draft = count('draft')
	const readers = count('read')
	const parts: string[] = []
	if (defaultAccess === 'read_write') {
		parts.push(i18n.t('area:tools.agents.all_full'))
		if (draft > 0) parts.push(i18n.t('area:tools.agents.n_only_draft', { count: draft }))
		if (readers > 0) parts.push(i18n.t('area:tools.agents.n_only_read', { count: readers }))
	} else if (defaultAccess === 'draft') {
		parts.push(i18n.t('area:tools.agents.all_draft'))
		if (full > 0) parts.push(i18n.t('area:tools.agents.n_full', { count: full }))
		if (readers > 0) parts.push(i18n.t('area:tools.agents.n_only_read', { count: readers }))
	} else {
		parts.push(i18n.t('area:tools.agents.all_read'))
		if (draft > 0) parts.push(i18n.t('area:tools.agents.n_also_draft', { count: draft }))
		if (full > 0) parts.push(i18n.t('area:tools.agents.n_full', { count: full }))
	}
	if (noAccess) parts.push(noAccess)
	return parts.join(' · ')
}

/**
 * The short chip on a collapsed integration card: what every agent gets, then how many
 * agents differ ("Read", "Read & write · 2 exceptions").
 */
export function accessChipLabel(
	defaultAccess: DefaultAgentAccess,
	grants: Pick<AgentGrant, 'access' | 'groupLevels'>[],
): string {
	const base = accessLabel(defaultAccess)
	// An agent with its own level for an action group (LinkedIn posts) differs even at the same level.
	const exceptions = grants.filter((g) => g.access !== defaultAccess || !!g.groupLevels).length
	if (exceptions === 0) return base
	return i18n.t('area:tools.agents.chip_exceptions', { level: base, count: exceptions })
}

/** What a newly added agent starts with: the step up from the default. */
export function startingAccess(defaultAccess: DefaultAgentAccess): AgentGrantAccess {
	// When every agent already has Full access, an entry of its own can only hold one back.
	return defaultAccess === 'read' || defaultAccess === 'draft' ? 'read_write' : 'read'
}

/**
 * Whether an agent's access is what every agent without an entry already gets. For a key,
 * the default's 'read' means Full access, which is `read_write` on an entry.
 */
export function matchesDefault(
	defaultAccess: DefaultAgentAccess,
	access: AgentGrantAccess,
	isKey = false,
): boolean {
	if (isKey) return (defaultAccess === 'read') === (access !== 'none')
	return access === defaultAccess
}

/** A saved key is on or off per agent, so these two are its only levels. */
const KEY_ACCESS_ORDER: AgentGrantAccess[] = ['read_write', 'none']
const KEY_DEFAULT_ORDER: DefaultAgentAccess[] = ['read', 'none']

/** The collapsed line for a saved key: who has it, in words. */
export function summarizeKeyAccess(
	defaultAccess: DefaultAgentAccess,
	grants: Pick<AgentGrant, 'access'>[],
): string {
	const blocked = grants.filter((g) => g.access === 'none').length
	if (defaultAccess === 'read') {
		const base = i18n.t('area:tools.agents.all_have_access')
		return blocked > 0
			? `${base} · ${i18n.t('area:tools.agents.n_no_access', { count: blocked })}`
			: base
	}
	const withAccess = grants.length - blocked
	if (withAccess === 0) return i18n.t('area:tools.agents.none_have_access')
	return i18n.t('area:tools.agents.n_have_access', { count: withAccess })
}

/**
 * Agent access for one integration: a default for every agent without an entry, and
 * per-agent overrides. Collapsed by default so a workspace with many agents does not
 * turn the page into a wall of rows; only agents that differ from the default are listed.
 *
 * `kind="key"` is the same panel for a saved Keychain credential, whose only levels are
 * Full access and No access. It starts at No access for every agent.
 */
export function AgentAccess({
	integration,
	workspaceId,
	kind = 'integration',
	defaultOpen = false,
}: {
	integration: IntegrationResponse
	workspaceId: string
	kind?: 'integration' | 'key'
	/** Start with the panel open, e.g. when a link names this integration. */
	defaultOpen?: boolean
}) {
	const { t } = useTranslation('area')
	const isKey = kind === 'key'
	const [open, setOpen] = useState(defaultOpen)
	const panelRef = useRef<HTMLDivElement>(null)
	const toggleRef = useRef<HTMLButtonElement>(null)
	const { workspace } = useWorkspace()
	const canWrite = useCanWrite()
	const { data: actors } = useActors(workspaceId)
	const setGrant = useSetAgentGrant(workspaceId, integration.id)
	const removeGrant = useRemoveAgentGrant(workspaceId, integration.id)
	const setDefault = useSetDefaultAgentAccess(workspaceId, integration.id)
	const removeChatGrant = useRemoveChatGrant(workspaceId, integration.id)

	const defaultAccess = integration.defaultAgentAccess ?? (isKey ? 'none' : 'read')
	const grants = integration.agentGrants ?? []
	const agents = sortByName((actors ?? []).filter((a) => a.type === 'agent'))
	// Walk the sorted agents (not the grants) so the listed rows are alphabetical too.
	const listed = agents.flatMap((agent) => {
		const grant = grants.find((g) => g.actorId === agent.id)
		return grant ? [{ agent, access: grant.access, groupLevels: grant.groupLevels ?? null }] : []
	})
	const actionGroups = isKey ? [] : (integration.actionGroups ?? [])
	const chatGrants = integration.chatGrants ?? []
	const addable = agents.filter((a) => !grants.some((g) => g.actorId === a.id))

	const me = getStoredActor()
	const canEdit =
		canWrite &&
		me?.type === 'human' &&
		(integration.createdBy === me.id || workspace.role === 'owner' || workspace.role === 'admin')
	const busy =
		setGrant.isPending || removeGrant.isPending || setDefault.isPending || removeChatGrant.isPending

	// An agent set to what "All other agents" already get has nothing of its own to keep: its entry
	// goes and it falls back into that group. For a key, Full access is the default's 'read'.
	// An agent that has levels of its own for action groups keeps its entry even when its level
	// matches the default: removing it would drop those groups.
	const changeAgent = (actorId: string, access: AgentGrantAccess) => {
		if (busy) return
		const hasGroups = !!grants.find((g) => g.actorId === actorId)?.groupLevels
		if (matchesDefault(defaultAccess, access, isKey) && !hasGroups) {
			removeGrant.mutate(actorId, { onSuccess: focusToggle })
		} else setGrant.mutate({ actorId, access })
	}

	const changeAgentGroups = (
		actorId: string,
		access: AgentGrantAccess,
		next: GroupLevels | null,
	) => {
		if (busy) return
		if (next === null && matchesDefault(defaultAccess, access, isKey)) {
			removeGrant.mutate(actorId, { onSuccess: focusToggle })
		} else setGrant.mutate({ actorId, access, groupLevels: next })
	}

	const changeDefaultGroups = (next: GroupLevels | null) => {
		if (busy) return
		setDefault.mutate({ access: defaultAccess, groupLevels: next })
	}

	// The row or picker that had focus is about to unmount, so focus would fall to the page. Hand it
	// to the toggle, which stays. Skipped when the person has already moved on outside the panel.
	function focusToggle() {
		requestAnimationFrame(() => {
			const active = document.activeElement
			if (!active || active === document.body || panelRef.current?.contains(active)) {
				toggleRef.current?.focus()
			}
		})
	}

	// A change while a save is running is ignored here, not by disabling the pickers: a disabled
	// trigger drops focus to the page, so arrows, Enter and Esc stop working until the user tabs back.
	const changeDefault = (access: DefaultAgentAccess) => {
		if (busy) return
		setDefault.mutate(access)
	}

	const addAgent = (actorId: string) => {
		if (busy) return
		setGrant.mutate(
			{
				actorId,
				access: isKey
					? defaultAccess === 'read'
						? 'none'
						: 'read_write'
					: startingAccess(defaultAccess),
			},
			// Adding the last addable agent removes this picker.
			{ onSuccess: addable.length === 1 ? focusToggle : undefined },
		)
	}

	return (
		<div ref={panelRef} className="mt-1 border-t border-border pt-2">
			<button
				ref={toggleRef}
				type="button"
				onClick={() => setOpen((v) => !v)}
				aria-expanded={open}
				className="flex w-full min-w-0 flex-wrap items-center gap-x-1.5 rounded-md py-1 text-left text-xs transition-colors hover:text-foreground"
			>
				<ChevronRight
					className={cn('h-3.5 w-3.5 shrink-0 transition-transform', open && 'rotate-90')}
				/>
				<span className="settings-label shrink-0">{t('tools.agent_access.title')}</span>
				<span className="min-w-0 text-muted-foreground">
					{isKey
						? summarizeKeyAccess(defaultAccess, grants)
						: summarizeAgentAccess(defaultAccess, grants)}
				</span>
			</button>

			{open && (
				<div className="mt-2 space-y-2">
					<div className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border bg-card">
						<div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
							<div className="min-w-0 flex-1 basis-40">
								<p className="text-[15px] font-semibold text-foreground">
									{t('tools.agent_access.all_others')}
								</p>
								<p className="text-[13px] text-muted-foreground">
									{t('tools.agent_access.all_others_hint')}
								</p>
							</div>
							<ViewerTooltip className="flex">
								<Select
									value={defaultAccess}
									onValueChange={(v) => changeDefault(v as DefaultAgentAccess)}
									disabled={!canEdit}
								>
									<SelectTrigger size="pill" aria-label={t('tools.agent_access.aria_all_others')}>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{(isKey
											? KEY_DEFAULT_ORDER
											: accessOrderFor(integration.provider, defaultAccess)
										).map((a) => (
											<SelectItem
												key={a}
												value={a}
												description={isKey ? undefined : accessEffectLine(a, integration.provider)}
											>
												{isKey && a === 'read' ? accessLabel('read_write') : accessLabel(a)}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</ViewerTooltip>
							<ActionGroupRows
								groups={actionGroups}
								levels={integration.defaultGroupLevels}
								access={defaultAccess}
								onChange={changeDefaultGroups}
								disabled={!canEdit}
								subject={t('tools.agent_access.all_others_subject')}
							/>
						</div>

						{listed.map(({ agent, access, groupLevels }) => (
							<div key={agent.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
								<div className="flex min-w-0 flex-1 basis-40 items-center gap-2.5">
									<ActorAvatar name={agent.name} type={agent.type} size="sm" />
									<p className="truncate text-[15px] font-semibold text-foreground">{agent.name}</p>
								</div>
								<div className="flex items-center gap-1">
									<ViewerTooltip className="flex">
										<Select
											value={isKey ? (access === 'none' ? 'none' : 'read_write') : access}
											onValueChange={(v) => changeAgent(agent.id, v as AgentGrantAccess)}
											disabled={!canEdit}
										>
											<SelectTrigger
												aria-label={t('tools.agent_access.aria_agent', { name: agent.name })}
												size="pill"
											>
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												{(isKey
													? KEY_ACCESS_ORDER
													: accessOrderFor(integration.provider, access)
												).map((a) => (
													<SelectItem
														key={a}
														value={a}
														description={
															isKey ? undefined : accessEffectLine(a, integration.provider)
														}
													>
														{accessLabel(a)}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									</ViewerTooltip>
								</div>
								<ActionGroupRows
									groups={actionGroups}
									levels={groupLevels}
									access={access}
									onChange={(next) => changeAgentGroups(agent.id, access, next)}
									disabled={!canEdit}
									subject={agent.name}
								/>
							</div>
						))}
					</div>

					{(canEdit || !canWrite) && addable.length > 0 && (
						<ViewerTooltip className="flex">
							<Select value="" onValueChange={addAgent} disabled={!canWrite}>
								<SelectTrigger size="pill" aria-label={t('tools.agent_access.add_agent')}>
									<SelectValue placeholder={t('tools.agent_access.add_agent_placeholder')} />
								</SelectTrigger>
								<SelectContent>
									{addable.map((a) => (
										<SelectItem key={a.id} value={a.id}>
											{a.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</ViewerTooltip>
					)}

					{chatGrants.length > 0 && (
						<div className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border bg-card">
							<p className="settings-label px-3 py-2">{t('tools.agent_access.chat_title')}</p>
							{chatGrants.map((grant) => {
								const agent = agents.find((a) => a.id === grant.actorId)
								return (
									<div key={grant.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
										<div className="min-w-0 flex-1 basis-40">
											<p className="truncate text-[15px] font-semibold text-foreground">
												{agent?.name ?? t('tools.agent_access.an_agent')}
											</p>
											<p className="text-[13px] text-muted-foreground">
												{grant.expiresAt
													? t('tools.agent_access.chat_expires', {
															time: new Date(grant.expiresAt).toLocaleString(uiLocale(), {
																weekday: 'short',
																hour: '2-digit',
																minute: '2-digit',
															}),
														})
													: t('tools.agent_access.chat_only')}
											</p>
										</div>
										<ViewerTooltip className="flex">
											<button
												type="button"
												className="text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50 max-md:min-h-11"
												disabled={!canEdit || busy}
												aria-label={t('tools.agent_access.chat_remove_aria', {
													name: agent?.name ?? t('tools.agent_access.this_agent'),
												})}
												onClick={() => removeChatGrant.mutate(grant.id)}
											>
												{t('tools.action.remove')}
											</button>
										</ViewerTooltip>
									</div>
								)
							})}
						</div>
					)}

					<p className="text-xs text-muted-foreground">
						{canEdit
							? isKey
								? t('tools.agent_access.note_key_editable')
								: t('tools.agent_access.note_editable')
							: isKey
								? t('tools.agent_access.note_key_locked')
								: t('tools.agent_access.note_locked')}
					</p>
				</div>
			)}
		</div>
	)
}
