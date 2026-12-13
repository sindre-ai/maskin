import { RelativeTime } from '@/components/shared/relative-time'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useCanWrite } from '@/hooks/use-can-write'
import { useSendMessage } from '@/hooks/use-conversation'
import { useSendSessionInput } from '@/hooks/use-sessions'
import type { MessageQuestion, MessageQuestionAnswer, MessageQuestionItem } from '@/lib/api'
import { cn } from '@/lib/cn'
import type { QuestionAnswer } from '@/lib/question-answers'
import { QUESTION_DETAIL_LINES, splitQuestionText } from '@/lib/question-text-split'
import { Check, ChevronDown, X } from 'lucide-react'
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'

interface QuestionOptionsProps {
	conversationId: string
	workspaceId: string
	/** `messages.id` of the message carrying the question. */
	questionMessageId: number
	question: MessageQuestion
	/** A later message in the thread already answered this one. */
	answered: boolean
	/** What was answered, who answered and when. Keeps the card as a one-line summary once `answered`. */
	answer?: QuestionAnswer
	/** The thread the question sits in. The answer goes there too, and shows in the main chat as the question does. */
	threadRootId?: number | null
	/** Sits at the right end of the action row, beside "Send answer". */
	trailingAction?: React.ReactNode
}

/**
 * Renders an agent's AskUserQuestion as selectable options under its message.
 *
 * The headless CLI can't render that tool itself, so a PreToolUse hook posts
 * the questions here instead (docker/agent-base/hooks/ask-user-question.sh).
 * Answering posts an ordinary chat message — the conversation responder feeds
 * it to the waiting agent as its next turn, so nothing new is needed on the
 * delivery side.
 *
 * Once answered the options collapse to a read-only summary rather than
 * disappearing: the thread should still show what was asked and what was
 * picked when scrolled back through later.
 */
export function QuestionOptions({
	conversationId,
	workspaceId,
	questionMessageId,
	question,
	answered,
	answer,
	threadRootId,
	trailingAction,
}: QuestionOptionsProps) {
	// question index -> chosen labels. Deliberately NOT keyed by header: nothing
	// makes headers unique (the schema validates each one independently, and the
	// hook defaults every unheadered question to the literal "Question"), so two
	// colliding headers would share one state entry — one click selecting both
	// questions, and `allAnswered` passing on a single pick. The header is still
	// what goes back out in the answer payload; it is just not an identity.
	const [picked, setPicked] = useState<Record<number, string[]>>({})
	// Ties each option's reason to its button, so the name stays the label and the reason is read as a description.
	const descriptionId = useId()
	// Free-text reply, for when none of the options fit.
	const [typing, setTyping] = useState(false)
	const [typed, setTyped] = useState('')
	// Opening the box moves the cursor into it; closing it with Esc hands focus back to the button that opened it.
	const typeButtonRef = useRef<HTMLButtonElement>(null)
	const typedRef = useRef<HTMLTextAreaElement>(null)
	const returnFocus = useRef(false)
	const sendMessage = useSendMessage(conversationId, workspaceId)
	// A helper another agent started is not in this chat, so its answer goes to
	// the session itself, not to the chat's agents.
	const sendInput = useSendSessionInput(workspaceId)
	// An answer is a message to the agent, which a viewer cannot send.
	const canWrite = useCanWrite()
	const isPending = sendMessage.isPending || sendInput.isPending
	const isError = sendMessage.isError || sendInput.isError

	useEffect(() => {
		if (typing) {
			typedRef.current?.focus()
		} else if (returnFocus.current) {
			returnFocus.current = false
			typeButtonRef.current?.focus()
		}
	}, [typing])

	if (answered) return answer ? <AnsweredSummary question={question} answer={answer} /> : null

	const toggle = (q: MessageQuestionItem, index: number, label: string) => {
		setPicked((prev) => {
			const current = prev[index] ?? []
			if (!q.multi_select) return { ...prev, [index]: [label] }
			return {
				...prev,
				[index]: current.includes(label) ? current.filter((l) => l !== label) : [...current, label],
			}
		})
	}

	const answers = question.questions
		.map((q, i) => ({ header: q.header, selected: picked[i] ?? [] }))
		.filter((a) => a.selected.length > 0)
	const allAnswered = answers.length === question.questions.length

	const sendAnswer = (content: string, questionAnswer: MessageQuestionAnswer) => {
		if (question.reply_to_session) {
			sendInput.mutate({
				id: question.session_id,
				content,
				question_answer: questionAnswer,
				conversationId,
			})
			return
		}
		sendMessage.mutate({
			content,
			metadata: { question_answer: questionAnswer },
			...(threadRootId ? { thread_root_id: threadRootId, also_in_channel: true } : {}),
		})
	}

	const submitTyped = () => {
		const text = typed.trim()
		if (!text || isPending) return
		// The answer metadata only pairs the reply to its question and caps each pick
		// at 200 characters; the message content carries the full text.
		sendAnswer(text, {
			question_message_id: questionMessageId,
			answers: [
				{ header: question.questions[0]?.header ?? 'Question', selected: [text.slice(0, 200)] },
			],
		})
	}

	// Closing the card without answering. It goes the way an answer does, so the waiting agent or
	// helper session hears that no answer is coming, and it records every question's header so
	// every device sees the card gone. In the chat it is hidden, like a card button's nudge.
	const dismiss = () => {
		if (isPending) return
		const content =
			'I dismissed this question. No answer needed, carry on with your best judgement.'
		const questionAnswer: MessageQuestionAnswer = {
			question_message_id: questionMessageId,
			answers: question.questions.map((q) => ({ header: q.header, selected: ['Dismissed'] })),
		}
		if (question.reply_to_session) {
			sendInput.mutate({
				id: question.session_id,
				content,
				question_answer: questionAnswer,
				conversationId,
			})
			return
		}
		sendMessage.mutate({
			content,
			metadata: { hidden_from_chat: true, question_answer: questionAnswer },
			...(threadRootId ? { thread_root_id: threadRootId, also_in_channel: true } : {}),
		})
	}

	const submit = () => {
		if (!allAnswered || isPending) return
		// The content is what the agent actually reads, so it repeats the question
		// alongside the pick — the agent's next turn arrives without the chip UI's
		// context, and "API token" alone would be ambiguous across two questions.
		const content = question.questions
			.map((q, i) => `**${q.header}** — ${q.question}\n${(picked[i] ?? []).join(', ')}`)
			.join('\n\n')
		sendAnswer(content, { question_message_id: questionMessageId, answers })
	}

	return (
		<div className="mt-2 flex flex-col gap-3">
			{question.questions.map((q, index) => {
				const chosen = picked[index] ?? []
				const text = splitQuestionText(q.question)
				return (
					// Index as key for the same reason the state is index-keyed: headers
					// are not unique, and the list is a fixed snapshot from one immutable
					// message that never reorders.
					// biome-ignore lint/suspicious/noArrayIndexKey: headers are not unique
					<fieldset key={index} className="flex flex-col gap-1.5 border-0 p-0">
						<legend className="eyebrow">{q.header}</legend>
						<p className="text-[13.5px] leading-[1.5] text-foreground break-words">
							<LinkedText text={text.lead} />
						</p>
						{text.detail ? <CutText text={text.detail} lines={QUESTION_DETAIL_LINES} /> : null}
						<ViewerTooltip className="block">
							{/* Options that come with a reason are full-width rows (label, then the reason),
							    so the card says everything the agent wrote; plain options stay chips. */}
							<ul
								className={cn(
									'flex list-none gap-1.5 p-0',
									q.options.some((o) => o.description) ? 'flex-col' : 'flex-wrap',
								)}
							>
								{q.options.map((option, optionIndex) => {
									const isChosen = chosen.includes(option.label)
									const optionDescriptionId = `${descriptionId}-${index}-${optionIndex}`
									return (
										<li key={option.label}>
											<button
												type="button"
												aria-pressed={isChosen}
												aria-label={option.label}
												aria-describedby={option.description ? optionDescriptionId : undefined}
												disabled={!canWrite}
												onClick={() => toggle(q, index, option.label)}
												className={cn(
													'max-w-full rounded-[9px] border px-2.5 py-1.5 text-left text-[12.5px] transition-colors disabled:opacity-50',
													option.description ? 'flex w-full flex-col gap-0.5' : 'inline-flex',
													isChosen
														? 'border-primary bg-primary text-primary-foreground'
														: 'border-border bg-card text-foreground hover:border-primary',
												)}
											>
												<span className="flex min-w-0 items-center gap-1.5 font-semibold">
													{isChosen ? <Check size={12} aria-hidden /> : null}
													<span className={option.description ? undefined : 'truncate'}>
														{option.label}
													</span>
												</span>
												{option.description ? (
													<span
														id={optionDescriptionId}
														className={cn(
															'text-[11.5px] leading-[1.45]',
															isChosen ? 'text-primary-foreground/80' : 'text-muted-foreground',
														)}
													>
														{option.description}
													</span>
												) : null}
											</button>
										</li>
									)
								})}
							</ul>
						</ViewerTooltip>
						{q.multi_select ? (
							<p className="text-[10.5px] text-muted-foreground">Pick as many as apply</p>
						) : null}
					</fieldset>
				)
			})}
			<div className="flex flex-wrap items-center gap-2">
				<ViewerTooltip className="inline-flex items-center gap-2">
					<Button
						type="button"
						size="sm"
						onClick={submit}
						disabled={!allAnswered || isPending || !canWrite}
					>
						{isPending ? 'Sending…' : 'Send answer'}
					</Button>
					{/* Answering is optional — the agent is waiting on a turn, not blocked
					    on this widget, so typing a reply instead has to stay obviously
					    available rather than reading as a dead end. */}
					{typing ? null : (
						<Button
							ref={typeButtonRef}
							type="button"
							variant="ghost"
							size="sm"
							className="h-7 px-2 text-[11.5px] text-muted-foreground hover:text-foreground"
							onClick={() => setTyping(true)}
							disabled={!canWrite}
						>
							or type your reply
						</Button>
					)}
				</ViewerTooltip>
				<div className="ml-auto flex items-center gap-1">
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className="size-7 text-muted-foreground hover:text-foreground"
						aria-label="Dismiss question"
						onClick={dismiss}
						disabled={!canWrite || isPending}
					>
						<X size={14} aria-hidden />
					</Button>
					{/* Read-only (opens the thread), so it stays usable for viewers. */}
					{trailingAction}
				</div>
			</div>
			{typing ? (
				<div className="flex items-end gap-2">
					<Textarea
						ref={typedRef}
						value={typed}
						onChange={(e) => setTyped(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === 'Escape') {
								// Only close the box; the card or thread around it stays open.
								e.preventDefault()
								e.stopPropagation()
								returnFocus.current = true
								setTyping(false)
								return
							}
							if (e.key === 'Enter' && !e.shiftKey) {
								e.preventDefault()
								submitTyped()
							}
						}}
						placeholder="Type your reply…"
						rows={1}
						aria-label="Your reply"
						className="min-h-0 flex-1 resize-none"
					/>
					<Button
						type="button"
						size="sm"
						onClick={submitTyped}
						disabled={!typed.trim() || isPending}
					>
						Send
					</Button>
				</div>
			) : null}
			{isError ? (
				<p className="text-[10.5px] text-destructive">Couldn't send that. Try again.</p>
			) : null}
		</div>
	)
}

/**
 * One quiet row per answered question: what was asked and what was picked (or typed), then who
 * answered and when. A question the pick does not cover is left out, so a one-line reply to the
 * first question of several does not read as an answer to the rest.
 */
function AnsweredSummary({
	question,
	answer,
}: {
	question: MessageQuestion
	answer: QuestionAnswer
}) {
	const rows = question.questions
		.map((q, index) => {
			const picked = answer.picks.find((p) => p.header === q.header)?.selected ?? []
			const reply = picked.length > 0 ? picked.join(', ') : index === 0 ? answer.text : null
			return { q, reply }
		})
		.filter((r): r is { q: MessageQuestionItem; reply: string } => Boolean(r.reply))
	if (rows.length === 0) return null
	return (
		<div className="mt-1 flex flex-col gap-0.5 text-[12.5px] text-muted-foreground">
			{rows.map(({ q, reply }, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: headers are not unique
				<AnsweredRow key={index} question={q.question} reply={reply} />
			))}
			<p className="flex items-center gap-1 pl-[18px] text-[10.5px]">
				{answer.actorName ? <span>{answer.actorName}</span> : null}
				{answer.actorName && answer.createdAt ? <span aria-hidden>·</span> : null}
				<RelativeTime date={answer.createdAt} format="clock" />
			</p>
		</div>
	)
}

/**
 * One answered question: the question's first line and the pick. The text the question carried
 * (a sign-in link, a draft) stays one tap away behind Show details, closed by default, so
 * answering never makes it unreachable.
 */
function AnsweredRow({ question, reply }: { question: string; reply: string }) {
	const [open, setOpen] = useState(false)
	const detailId = useId()
	const text = splitQuestionText(question)
	return (
		<>
			<p className="flex items-baseline gap-1.5">
				<Check size={12} aria-hidden className="shrink-0 translate-y-[1px]" />
				<span className="min-w-0 break-words">
					<LinkedText text={text.lead} />{' '}
					<span className="font-semibold text-foreground">{reply}</span>
				</span>
			</p>
			{text.detail ? (
				<div className="flex flex-col items-start pl-[18px]">
					<Button
						type="button"
						variant="link"
						size="sm"
						className="h-auto gap-1 px-0 py-0.5 text-xs"
						aria-expanded={open}
						aria-controls={detailId}
						onClick={() => setOpen((v) => !v)}
					>
						{open ? 'Hide details' : 'Show details'}
						<ChevronDown
							size={12}
							aria-hidden
							className={cn('transition-transform', open && 'rotate-180')}
						/>
					</Button>
					{open ? (
						<p
							id={detailId}
							data-question-detail=""
							className="w-full whitespace-pre-wrap break-words text-[12.5px] leading-[1.5] text-foreground"
						>
							<LinkedText text={text.detail} />
						</p>
					) : null}
				</div>
			) : null}
		</>
	)
}

const URL_PATTERN = /https?:\/\/[^\s<>"]+/g

/** Splits a trailing run of sentence punctuation (and an unmatched closing bracket) off a found URL. */
function trimUrl(raw: string): { url: string; rest: string } {
	let url = raw
	while (url.length > 0) {
		const last = url[url.length - 1] as string
		const unmatchedBracket =
			(last === ')' && !url.includes('(')) ||
			(last === ']' && !url.includes('[')) ||
			(last === '}' && !url.includes('{'))
		if (!'.,;:!?\'"'.includes(last) && !unmatchedBracket) break
		url = url.slice(0, -1)
	}
	return { url, rest: raw.slice(url.length) }
}

/** Plain text with every http(s) address drawn as a link that opens in a new tab. */
function LinkedText({ text }: { text: string }) {
	const parts: React.ReactNode[] = []
	let last = 0
	for (const match of text.matchAll(URL_PATTERN)) {
		const { url, rest } = trimUrl(match[0])
		if (!url) continue
		const start = match.index ?? 0
		if (start > last) parts.push(text.slice(last, start))
		parts.push(
			<a
				key={start}
				href={url}
				target="_blank"
				rel="noopener noreferrer"
				className="break-all text-primary underline underline-offset-2 hover:opacity-80"
			>
				{url}
			</a>,
		)
		if (rest) parts.push(rest)
		last = start + match[0].length
	}
	if (last < text.length) parts.push(text.slice(last))
	return (
		<>
			{parts.map((part, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a fixed split of one string
				<Fragment key={i}>{part}</Fragment>
			))}
		</>
	)
}

/**
 * Running text cut after `lines` lines, with Show all / Show less when there is more. Text that
 * fits shows in full with no button. The cut is the browser's own clamp, and whether it cut
 * anything is read from the laid-out text, so no character count stands in for the layout.
 */
function CutText({ text, lines }: { text: string; lines: number }) {
	const [expanded, setExpanded] = useState(false)
	const [isCut, setIsCut] = useState(false)
	const ref = useRef<HTMLParagraphElement>(null)
	// A link must never sit behind Show all, so text carrying one is shown in full.
	const hasLink = /https?:\/\//.test(text)

	// Only measured while clamped, so once opened the button stays for Show less.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new text needs measuring again
	useLayoutEffect(() => {
		const el = ref.current
		if (expanded || hasLink || !el) return
		const measure = () => setIsCut(el.scrollHeight > el.clientHeight + 1)
		measure()
		if (typeof ResizeObserver === 'undefined') return
		const observer = new ResizeObserver(measure)
		observer.observe(el)
		return () => observer.disconnect()
	}, [expanded, hasLink, text])

	return (
		<div className="flex flex-col items-start">
			<p
				ref={ref}
				data-question-detail=""
				data-cut={!expanded && !hasLink}
				className="w-full whitespace-pre-wrap break-words text-[13px] leading-[1.5] text-foreground"
				style={
					expanded || hasLink
						? undefined
						: {
								display: '-webkit-box',
								WebkitBoxOrient: 'vertical',
								WebkitLineClamp: lines,
								overflow: 'hidden',
							}
				}
			>
				<LinkedText text={text} />
			</p>
			{isCut && !hasLink ? (
				<Button
					type="button"
					variant="link"
					size="sm"
					className="h-auto gap-1 px-0 py-1 text-xs"
					aria-expanded={expanded}
					onClick={() => setExpanded((open) => !open)}
				>
					{expanded ? 'Show less' : 'Show all'}
					<ChevronDown
						size={12}
						aria-hidden
						className={cn('transition-transform', expanded && 'rotate-180')}
					/>
				</Button>
			) : null}
		</div>
	)
}
