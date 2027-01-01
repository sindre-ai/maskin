import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { useCanWrite } from '@/hooks/use-can-write'
import { emailAnswerHint } from '@/lib/analytics'
import i18n from '@/lib/i18n'
import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * One option of an agent's decision, as the reader taps it.
 *
 * Structurally identical to `CardAction` in `@/lib/foryou-card-kind`, restated
 * here so this component does not depend on the For You feed's item shape — the
 * object timeline renders the same options straight off a comment's `decision`
 * block, with no `UnreadItem` in sight.
 */
export interface DecisionOption {
	/** Stable id, emitted as `action_id` on `foryou_card_action`. */
	id: string
	label: string
	consequences: readonly string[]
	recommended?: boolean
}

/** "Suggested: Ship. Goes out tonight. No rollback." — the agent's reasons, kept to two. */
export function suggestedLine(options: readonly DecisionOption[]): string | null {
	const option = options.find((candidate) => candidate.recommended)
	if (!option) return null
	const reasons = option.consequences.slice(0, 2).map((line) => {
		const trimmed = line.trim()
		return trimmed.endsWith('.') ? trimmed : `${trimmed}.`
	})
	return [
		i18n.t('shared.decision.suggested', { ns: 'leftovers', label: option.label }),
		...reasons,
	].join(' ')
}

/**
 * The answers to an ask, drawn the way the iOS card draws them (mockup v6): the
 * recommended option is one full-width dark bar with a small "Recommended" tag,
 * the rest share one quiet row beneath, and what the agent expects to happen
 * is one line of small print instead of a box of bullets per option.
 *
 * Shared by the For You card and the object timeline. An ask that renders one
 * way in the feed and another way on the object it was posted to is two asks as
 * far as the reader is concerned, so both surfaces draw it from here.
 */
export function DecisionOptions({
	options,
	pendingId,
	onChoose,
	variant = 'card',
	defaultLine = null,
	hideTagWhenAlone = false,
	disabledIds,
}: {
	/** `row` is the For You feed: no "Suggested" line, the recommended option's first consequence sits under its bar. */
	variant?: 'card' | 'row'
	options: readonly DecisionOption[]
	/** The option being posted. Every button is held until it settles, so the question cannot be answered twice. */
	pendingId: string | null
	onChoose: (option: DecisionOption) => void
	/** What happens if nobody answers, when the card names a default (see `defaultOnSilenceLine`). */
	defaultLine?: string | null
	/** A lone option has nothing to be recommended over, so its "Recommended" tag is left off. */
	hideTagWhenAlone?: boolean
	/** Options that cannot be taken right now (a post over its limit cannot be approved). */
	disabledIds?: readonly string[]
}) {
	const { t } = useTranslation('leftovers')
	// Answering posts a comment, which a viewer cannot do.
	const canWrite = useCanWrite()
	// A lone option is the bar, recommended or not, when the caller drops the tag for it.
	const alone = hideTagWhenAlone && options.length === 1
	const primary = alone ? options : options.filter((option) => option.recommended)
	const others = alone ? [] : options.filter((option) => !option.recommended)
	const line = variant === 'card' ? suggestedLine(options) : null
	const label = (option: DecisionOption) =>
		pendingId === option.id ? `${option.label}…` : option.label
	// A button in the daily mail names the answer it stands for. The card marks it and nothing more:
	// the person taps it to confirm, so nothing is ever answered from the mail alone.
	const hintId = emailAnswerHint()
	const hinted = options.find((option) => option.id === hintId)
	const hintRing = (option: DecisionOption) =>
		hinted?.id === option.id ? ' ring-2 ring-primary ring-offset-2' : ''

	return (
		<ViewerTooltip className="flex flex-col gap-2">
			<div className="flex flex-col gap-2">
				{primary.map((option) => (
					<Fragment key={option.id}>
						<Button
							type="button"
							data-action-id={option.id}
							data-from-email={hinted?.id === option.id ? 'true' : undefined}
							disabled={
								pendingId !== null || !canWrite || Boolean(disabledIds?.includes(option.id))
							}
							onClick={() => onChoose(option)}
							className={`h-auto min-h-12 w-full justify-between whitespace-normal rounded-xl px-4 py-3 text-left text-[14px] font-bold${hintRing(option)}`}
						>
							<span className="min-w-0">{label(option)}</span>
							{/* Out of the accessible name on purpose: the button is its label. */}
							{!alone && (
								<span aria-hidden className="shrink-0 text-[11px] font-semibold opacity-70">
									{t('shared.decision.recommended')}
								</span>
							)}
						</Button>
						{variant === 'row' && option.consequences[0] && (
							<p className="text-[13px] leading-[1.45] text-muted-foreground">
								{option.consequences[0]}
							</p>
						)}
					</Fragment>
				))}
				{others.length > 0 && (
					<div className="flex flex-wrap gap-2">
						{others.map((option) => (
							<Button
								key={option.id}
								type="button"
								variant="secondary"
								data-action-id={option.id}
								data-from-email={hinted?.id === option.id ? 'true' : undefined}
								disabled={
									pendingId !== null || !canWrite || Boolean(disabledIds?.includes(option.id))
								}
								onClick={() => onChoose(option)}
								className={`h-auto min-h-11 min-w-[8rem] flex-1 whitespace-normal rounded-xl px-3 py-2.5 text-center text-[13px] font-semibold${hintRing(option)}`}
							>
								{label(option)}
							</Button>
						))}
					</div>
				)}
				{hinted && (
					<p
						data-testid="decision-email-hint"
						className="text-[12px] leading-[1.45] text-muted-foreground"
					>
						You picked “{hinted.label}” in your email. Tap it to confirm.
					</p>
				)}
				{line && <p className="text-[12px] leading-[1.45] text-muted-foreground">{line}</p>}
				{defaultLine && (
					<p
						data-testid="decision-default-line"
						className="text-[12px] leading-[1.45] text-muted-foreground"
					>
						{defaultLine}
					</p>
				)}
			</div>
		</ViewerTooltip>
	)
}
