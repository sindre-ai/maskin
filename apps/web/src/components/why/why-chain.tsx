import { EmptyState } from '@/components/shared/empty-state'
import { QueryState } from '@/components/shared/query-state'
import { Badge } from '@/components/ui/badge'
import { useGateWhy } from '@/hooks/use-gate-records'
import type { GateLinked, GateWhyDecision } from '@/lib/api'
import { uiLocale } from '@/lib/ui-language'
import {
	INITIATOR_LABEL,
	NOT_RECORDED,
	OUTCOME_LABEL,
	checkText,
	doneText,
	ruleText,
	shadowText,
} from './why-labels'
import { WhyReplay } from './why-replay'

function when(iso: string | null): string {
	return iso ? new Date(iso).toLocaleString(uiLocale()) : NOT_RECORDED
}

/** A link of the chain: its text when recorded, else "Not recorded". Never an empty value. */
function linked<T>(link: GateLinked<T>, text: (value: T) => string): string {
	return link.recorded ? text(link.value) : NOT_RECORDED
}

function Row({ label, value }: { label: string; value: string }) {
	const missing = value === NOT_RECORDED
	return (
		<div className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 py-1.5 text-sm">
			<dt className="text-muted-foreground">{label}</dt>
			<dd className={missing ? 'text-muted-foreground' : 'text-foreground'}>{value}</dd>
		</div>
	)
}

function DecisionCard({ workspaceId, d }: { workspaceId: string; d: GateWhyDecision }) {
	const modelText = linked(d.model, (m) => [m.provider, m.model].filter(Boolean).join(' '))
	return (
		<section
			aria-label={`Decision ${d.eventId}`}
			className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4"
		>
			<header className="flex flex-wrap items-center gap-2">
				<h2 className="text-base font-semibold text-foreground">{OUTCOME_LABEL[d.outcome]}</h2>
				<span className="text-xs text-muted-foreground">{when(d.at)}</span>
				{d.rehearsed && <Badge variant="outline">Rehearsed, nothing sent</Badge>}
				{d.nobodyWatching && <Badge variant="secondary">Nobody watching</Badge>}
			</header>

			{d.wording.text && (
				<div className="flex flex-col gap-0.5">
					<p className="text-sm text-foreground">{d.wording.cause}</p>
					<p className="text-xs text-muted-foreground">{d.wording.changedBy}</p>
				</div>
			)}

			<dl className="divide-y divide-border">
				<Row
					label="What started it"
					value={`${INITIATOR_LABEL[d.initiator]}${d.startedBy.recorded ? `, ${when(d.startedBy.value.at)}` : ''}`}
				/>
				<Row label="Agent" value={linked(d.agent, (a) => a.name ?? NOT_RECORDED)} />
				<Row label="Session" value={d.session.recorded ? 'Recorded' : NOT_RECORDED} />
				<Row label="Model" value={modelText || NOT_RECORDED} />
				<Row label="Rule" value={linked(d.rule, ruleText)} />
				<Row label="Checks" value={linked(d.check, (c) => checkText(c.result))} />
				<Row label="Who decided" value={linked(d.decidedBy, () => 'The gate')} />
				<Row label="Checker's view" value={linked(d.shadow, shadowText)} />
				<Row label="Result" value={linked(d.result, (r) => `${r.outcome}, ${doneText(r.done)}`)} />
			</dl>

			{d.rowChanges.length > 0 && (
				<ul className="flex flex-col gap-1 text-sm text-foreground">
					{d.rowChanges.map((c) => (
						<li key={c.eventId}>
							{c.kind === 'dropped' ? 'Rule moved down' : 'Rule put back'}: {c.detail}
						</li>
					))}
				</ul>
			)}

			<WhyReplay workspaceId={workspaceId} eventId={d.eventId} />
		</section>
	)
}

/**
 * The record behind one item: what started it, which rule applied, the checks, who decided and
 * the result. An item with no record shows "Not recorded", never an empty page.
 */
export function WhyChain({ workspaceId, entityId }: { workspaceId: string; entityId: string }) {
	const query = useGateWhy(workspaceId, entityId)
	return (
		<QueryState
			query={query}
			errorTitle="Couldn't load the record"
			isEmpty={(chain) => chain.decisions.length === 0}
			empty={
				<EmptyState
					title={NOT_RECORDED}
					description="The gate has no record for this item. It may have gone out before records were kept."
				/>
			}
		>
			{(chain) => (
				<div className="flex flex-col gap-4">
					{chain.decisions.map((d) => (
						<DecisionCard key={d.eventId} workspaceId={workspaceId} d={d} />
					))}
				</div>
			)}
		</QueryState>
	)
}
