import { LinkedText } from '@/components/chat/linked-text'
import { RecommendedTag } from '@/components/chat/recommended-tag'
import { useActor } from '@/hooks/use-actors'
import type { MessageQuestion } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import type { QuestionAnswer } from '@/lib/question-answers'
import { splitQuestionText } from '@/lib/question-text-split'
import { splitRecommended } from '@/lib/recommended-option'
import { uiLocale } from '@/lib/ui-language'
import { Check, Info, Minus, X } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

const DISMISSED = 'Dismissed'

/** Clock time today, "22 Nov, 14:03" on any other day. */
export function answeredTime(iso: string | null, now: Date = new Date()): string | null {
	if (!iso) return null
	const date = new Date(iso)
	if (Number.isNaN(date.getTime())) return null
	const clock = date.toLocaleTimeString(uiLocale(), {
		hour: '2-digit',
		minute: '2-digit',
		hour12: false,
	})
	if (date.toDateString() === now.toDateString()) return clock
	const day = date.toLocaleDateString(uiLocale(), { day: 'numeric', month: 'short' })
	return `${day}, ${clock}`
}

/**
 * An answered question as one row, where the card was: a check, the question (muted), what was
 * answered (a chip) and when. Never an empty message: the row is the card's whole content. When
 * the card had options the row is a button that opens the question's text, every option with the
 * chosen one ticked, and who answered. A typed reply or a dismissal has nothing to open, so its
 * row is plain text and not focusable.
 *
 * A card that is closed with no answer at all (the agent stopped waiting) is the same row with
 * `answer` null: "No longer needed", muted. `refused` is set when a tap on Send answer was refused
 * because the card was already closed: the row then carries one quiet line saying the pick was not
 * sent, and no error.
 */
export function AnsweredQuestionRow({
	question,
	answer,
	refused = false,
}: {
	question: MessageQuestion
	answer: QuestionAnswer | null
	refused?: boolean
}) {
	const { t } = useTranslation('chats')
	const [open, setOpen] = useState(false)
	const detailId = useId()
	const selfId = getStoredActor()?.id
	const { data: answeredBy } = useActor(answer?.actorId ?? '')
	const noAnswer = answer === null
	const picked = answer?.picks.flatMap((p) => p.selected) ?? []
	const dismissed = picked.length > 0 && picked.every((label) => label === DISMISSED)
	const typed = answer && answer.picks.length === 0 ? answer.text : null
	// The server stores no closing time for a card nobody answered, so a void row shows none.
	const when = answer ? answeredTime(answer.createdAt) : null
	const youAnswered = !!answer && answer.actorId != null && answer.actorId === selfId
	const knownWho = answeredBy?.name ?? answer?.actorName ?? null
	const who = youAnswered
		? t('answeredQuestionRow.you')
		: (knownWho ?? t('answeredQuestionRow.someone'))
	const asked = question.questions.map((q) => splitQuestionText(q.question).lead).join(' ')
	const hasOptions =
		!dismissed && typed === null && question.questions.some((q) => q.options.length)
	const noLongerNeeded = t('answeredQuestionRow.noLongerNeeded')
	const answerLabel = noAnswer
		? noLongerNeeded
		: dismissed
			? t('answeredQuestionRow.dismissed')
			: typed !== null
				? `“${typed}”`
				: picked.map((label) => splitRecommended({ label }).text).join(', ')
	const spoken = noAnswer
		? t('leftovers:mergechat.noLongerNeededSpoken', { question: asked })
		: dismissed
			? t('answeredQuestionRow.questionDismissed', { question: asked })
			: t('answeredQuestionRow.answeredSpoken', { question: asked, answer: answerLabel })
	// Only after a refused tap, on this screen: nobody needs to act, so it is not a warning.
	const note = !refused
		? null
		: noAnswer
			? t('leftovers:mergechat.refusedNoAnswer', { label: noLongerNeeded })
			: youAnswered
				? t('leftovers:mergechat.refusedYou')
				: t('leftovers:mergechat.refusedOther', { who })

	const face = (
		<>
			{noAnswer ? (
				<Minus size={13} aria-hidden className="shrink-0 text-muted-foreground" />
			) : dismissed ? (
				<X size={13} aria-hidden className="shrink-0 text-muted-foreground" />
			) : (
				<Check size={13} aria-hidden className="shrink-0 text-muted-foreground" />
			)}
			<span className="min-w-0 truncate text-muted-foreground max-sm:col-span-2 max-sm:line-clamp-2 max-sm:whitespace-normal">
				{asked}
			</span>
			<span
				className={cn(
					'min-w-0 max-w-[55%] truncate font-semibold max-sm:col-start-2 max-sm:row-start-2 max-sm:max-w-full',
					dismissed || noAnswer ? 'text-muted-foreground' : 'text-foreground',
					typed !== null && 'font-normal italic',
				)}
			>
				{answerLabel}
			</span>
			{when ? (
				<span className="shrink-0 text-[11px] text-muted-foreground max-sm:col-start-3 max-sm:row-start-2">
					{youAnswered ? null : `${who} · `}
					{when}
				</span>
			) : null}
		</>
	)
	const shell =
		'grid min-h-9 w-full grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 rounded-[10px] border border-border bg-surface-sunken px-3 py-1.5 text-left text-[12.5px] max-sm:min-h-11 max-sm:grid-cols-[auto_minmax(0,1fr)_auto] max-sm:gap-y-0.5'

	return (
		<div className="mt-1 min-w-0 md:max-w-[660px]" data-testid="answered-question-row">
			{hasOptions ? (
				<button
					type="button"
					aria-expanded={open}
					aria-controls={detailId}
					aria-label={spoken}
					onClick={() => setOpen((value) => !value)}
					className={cn(
						shell,
						'cursor-pointer transition-colors duration-180 ease-standard hover:border-border-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
					)}
				>
					{face}
				</button>
			) : (
				<div role="img" aria-label={spoken} className={shell}>
					{face}
				</div>
			)}
			{open && hasOptions ? (
				<div
					id={detailId}
					className="mt-1 flex flex-col gap-2 rounded-[10px] border border-border-subtle px-3 py-2 text-[12.5px]"
				>
					{question.questions.map((q, index) => {
						const chosen = answer?.picks.find((p) => p.header === q.header)?.selected ?? []
						return (
							// biome-ignore lint/suspicious/noArrayIndexKey: headers are not unique
							<div key={index} className="flex flex-col gap-1">
								{/* Text carrying a link is shown in full, so the link is never cut off. */}
								<p
									className={cn(
										'whitespace-pre-wrap break-words text-foreground',
										!/https?:\/\//.test(q.question) && 'line-clamp-3',
									)}
								>
									<LinkedText text={q.question} />
								</p>
								<ul className="flex list-none flex-col gap-0.5 p-0">
									{q.options.map((option) => {
										const isChosen = chosen.includes(option.label)
										const shown = splitRecommended(option)
										return (
											<li
												key={option.label}
												className={cn(
													'flex items-center gap-1.5',
													isChosen ? 'font-semibold text-foreground' : 'text-muted-foreground/70',
												)}
											>
												{isChosen ? (
													<Check size={12} aria-hidden className="shrink-0" />
												) : (
													<span aria-hidden className="size-3 shrink-0" />
												)}
												<span className="min-w-0 break-words">{shown.text}</span>
												{shown.recommended ? <RecommendedTag className="ml-0 opacity-85" /> : null}
												{isChosen ? (
													<span className="sr-only">{t('answeredQuestionRow.yourChoice')}</span>
												) : null}
											</li>
										)
									})}
								</ul>
							</div>
						)
					})}
					{noAnswer ? (
						<p className="text-[11px] text-muted-foreground">
							{when
								? t('leftovers:mergechat.closedAt', { when })
								: t('leftovers:mergechat.agentNoLongerNeeds')}
						</p>
					) : when ? (
						<p className="text-[11px] text-muted-foreground">
							{t('answeredQuestionRow.answeredByAt', { who, when })}
						</p>
					) : null}
				</div>
			) : null}
			{note ? (
				<output className="mt-1 flex items-center gap-1.5 px-1 text-[11.5px] text-muted-foreground">
					<Info size={12} aria-hidden className="shrink-0" />
					{note}
				</output>
			) : null}
		</div>
	)
}
