import {
	MentionPicker,
	type MentionPickerActor,
	buildMentionSections,
	detectMentionTrigger,
	reduceMentionPickerKey,
} from '@/components/chat/mention-picker'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useActors } from '@/hooks/use-actors'
import { useConversationsInfinite } from '@/hooks/use-conversations'
import type { PickedAgent } from '@/lib/viewer-provenance'
import {
	type ChangeEvent,
	type ComponentProps,
	type KeyboardEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'

// The agents a review round can be sent to. The picker lists agents only: a round is work for an
// agent to do, and people already see it on the item.
function useAgentPool(workspaceId: string, enabled: boolean): MentionPickerActor[] {
	const { data: actors } = useActors(workspaceId, { enabled })
	return useMemo(
		() =>
			(actors ?? [])
				.filter((a) => a.type === 'agent')
				.map((a) => ({
					id: a.id,
					name: a.name,
					type: a.type,
					description: a.description,
					email: a.email,
				})),
		[actors],
	)
}

// The rows the picker shows for a query, in the order Enter and the arrow keys walk them. Built the
// same way as the picker builds its own, so the highlighted row is the one Enter takes.
function usePickerRows(
	pool: MentionPickerActor[],
	conversationParticipantIds: string[],
	query: string,
	selfActorId: string | null,
	workspaceId: string,
	enabled: boolean,
) {
	const { data: conversationPages } = useConversationsInfinite(workspaceId, undefined, { enabled })
	const conversations = useMemo(
		() => conversationPages?.pages.flatMap((p) => p.conversations) ?? [],
		[conversationPages],
	)
	return useMemo(
		() =>
			buildMentionSections({
				actors: pool,
				conversations,
				conversationParticipantIds,
				query,
				selfActorId,
			}).flatMap((s) => s.rows),
		[pool, conversations, conversationParticipantIds, query, selfActorId],
	)
}

/**
 * The To row above Send: who gets the round, as a chip with the avatar and name, and Change to
 * pick any agent by name. It reuses the chat's MentionPicker, with a search box on top.
 */
export function ToRow({
	workspaceId,
	selfActorId,
	receiver,
	conversationParticipantIds,
	onPick,
	disabled,
}: {
	workspaceId: string
	selfActorId: string | null
	// Who gets the round now: the pick, else the default receiver. Null when there is neither.
	receiver: { id: string | null; name: string | null } | null
	// Who the file already involves (the drivers and the agent that wrote it): the picker's
	// "In this conversation" group.
	conversationParticipantIds: string[]
	onPick: (agent: PickedAgent) => void
	disabled?: boolean
}) {
	const [open, setOpen] = useState(false)
	const [query, setQuery] = useState('')
	const [highlight, setHighlight] = useState(0)
	const pool = useAgentPool(workspaceId, open)
	const rows = usePickerRows(
		pool,
		conversationParticipantIds,
		query,
		selfActorId,
		workspaceId,
		open,
	)
	const inputRef = useRef<HTMLInputElement>(null)

	// biome-ignore lint/correctness/useExhaustiveDependencies: the count and the query drive the reset.
	useEffect(() => {
		setHighlight(0)
	}, [rows.length, query])

	useEffect(() => {
		if (open) requestAnimationFrame(() => inputRef.current?.focus())
		else setQuery('')
	}, [open])

	const commit = useCallback(
		(agent: MentionPickerActor) => {
			onPick({ id: agent.id, name: agent.name, type: agent.type })
			setOpen(false)
		},
		[onPick],
	)

	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (e.nativeEvent.isComposing) return
		const result = reduceMentionPickerKey(
			{ key: e.key },
			{ flatCount: rows.length, highlightIndex: highlight },
		)
		if (!result.handled) return
		if (result.preventDefault) e.preventDefault()
		// Esc closes the picker only: the viewer must not also leave Review.
		e.stopPropagation()
		const action = result.action
		if (action?.type === 'move') setHighlight(action.nextIndex)
		else if (action?.type === 'commit') {
			const row = rows[action.index]
			if (row) commit(row)
		} else if (action?.type === 'close') setOpen(false)
	}

	return (
		<div className="relative flex items-center gap-2 text-xs" data-testid="panel-to-row">
			<span className="w-5 shrink-0 text-muted-foreground">To</span>
			<span
				className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-border bg-secondary py-0.5 pr-2.5 pl-0.5 text-foreground"
				data-testid="panel-to-chip"
			>
				{receiver?.id ? (
					<ActorAvatar id={receiver.id} name={receiver.name ?? ''} type="agent" size="sm" />
				) : null}
				<span className="min-w-0 truncate font-medium">
					{receiver?.name ?? 'Choose who to send to'}
				</span>
			</span>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="ml-auto h-7 px-2 text-xs max-md:h-11"
				disabled={disabled}
				aria-haspopup="listbox"
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
				data-testid="panel-to-change"
			>
				Change
			</Button>
			{open && (
				<MentionPicker
					open
					onOpenChange={setOpen}
					actors={pool}
					conversationParticipantIds={conversationParticipantIds}
					query={query}
					workspaceId={workspaceId}
					selfActorId={selfActorId}
					onSelect={commit}
					highlightIndex={highlight}
					onHighlightChange={setHighlight}
					anchor={<span aria-hidden className="pointer-events-none absolute inset-0" />}
					header={
						<div className="p-1">
							<Input
								ref={inputRef}
								value={query}
								onChange={(e) => setQuery(e.target.value)}
								onKeyDown={onKeyDown}
								placeholder="Search agents"
								aria-label="Search agents"
								className="h-8 text-xs max-md:h-11"
								data-testid="panel-to-search"
							/>
						</div>
					}
				/>
			)}
		</div>
	)
}

type MentionTextareaProps = Omit<ComponentProps<typeof Textarea>, 'value' | 'onChange'> & {
	value: string
	onValueChange: (value: string) => void
	workspaceId: string
	selfActorId: string | null
	conversationParticipantIds: string[]
	// Called when an agent is picked from the list that @ opens, so the To row follows it.
	onPickAgent: (agent: PickedAgent) => void
}

/**
 * The comment box. Typing @ at the start of a word opens the same agent picker as the To row;
 * picking an agent writes its name into the comment and makes it the receiver of the round. The To
 * row works without anyone knowing about @.
 */
export function MentionTextarea({
	value,
	onValueChange,
	workspaceId,
	selfActorId,
	conversationParticipantIds,
	onPickAgent,
	onKeyDown,
	...rest
}: MentionTextareaProps) {
	const [trigger, setTrigger] = useState<{ atPos: number; query: string } | null>(null)
	const [highlight, setHighlight] = useState(0)
	const ref = useRef<HTMLTextAreaElement>(null)
	const pool = useAgentPool(workspaceId, trigger !== null)
	const rows = usePickerRows(
		pool,
		conversationParticipantIds,
		trigger?.query ?? '',
		selfActorId,
		workspaceId,
		trigger !== null,
	)
	// biome-ignore lint/correctness/useExhaustiveDependencies: the count and the query drive the reset.
	useEffect(() => {
		setHighlight(0)
	}, [rows.length, trigger?.query])

	const commit = useCallback(
		(agent: MentionPickerActor) => {
			if (!trigger) return
			const before = value.slice(0, trigger.atPos)
			const after = value.slice(trigger.atPos + 1 + trigger.query.length)
			const inserted = `@${agent.name} `
			onValueChange(`${before}${inserted}${after.replace(/^ /, '')}`)
			onPickAgent({ id: agent.id, name: agent.name, type: agent.type })
			setTrigger(null)
			const caret = before.length + inserted.length
			requestAnimationFrame(() => {
				ref.current?.focus()
				ref.current?.setSelectionRange(caret, caret)
			})
		},
		[trigger, value, onValueChange, onPickAgent],
	)

	const onChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
		onValueChange(e.target.value)
		setTrigger(
			detectMentionTrigger(e.target.value, e.target.selectionStart ?? e.target.value.length),
		)
	}

	const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (trigger) {
			const result = reduceMentionPickerKey(
				{ key: e.key },
				{ flatCount: rows.length, highlightIndex: highlight },
			)
			if (result.handled) {
				if (result.preventDefault) e.preventDefault()
				// The first Esc only closes the picker.
				e.stopPropagation()
				const action = result.action
				if (action?.type === 'move') setHighlight(action.nextIndex)
				else if (action?.type === 'commit') {
					const row = rows[action.index]
					if (row) commit(row)
				} else if (action?.type === 'close') setTrigger(null)
				return
			}
		}
		onKeyDown?.(e)
	}

	return (
		<div className="relative">
			<Textarea {...rest} ref={ref} value={value} onChange={onChange} onKeyDown={handleKeyDown} />
			{trigger !== null && (
				<MentionPicker
					open
					onOpenChange={(next) => {
						if (!next) setTrigger(null)
					}}
					actors={pool}
					conversationParticipantIds={conversationParticipantIds}
					query={trigger?.query ?? ''}
					workspaceId={workspaceId}
					selfActorId={selfActorId}
					onSelect={commit}
					highlightIndex={highlight}
					onHighlightChange={setHighlight}
					anchor={<span aria-hidden className="pointer-events-none absolute inset-0" />}
				/>
			)}
		</div>
	)
}
