import { LinkedText } from '@/components/chat/linked-text'
import { useActor } from '@/hooks/use-actors'
import type { MessageQuestion } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import type { QuestionAnswer } from '@/lib/question-answers'
import { splitQuestionText } from '@/lib/question-text-split'
import { uiLocale } from '@/lib/ui-language'
import { Check, X } from 'lucide-react'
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
 */
export function AnsweredQuestionRow({
	question,
	answer,
}: {
	question: MessageQuestion
	answer: QuestionAnswer
}) {
	const { t } = useTranslation('chats')
	const [open, setOpen] = useState(false)
	const detailId = useId()
	const selfId = getStoredActor()?.id
	const { data: answeredBy } = useActor(answer.actorId ?? '')
	const picked = answer.picks.flatMap((p) => p.selected)
	const dismissed = picked.length > 0 && picked.every((label) => label === DISMISSED)
	const typed = answer.picks.length === 0 ? answer.text : null
	const when = answeredTime(answer.createdAt)
	const youAnswered = answer.actorId !== null && answer.actorId === selfId
	const who = youAnswered
		? t('answeredQuestionRow.you')
		: (answeredBy?.name ?? answer.actorName ?? t('answeredQuestionRow.someone'))
	const asked = question.questions.map((q) => splitQuestionText(q.question).lead).join(' ')
	const hasOptions =
		!dismissed && typed === null && question.questions.some((q) => q.options.length)
	const answerLabel = dismissed
		? t('answeredQuestionRow.dismissed')
		: typed !== null
			? `“${typed}”`
			: picked.join(', ')
	const spoken = dismissed
		? t('answeredQuestionRow.questionDismissed', { question: asked })
		: t('answeredQuestionRow.answeredSpoken', { question: asked, answer: answerLabel })

	const face = (
		<>
			{dismissed ? (
				<X size={13} aria-hidden className="shrink-0 text-muted-foreground" />
			) : (
				<Check size={13} aria-hidden className="shrink-0 text-muted-foreground" />
			)}
			<span className="min-w-0 flex-1 truncate text-muted-foreground max-sm:line-clamp-2 max-sm:whitespace-normal">
				{asked}
			</span>
			<span
				className={cn(
					'max-w-[55%] shrink-0 truncate font-semibold',
					dismissed ? 'text-muted-foreground' : 'text-foreground',
					typed !== null && 'font-normal italic',
				)}
			>
				{answerLabel}
			</span>
			{when ? (
				<span className="shrink-0 text-[11px] text-muted-foreground">
					{youAnswered ? null : `${who} · `}
					{when}
				</span>
			) : null}
		</>
	)
	const shell =
		'flex min-h-9 w-full items-center gap-2 rounded-[10px] border border-border bg-surface-sunken px-3 py-1.5 text-left text-[12.5px] max-sm:min-h-11'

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
						const chosen = answer.picks.find((p) => p.header === q.header)?.selected ?? []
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
												<span className="min-w-0 break-words">{option.label}</span>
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
					{when ? (
						<p className="text-[11px] text-muted-foreground">
							{t('answeredQuestionRow.answeredByAt', { who, when })}
						</p>
					) : null}
				</div>
			) : null}
		</div>
	)
}
