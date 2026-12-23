import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { RouteError } from '@/components/shared/route-error'
import { useGrantsPage } from '@/hooks/use-mandates'
import { api } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { MandatPage, type MandatStrings, type Rung, type RungChange } from '@mandat/ui'
import '@mandat/ui/styles.css'
import { useQueryClient } from '@tanstack/react-query'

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
	'floors.title': 'Always asks, whatever the rung',
	'floors.why': 'These stay with a person. No rung lifts them.',
	'action.change': 'Change',
	'action.save': 'Save',
	'action.cancel': 'Cancel',
	'a11y.change': 'Change what {agent} may do with {thing}',
	'toast.saved': '{thing} is now {rung}.',
	readonly: 'Only a person who is an admin or owner can change this.',
	'error.save': 'Could not save that. Nothing changed.',
}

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
	const queryClient = useQueryClient()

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
				initialTab={initialTab}
				initialTool={initialTool}
			/>
		</div>
	)
}
