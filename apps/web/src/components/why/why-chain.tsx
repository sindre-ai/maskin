import { EmptyState } from '@/components/shared/empty-state'
import { QueryState } from '@/components/shared/query-state'
import { Badge } from '@/components/ui/badge'
import { useGateWhy } from '@/hooks/use-gate-records'
import type { GateLinked, GateWhyDecision } from '@/lib/api'
import { uiLocale } from '@/lib/ui-language'
import { useTranslation } from 'react-i18next'
import {
	checkText,
	doneText,
	initiatorLabel,
	notRecorded,
	outcomeLabel,
	ruleText,
	shadowText,
} from './why-labels'
import { WhyReplay } from './why-replay'

function when(iso: string | null): string {
	return iso ? new Date(iso).toLocaleString(uiLocale()) : notRecorded()
}

/** A link of the chain: its text when recorded, else "Not recorded". Never an empty value. */
function linked<T>(link: GateLinked<T>, text: (value: T) => string): string {
	return link.recorded ? text(link.value) : notRecorded()
}

function Row({ label, value }: { label: string; value: string }) {
	const missing = value === notRecorded()
	return (
		<div className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 py-1.5 text-sm">
			<dt className="text-muted-foreground">{label}</dt>
			<dd className={missing ? 'text-muted-foreground' : 'text-foreground'}>{value}</dd>
		</div>
	)
}

function DecisionCard({ workspaceId, d }: { workspaceId: string; d: GateWhyDecision }) {
	const { t } = useTranslation('leftovers')
	const modelText = linked(d.model, (m) => [m.provider, m.model].filter(Boolean).join(' '))
	return (
		<section
			aria-label={t('home.why.decision', { id: d.eventId })}
			className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4"
		>
			<header className="flex flex-wrap items-center gap-2">
				<h2 className="text-base font-semibold text-foreground">{outcomeLabel(d.outcome)}</h2>
				<span className="text-xs text-muted-foreground">{when(d.at)}</span>
				{d.rehearsed && <Badge variant="outline">{t('home.why.rehearsedNothingSent')}</Badge>}
				{d.nobodyWatching && <Badge variant="secondary">{t('home.why.nobodyWatching')}</Badge>}
			</header>

			{d.wording.text && (
				<div className="flex flex-col gap-0.5">
					<p className="text-sm text-foreground">{d.wording.cause}</p>
					<p className="text-xs text-muted-foreground">{d.wording.changedBy}</p>
				</div>
			)}

			<dl className="divide-y divide-border">
				<Row
					label={t('home.why.row.startedBy')}
					value={`${initiatorLabel(d.initiator)}${d.startedBy.recorded ? `, ${when(d.startedBy.value.at)}` : ''}`}
				/>
				<Row
					label={t('home.why.row.agent')}
					value={linked(d.agent, (a) => a.name ?? notRecorded())}
				/>
				<Row
					label={t('home.why.row.session')}
					value={d.session.recorded ? t('home.why.recorded') : notRecorded()}
				/>
				<Row label={t('home.why.row.model')} value={modelText || notRecorded()} />
				<Row label={t('home.why.row.rule')} value={linked(d.rule, ruleText)} />
				<Row label={t('home.why.row.checks')} value={linked(d.check, (c) => checkText(c.result))} />
				<Row
					label={t('home.why.row.whoDecided')}
					value={linked(d.decidedBy, () => t('home.why.theGate'))}
				/>
				<Row label={t('home.why.row.checkerView')} value={linked(d.shadow, shadowText)} />
				<Row
					label={t('home.why.row.result')}
					value={linked(d.result, (r) => `${r.outcome}, ${doneText(r.done)}`)}
				/>
			</dl>

			{d.rowChanges.length > 0 && (
				<ul className="flex flex-col gap-1 text-sm text-foreground">
					{d.rowChanges.map((c) => (
						<li key={c.eventId}>
							{c.kind === 'dropped' ? t('home.why.ruleMovedDown') : t('home.why.rulePutBack')}:{' '}
							{c.detail}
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
	const { t } = useTranslation('leftovers')
	const query = useGateWhy(workspaceId, entityId)
	return (
		<QueryState
			query={query}
			errorTitle={t('home.why.loadFailed')}
			isEmpty={(chain) => chain.decisions.length === 0}
			empty={<EmptyState title={notRecorded()} description={t('home.why.noRecord')} />}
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
