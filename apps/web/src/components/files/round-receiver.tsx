import {
	MentionPicker,
	type MentionPickerActor,
	buildMentionSections,
	detectMentionTrigger,
	reduceMentionPickerKey,
} from '@/components/chat/mention-picker'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useActors } from '@/hooks/use-actors'
import { useConversationsInfinite } from '@/hooks/use-conversations'
import { getStoredActor } from '@/lib/auth'
import type { AttachingObject } from '@/lib/viewer-provenance'
import { Search } from 'lucide-react'
import { type ChangeEvent, type KeyboardEvent, useMemo, useRef, useState } from 'react'

// Who receives a review round, and how the reviewer changes it.
//
// The To row sits above Send: the default receiver as a chip (avatar and name) and a Change action
// that opens the existing agent picker. Typing @ in the comment box opens the same picker. Both end
// in one choice, `ReceiverAgent`, which the route sends with the round. An agent picked this way
// needs no bet, task, flow or chat for the round to land.

export interface ReceiverAgent {
	id: string
	name: string
	type: string
}

/** The agents of the workspace the round can be addressed to, and the people in the file's chat. */
function usePickerPool(workspaceId: string, chatId: string | null) {
	const { data: actors } = useActors(workspaceId, { enabled: true })
	const { data: pages } = useConversationsInfinite(workspaceId)
	const pool = useMemo<MentionPickerActor[]>(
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
	const conversations = useMemo(() => pages?.pages.flatMap((p) => p.conversations) ?? [], [pages])
	const participantIds = useMemo(() => {
		const chat = chatId ? conversations.find((c) => c.id === chatId) : undefined
		return (chat?.participants ?? []).map((p) => p.actorId)
	}, [conversations, chatId])
	return { pool, conversations, participantIds }
}

/** The rows the picker shows for a query, in order, so the keys can move through them. */
function useRows(
	pool: MentionPickerActor[],
	conversations: ReturnType<typeof usePickerPool>['conversations'],
	participantIds: string[],
	query: string,
	selfActorId: string | null,
) {
	return useMemo(
		() =>
			buildMentionSections({
				actors: pool,
				conversations,
				conversationParticipantIds: participantIds,
				query,
				selfActorId,
			}).flatMap((s) => s.rows),
		[pool, conversations, participantIds, query, selfActorId],
	)
}

/** The chat a file was made in, when it has one: its people head the picker's first group. */
export function chatReceiverId(receivers: AttachingObject[] | undefined): string | null {
	return receivers?.find((r) => r.kind === 'chat')?.id ?? null
}

export function RoundToRow({
	workspaceId,
	defaultReceiver,
	defaultReceiverName,
	chatId,
	picked,
	onPick,
	disabled,
}: {
	workspaceId: string
	/** Who gets the round when nobody is picked: the attached item, flow or chat's receiver. */
	defaultReceiver: { id: string | null; name: string | null; type: string | null } | null
	defaultReceiverName: string | null
	chatId: string | null
	picked: ReceiverAgent | null
	onPick: (agent: ReceiverAgent | null) => void
	disabled?: boolean
}) {
	const selfActorId = getStoredActor()?.id ?? null
	const { pool, conversations, participantIds } = usePickerPool(workspaceId, chatId)
	const [open, setOpen] = useState(false)
	const [query, setQuery] = useState('')
	const [highlight, setHighlight] = useState(0)
	const rows = useRows(pool, conversations, participantIds, query, selfActorId)

	const shown = picked
		? { id: picked.id, name: picked.name, type: picked.type }
		: defaultReceiverName
			? {
					id: defaultReceiver?.id ?? null,
					name: defaultReceiverName,
					type: defaultReceiver?.type ?? 'agent',
				}
			: null

	const close = (next: boolean) => {
		setOpen(next)
		if (!next) setQuery('')
	}
	const choose = (actor: MentionPickerActor) => {
		onPick({ id: actor.id, name: actor.name, type: actor.type })
		close(false)
	}
	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		const result = reduceMentionPickerKey(e, { flatCount: rows.length, highlightIndex: highlight })
		if (!result.handled) return
		if (result.preventDefault) e.preventDefault()
		const action = result.action
		if (action?.type === 'move') setHighlight(action.nextIndex)
		if (action?.type === 'commit' && rows[action.index]) choose(rows[action.index])
		if (action?.type === 'close') close(false)
	}

	return (
		<div className="relative flex items-center gap-2 text-xs" data-testid="panel-to-row">
			<span className="shrink-0 text-muted-foreground">To</span>
			<div className="min-w-0 flex-1">
				{shown ? (
					<span
						className="inline-flex max-w-full items-center gap-1.5 rounded-full border bg-muted/40 py-0.5 pr-2.5 pl-0.5"
						data-testid="panel-to-chip"
					>
						{shown.id ? (
							<ActorAvatar
								id={shown.id}
								name={shown.name}
								type={shown.type ?? 'agent'}
								size="sm"
								className="shrink-0"
							/>
						) : null}
						<span className="truncate font-medium text-foreground">{shown.name}</span>
					</span>
				) : (
					<span className="text-muted-foreground" data-testid="panel-to-empty">
						Choose who to send to
					</span>
				)}
			</div>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="h-7 shrink-0 px-2 text-xs max-md:h-11"
				disabled={disabled}
				onClick={() => close(!open)}
				aria-haspopup="listbox"
				aria-expanded={open}
				data-testid="panel-to-change"
			>
				{shown ? 'Change' : 'Choose'}
			</Button>
			<MentionPicker
				open={open}
				onOpenChange={close}
				actors={pool}
				conversationParticipantIds={participantIds}
				query={query}
				workspaceId={workspaceId}
				selfActorId={selfActorId}
				onSelect={choose}
				highlightIndex={highlight}
				onHighlightChange={setHighlight}
				anchor={<span aria-hidden className="pointer-events-none absolute inset-0" />}
				header={
					<label className="flex items-center gap-2 border-b px-3 py-2 max-md:border-0 max-md:px-1">
						<Search size={14} aria-hidden className="shrink-0 text-muted-foreground" />
						<input
							// biome-ignore lint/a11y/noAutofocus: the picker opens to be typed into.
							autoFocus
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							onKeyDown={onKeyDown}
							placeholder="Search agents"
							aria-label="Search agents"
							className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground max-md:min-h-11"
						/>
					</label>
				}
			/>
		</div>
	)
}

/**
 * The comment box of a draft. Typing @ at the start of a word opens the same agent picker as the To
 * row; choosing an agent writes its name into the comment and makes it the receiver. Nobody has to
 * know about @ for the To row to work.
 */
export function RoundCommentBox({
	workspaceId,
	chatId,
	value,
	onChange,
	onPickAgent,
	placeholder,
	className,
}: {
	workspaceId: string
	chatId: string | null
	value: string
	onChange: (next: string) => void
	onPickAgent: (agent: ReceiverAgent) => void
	placeholder: string
	className?: string
}) {
	const selfActorId = getStoredActor()?.id ?? null
	const { pool, conversations, participantIds } = usePickerPool(workspaceId, chatId)
	const ref = useRef<HTMLTextAreaElement | null>(null)
	const [trigger, setTrigger] = useState<{ atPos: number; query: string } | null>(null)
	const [highlight, setHighlight] = useState(0)
	const rows = useRows(pool, conversations, participantIds, trigger?.query ?? '', selfActorId)

	const sync = (text: string, caret: number) => setTrigger(detectMentionTrigger(text, caret))

	const choose = (actor: MentionPickerActor) => {
		if (!trigger) return
		const caret = ref.current?.selectionStart ?? value.length
		const before = value.slice(0, trigger.atPos)
		const after = value.slice(caret)
		const inserted = `@${actor.name} `
		onChange(`${before}${inserted}${after}`)
		onPickAgent({ id: actor.id, name: actor.name, type: actor.type })
		setTrigger(null)
		const next = before.length + inserted.length
		requestAnimationFrame(() => {
			ref.current?.focus()
			ref.current?.setSelectionRange(next, next)
		})
	}

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (!trigger) return
		const result = reduceMentionPickerKey(e, { flatCount: rows.length, highlightIndex: highlight })
		if (!result.handled) return
		if (result.preventDefault) e.preventDefault()
		const action = result.action
		if (action?.type === 'move') setHighlight(action.nextIndex)
		if (action?.type === 'commit' && rows[action.index]) choose(rows[action.index])
		if (action?.type === 'close') setTrigger(null)
	}

	return (
		<div className="relative">
			<Textarea
				ref={ref}
				value={value}
				onChange={(e: ChangeEvent<HTMLTextAreaElement>) => {
					onChange(e.target.value)
					sync(e.target.value, e.target.selectionStart ?? e.target.value.length)
				}}
				onKeyDown={onKeyDown}
				onClick={(e) => sync(value, e.currentTarget.selectionStart ?? value.length)}
				placeholder={placeholder}
				className={className}
			/>
			<MentionPicker
				open={trigger !== null}
				onOpenChange={(next) => {
					if (!next) setTrigger(null)
				}}
				actors={pool}
				conversationParticipantIds={participantIds}
				query={trigger?.query ?? ''}
				workspaceId={workspaceId}
				selfActorId={selfActorId}
				onSelect={choose}
				highlightIndex={highlight}
				onHighlightChange={setHighlight}
				anchor={
					<span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-0" />
				}
			/>
		</div>
	)
}
