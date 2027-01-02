import { HeldActionsSection } from '@/components/mandates/held-actions-section'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { RouteError } from '@/components/shared/route-error'
import { useGrantsPage, useProtections, useWhoMay } from '@/hooks/use-mandates'
import { api } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import {
	MandatPage,
	type MandatProtection,
	type MandatStrings,
	type ProtectionChange,
	type RuleChange,
	type RuleRemoval,
	type Rung,
	type RungChange,
	WhoMaySheet,
} from '@mandat/ui'
import '@mandat/ui/styles.css'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'

/** The words the page shows. The module has none of its own: the host supplies every string. */
export const ACCESS_STRINGS: MandatStrings = {
	'page.title': 'What agents may do alone',
	'page.agents': 'Agents',
	'page.sections': 'Sections',
	'tab.agents': 'Agents',
	'tab.tools': 'Tools',
	'tools.count': '{count} tools',
	'tools.empty': 'No tools yet. Connect one and what it can do shows up here.',
	'tools.line': '{count} tools',
	'tools.line.one': '1 tool',
	'tools.noneListed': 'No tools listed',
	'tools.noRow': '{agent} has no access to it yet.',
	'toolpage.back': 'All tools',
	'toolpage.limits': 'Scope and caps',
	'toolpage.noLimits': 'No rule narrows this.',
	'toolpage.tools': 'What it can do',
	'toolpage.noTools': 'No tools are listed for this one.',
	'tag.read': 'Looks',
	'tag.change': 'Changes things',
	'tag.send': 'Sends',
	'tag.spend': 'Spends money',
	'tag.delete': 'Deletes',
	'limit.audience.internal': 'Inside the workspace',
	'limit.audience.existing_thread': 'On a thread they wrote in',
	'limit.audience.warm_contact': 'To a warm contact',
	'limit.audience.first_contact': 'To a first contact',
	'limit.audience.public': 'In public',
	'limit.initiator.person': 'When a person started it',
	'limit.initiator.routine': 'When a routine started it',
	'limit.initiator.agent': 'When an agent started it',
	'limit.initiator.unknown': 'When the start is not known',
	'limit.maxAmount': 'Up to {amount}',
	'limit.maxPerDay': 'At most {count} a day',
	'limit.actionTypes': 'Only {types}',
	'changed.line': 'Changed since you approved it',
	'changed.names': 'What changed: {names}',
	'changed.keep':
		'These tools are paused for every agent, whatever their access, until you approve them. The other tools of this server keep running.',
	'changed.approve': 'Approve the change',
	'changed.approved': 'The change to {thing} is approved.',
	'changed.error': 'Could not approve that. Nothing changed.',
	'trust.title': 'Trust',
	'trust.by': 'Trusted by {name} on {date}.',
	'trust.aPerson': 'a person',
	'trust.nobody': 'Nobody has trusted this tool server yet.',
	'trust.declared':
		'This server runs inside the agent, so it is trusted by its exact command. Maskin declares that and cannot pause a single tool.',
	'trust.unpinned':
		'Its command has no exact version, so it would be a different program each time. Pin a version in its command to trust it.',
	'trust.flagged': 'Flagged: {names}',
	'trust.action': 'Trust this tool server',
	'trust.flag': 'Flag it',
	'trust.lift': 'Lift the flag',
	'trust.liftConfirm':
		'Lifting the flag lets agents use this tool server again. A flag is raised when something looked wrong. Lift it only if you checked.',
	'trust.done': '{thing} is trusted as it is now.',
	'trust.flagDone': '{thing} is flagged and blocked.',
	'trust.liftDone': 'The flag on {thing} is lifted.',
	'trust.error': 'Could not do that. Nothing changed.',
	'action.open': 'Open',
	'a11y.openTool': 'Open {thing}',
	'page.summary': '{alone} on their own, {ask} ask first, {none} off or read only',
	'state.empty': 'No agents yet.',
	'state.noThings': '{agent} has no connected tools to set.',
	'thing.groupLevels': 'Some actions here have their own level, set on the integration.',
	'thing.narrowed': 'Rules that narrow this: {count}',
	'rung.off': 'Off',
	'rung.read': 'Read',
	'rung.ask': 'Ask',
	'rung.check': 'Check then do',
	'rung.tell': 'Do and tell',
	'rung.do': 'Do',
	'line.off': 'Cannot use it. The tools are not given to the agent.',
	'line.read': 'Can look, never change anything.',
	'line.ask': 'Prepares the change. A person says yes first.',
	'line.check': 'Does it once a check passes.',
	'line.tell': 'Does it, then tells a person.',
	'line.do': 'Does it alone.',
	'sentence.off': '{agent} will not be able to use {thing}.',
	'sentence.read': '{agent} can look at {thing} but not change anything.',
	'sentence.ask': '{agent} prepares changes in {thing}. A person says yes before each one.',
	'sentence.check': '{agent} acts in {thing} once a check passes.',
	'sentence.tell': '{agent} acts in {thing} and tells a person afterwards.',
	'sentence.do': '{agent} acts in {thing} on its own. The always-ask list below still applies.',
	'sentence.sessions.new': 'Applies to sessions started after this.',
	'sheet.legend': 'How far {agent} goes',
	'sheet.same': 'That is the current rung.',
	'stepup.title': 'Offers to give an agent more freedom',
	'stepup.heading': '{agent} could do more with {thing}',
	'stepup.clean': '{n} clean answers so far.',
	'stepup.checker': 'The checker agreed with {n} of them.',
	'stepup.bound': 'Under {percent} percent wrong, 95 percent sure.',
	'stepup.accept': 'Move to {rung}',
	'floors.title': 'Always asks, whatever the rung',
	'floors.why': 'These stay with a person. No rung lifts them.',
	'action.change': 'Change',
	'action.save': 'Save',
	'action.cancel': 'Cancel',
	'a11y.change': 'Change what {agent} may do with {thing}',
	'toast.saved': '{thing} is now {rung}.',
	'action.whoMay': 'Who may',
	'action.remove': 'Remove',
	'action.close': 'Close',
	'a11y.whoMay': 'Who may use {thing}',
	'whomay.title': 'Who may use {thing}',
	'whomay.intro':
		'The rules that narrow what an agent may do here. Each says who, to whom and how much.',
	'whomay.none': 'No rules. Each agent follows its rung alone.',
	'whomay.add': 'Add a rule',
	'whomay.editing': 'Change this rule',
	'whomay.adding': 'New rule for {kind}',
	'whomay.moved':
		'The rules for this moved to the new access store. They show here but are not changed here yet.',
	'field.agent': 'Agent',
	'field.step': 'What happens',
	'field.audience': 'To whom',
	'field.initiator': 'Who started the run',
	'field.maxAmount': 'Most for one action (leave empty for no limit)',
	'field.maxPerDay': 'Most a day (leave empty for no limit)',
	'field.actionTypes': 'Only these actions (tick none for every action)',
	'actionType.create': 'Create',
	'actionType.update': 'Update',
	'actionType.send': 'Send',
	'actionType.post': 'Post',
	'actionType.delete': 'Delete',
	'actionType.remove': 'Remove',
	'scope.everyAgent': 'Every agent',
	'scope.anyAudience': 'Anyone',
	'scope.anyInitiator': 'Whoever started it',
	'tier.ask': 'Ask a person first',
	'tier.check_then_do': 'Check, then do',
	'tier.do_and_tell': 'Do, then tell a person',
	'audience.internal': 'Inside the workspace',
	'audience.existing_thread': 'An existing thread',
	'audience.warm_contact': 'Someone we know',
	'audience.first_contact': 'Someone new',
	'audience.public': 'In public',
	'initiator.person': 'A person',
	'initiator.routine': 'A routine',
	'initiator.agent': 'Another agent',
	'initiator.unknown': 'Not known',
	'error.caps': 'Limits must be above zero, and the daily limit a whole number.',
	'protections.title': 'New protections',
	'protections.why':
		'Each one starts by counting only: it stops nothing yet. Turn one on when the count looks right.',
	'protections.counting':
		'Counting only. {count} calls in the last 30 days would have been stopped.',
	'protections.on': 'On. It stops calls now.',
	'protections.lockedOn':
		'On from the start. It cannot change what runs today, so there is no switch back.',
	'protections.decideBy': 'Decide by {date}.',
	'protections.stateOn': 'On',
	'protections.stateCounting': 'Counting only',
	'protections.turnAllOn': 'Turn all on',
	'protection.outside_content.name': 'Outside content ceiling',
	'protection.outside_content.line':
		'A run started by something from outside the workspace can send only after a check and change only after a yes.',
	'protection.handoff_cap.name': 'Handoff cap',
	'protection.handoff_cap.line':
		'An agent started by another agent never goes above the agent that started it.',
	'protection.daily_cap.name': 'Daily caps',
	'protection.daily_cap.line':
		'At the day count for sends, changes or deletes, the rest of the day asks first.',
	'protection.batch_hold.name': 'Big batch hold',
	'protection.batch_hold.line': 'A batch of more than 10 items waits on one card.',
	'protection.person_only_changes.name': 'Person-only access changes',
	'protection.person_only_changes.line':
		'Only a person changes a rung, a credential or a tool connection. An agent is refused.',
	'a11y.protection': 'Switch {name}',
	readonly: 'Only a person who is an admin or owner can change this.',
	'error.save': 'Could not save that. Nothing changed.',
	'stop.all': 'Stop all agents',
	'pause.agent': 'Pause {agent}',
	'pause.tag': 'Paused',
	'pause.agentTitle': '{agent} is paused',
	'pause.agentOn': '{agent} is paused. {by} paused it on {when}.',
	'pause.agentReason': '{agent} is paused. {reason}. Since {when}.',
	'pause.holds':
		'Pause holds what leaves the company or changes things: sending, posting, writing, booking, spending and deleting. The agent keeps running, can still read and can save drafts. It does not stop token use: its triggers can still wake it. To stop its runs, use Pause on the agent page.',
	'pause.resume': 'Resume {agent}',
	'stop.tag': 'Stopped',
	'stop.allTitle': 'All agents are stopped',
	'stop.allOn': 'All agents are stopped. {by} stopped them on {when}.',
	'stop.agentAlso': '{agent} was also paused on its own. Resume all agents first.',
	'stop.what':
		'They cannot write, send, spend or delete until someone presses Resume. Reading still works.',
	'stop.resumeRungs': 'Resume puts back every setting as it was. Nothing was changed.',
	'stop.resumeAll': 'Resume all agents',
	'stop.confirmTitle': 'Resume all agents?',
	'stop.confirmBody':
		'Every agent goes back to the rungs it had before the Stop. Agents paused on their own stay paused.',
	'stop.someone': 'Someone',
	'stop.error': 'Could not do that. Nothing changed.',
}

// A card tap uses this same save. Check then do and Do and tell are not here: a tool call cannot be
// held for them yet, so the server never offers a step to those two on a tool.
const ACCESS_OF_RUNG: Partial<Record<Rung, 'none' | 'read' | 'draft' | 'read_write'>> = {
	off: 'none',
	read: 'read',
	ask: 'draft',
	do: 'read_write',
}

/**
 * The one access page. The Mandat component draws it; this host reads the snapshot and saves a
 * change through the existing integration grant route, which is where the level lives until the
 * grants table takes over.
 */
export function AccessPage({
	workspaceId,
	initialTab,
	initialTool,
}: {
	workspaceId: string
	initialTab?: 'agents' | 'tools'
	initialTool?: string
}) {
	const query = useGrantsPage(workspaceId)
	// The switches are for a person who is an admin or owner. Others never ask for them.
	const protectionsQuery = useProtections(workspaceId, query.data?.canEdit === true)
	const queryClient = useQueryClient()
	const [whoMayThing, setWhoMayThing] = useState<string | null>(null)
	const whoMay = useWhoMay(workspaceId, whoMayThing)

	if (query.isLoading) return <ListSkeleton />
	if (query.error || !query.data) {
		return <RouteError error={query.error ?? new Error('Could not load the page')} />
	}

	const save = async (change: RungChange) => {
		const access = ACCESS_OF_RUNG[change.to]
		if (!access) return { ok: false as const, reason: 'rung' }
		try {
			await api.integrations.setGrant(change.thing, workspaceId, change.agent, access)
		} catch (err) {
			return { ok: false as const, reason: err instanceof Error ? err.message : 'error' }
		}
		await queryClient.invalidateQueries({ queryKey: queryKeys.mandates.grantsPage(workspaceId) })
		void queryClient.invalidateQueries({ queryKey: queryKeys.integrations.all(workspaceId) })
		return { ok: true as const }
	}

	const refreshRules = async () => {
		if (whoMayThing) {
			await queryClient.invalidateQueries({
				queryKey: queryKeys.mandates.whoMay(workspaceId, whoMayThing),
			})
		}
		await queryClient.invalidateQueries({ queryKey: queryKeys.mandates.grantsPage(workspaceId) })
	}

	const saveRule = async (change: RuleChange) => {
		try {
			await api.mandates.saveRow(workspaceId, {
				agent_id: change.agentId,
				kind: change.kind,
				audience: change.audience,
				initiator: change.initiator,
				tier: change.tier,
				max_amount: change.maxAmount,
				max_per_day: change.maxPerDay,
				action_types: change.actionTypes,
			})
			// A rule is keyed on its scope. Moving the scope saved a new rule, so the old one goes.
			const old = whoMay.data?.capabilities
				.find((c) => c.kind === change.kind)
				?.rules.find((r) => r.id === change.replaces)
			if (
				old &&
				(old.agentId !== change.agentId ||
					old.audience !== change.audience ||
					old.initiator !== change.initiator)
			) {
				await api.mandates.revokeRow(workspaceId, old.id)
			}
		} catch (err) {
			await refreshRules()
			return { ok: false as const, reason: err instanceof Error ? err.message : 'error' }
		}
		await refreshRules()
		return { ok: true as const }
	}

	const removeRule = async (removal: RuleRemoval) => {
		try {
			await api.mandates.revokeRow(workspaceId, removal.id)
		} catch (err) {
			return { ok: false as const, reason: err instanceof Error ? err.message : 'error' }
		}
		await refreshRules()
		return { ok: true as const }
	}

	// A person presses Stop or Resume. The server answers with who and when on the next read.
	const press = (action: 'stop' | 'resume') => async (agent: string | null) => {
		try {
			await api.mandates[action](workspaceId, agent)
		} catch (err) {
			return { ok: false as const, reason: err instanceof Error ? err.message : 'error' }
		}
		await queryClient.invalidateQueries({ queryKey: queryKeys.mandates.grantsPage(workspaceId) })
		return { ok: true as const }
	}

	const approve = async (thing: string) => {
		try {
			await api.mandates.approveToolChanges(workspaceId, thing)
		} catch (err) {
			return { ok: false as const, reason: err instanceof Error ? err.message : 'error' }
		}
		await queryClient.invalidateQueries({ queryKey: queryKeys.mandates.grantsPage(workspaceId) })
		return { ok: true as const }
	}

	// A person's own call on a tool server's trust. Each answers the page and reloads what it shows.
	const trustCall =
		(call: (workspaceId: string, thing: string) => Promise<unknown>) => async (thing: string) => {
			try {
				await call(workspaceId, thing)
			} catch (err) {
				return { ok: false as const, reason: err instanceof Error ? err.message : 'error' }
			}
			await queryClient.invalidateQueries({ queryKey: queryKeys.mandates.grantsPage(workspaceId) })
			return { ok: true as const }
		}

	const refreshProtections = () =>
		queryClient.invalidateQueries({ queryKey: queryKeys.mandates.protections(workspaceId) })

	const changeProtection = async (change: ProtectionChange) => {
		try {
			await api.mandates.setProtection(workspaceId, {
				protection: change.protection,
				mode: change.to,
			})
		} catch (err) {
			return { ok: false as const, reason: err instanceof Error ? err.message : 'error' }
		}
		await refreshProtections()
		return { ok: true as const }
	}

	const turnAllOn = async () => {
		try {
			await api.mandates.turnAllProtectionsOn(workspaceId)
		} catch (err) {
			return { ok: false as const, reason: err instanceof Error ? err.message : 'error' }
		}
		await refreshProtections()
		return { ok: true as const }
	}

	// Stop is a person's own command with its own button, not a switch.
	const protections: MandatProtection[] | undefined = protectionsQuery.data?.protections
		.filter((p) => p.protection !== 'stopped')
		.map((p) => ({
			id: p.protection,
			mode: p.mode,
			wouldHaveStopped: p.would_have_stopped_30_days,
			decideByLabel: p.decide_by ? new Date(p.decide_by).toLocaleDateString() : null,
			locked: p.locked,
		}))

	return (
		<div
			className={
				'[--mandat-bg:var(--background)] [--mandat-surface:var(--card)] [--mandat-surface-sunken:var(--secondary)] [--mandat-border:var(--border)] [--mandat-fg:var(--foreground)] [--mandat-fg-muted:var(--muted-foreground)] [--mandat-alone-bg:var(--brand-subtle)] [--mandat-alone-fg:var(--brand-subtle-foreground)] [--mandat-ask-fg:var(--warning)] [--mandat-look-bg:var(--secondary)] [--mandat-look-fg:var(--secondary-foreground)] [--mandat-primary-bg:var(--primary)] [--mandat-primary-fg:var(--primary-foreground)] [--mandat-focus:var(--ring)] [--mandat-danger-fg:var(--error)]'
			}
		>
			<MandatPage
				data={query.data}
				strings={ACCESS_STRINGS}
				onRungChange={save}
				onOpenWhoMay={(thing) => setWhoMayThing(thing.id)}
				onStop={press('stop')}
				onResume={press('resume')}
				onApproveToolChange={approve}
				onTrustToolServer={trustCall(api.mandates.trustToolServer)}
				onFlagToolServer={trustCall(api.mandates.flagToolServer)}
				onLiftToolFlag={trustCall(api.mandates.liftToolFlag)}
				initialTab={initialTab}
				initialTool={initialTool}
				protections={protections}
				onProtectionChange={changeProtection}
				onTurnAllOn={turnAllOn}
				aboveAgents={<HeldActionsSection workspaceId={workspaceId} />}
			/>
			{whoMayThing && whoMay.data ? (
				<div data-mandat="">
					<WhoMaySheet
						key={whoMayThing}
						data={whoMay.data}
						strings={ACCESS_STRINGS}
						onSaveRule={saveRule}
						onRemoveRule={removeRule}
						onClose={() => setWhoMayThing(null)}
					/>
				</div>
			) : null}
		</div>
	)
}
