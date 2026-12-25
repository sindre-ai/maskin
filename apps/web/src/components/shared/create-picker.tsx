import { ActorAvatar } from '@/components/shared/actor-avatar'
import { TypeBadge } from '@/components/shared/type-badge'
import { Button } from '@/components/ui/button'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { useActors, useCreateActor, useDefaultChatAgent } from '@/hooks/use-actors'
import { useAvailableObjectTypes } from '@/hooks/use-available-object-types'
import { useCanWrite } from '@/hooks/use-can-write'
import { useCreateConversation } from '@/hooks/use-conversations'
import { useCreateObject } from '@/hooks/use-objects'
import { useCreateTrigger } from '@/hooks/use-triggers'
import { trackAgentCreated, trackObjectCreated } from '@/lib/analytics'
import { ApiError } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { TYPE_LABELS, getTypeColor } from '@/lib/constants'
import { useWorkspace } from '@/lib/workspace-context'
import { viewerReadOnlyMessage } from '@/lib/workspace-role'
import { deriveConversationTitle } from '@maskin/shared'
import { LOOP_STATUSES, type LoopStatus } from '@maskin/shared'
import { useNavigate } from '@tanstack/react-router'
import {
	ArrowRight,
	ArrowUp,
	Bot,
	Maximize2,
	MessageSquare,
	Minimize2,
	Plus,
	RefreshCw,
	X,
	Zap,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { toast } from 'sonner'

export type CreatableType = 'object' | 'agent' | 'trigger' | 'loop'

interface CreatePickerProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	/** Seeds the composer's type. Header opens with no defaultType; list pages
	 *  pass their own. The type is always clearable from the pill. */
	defaultType?: CreatableType
	/** When defaultType='object', seeds the object subtype from the active
	 *  type tab (e.g. 'bet', 'insight'). Omit to let the operator pick. */
	defaultObjectSubtype?: string
	/** Seeds the title/description input on open — the chat composer's `/`
	 *  picker threads the current query through here so the user doesn't
	 *  retype what they just typed. Fully editable once the picker is open;
	 *  clearing the field clears the seed too. */
	defaultText?: string
}

/** Entities the workspace creates directly from a name — no structuring
 *  involved, so they never route through an agent. `object` is deliberately
 *  absent: an object is created by an agent from a description (see
 *  `handleSubmit`), not by this form. */
type EntityKind = Exclude<CreatableType, 'object'>

const ENTITY_KINDS: {
	value: EntityKind
	labelKey: string
	descriptionKey: string
	icon: typeof Bot
}[] = [
	{
		value: 'loop',
		labelKey: 'shared.create.entity.loop.label',
		descriptionKey: 'shared.create.entity.loop.description',
		icon: RefreshCw,
	},
	{
		value: 'agent',
		labelKey: 'shared.create.entity.agent.label',
		descriptionKey: 'shared.create.entity.agent.description',
		icon: Bot,
	},
	{
		value: 'trigger',
		labelKey: 'shared.create.entity.trigger.label',
		descriptionKey: 'shared.create.entity.trigger.description',
		icon: Zap,
	},
]

// Type copy for the three built-in object types (mockup NEWKINDS). Module and
// custom types deliberately have no entry — we describe a type only when the
// product actually defines it, and fall back to the bare label otherwise.
const OBJECT_TYPE_DESCRIPTION: Record<string, string> = {
	insight: 'shared.create.typeDescription.insight',
	bet: 'shared.create.typeDescription.bet',
	task: 'shared.create.typeDescription.task',
}

const OBJECT_TYPE_PLACEHOLDER: Record<string, string> = {
	insight: 'shared.create.typePlaceholder.insight',
	bet: 'shared.create.typePlaceholder.bet',
	task: 'shared.create.typePlaceholder.task',
}

// The 5px spine is a text-free indicator, so it needs a saturated fill that
// survives both themes — the `-text` tokens are (#4338ca / #a5b4fc etc.), the
// `-bg` tokens are pale tints. Never `bg-accent` here: see
// `.claude/rules/known-pitfalls.md`.
const SPINE_CLASS: Record<string, string> = {
	insight: 'bg-type-insight-text',
	bet: 'bg-type-bet-text',
	task: 'bg-type-task-text',
}

interface AgentOption {
	id: string
	name: string
}

function article(word: string): string {
	return /^[aeiou]/i.test(word) ? 'an' : 'a'
}

function titleCase(value: string): string {
	return value.charAt(0).toUpperCase() + value.slice(1)
}

export function CreatePicker({
	open,
	onOpenChange,
	defaultType,
	defaultObjectSubtype,
	defaultText,
}: CreatePickerProps) {
	const { t: tr } = useTranslation('leftovers')
	const { workspaceId, workspace } = useWorkspace()
	const navigate = useNavigate()
	const createObject = useCreateObject(workspaceId)
	const createActor = useCreateActor(workspaceId)
	const createTrigger = useCreateTrigger(workspaceId)
	const createConversation = useCreateConversation(workspaceId)
	const objectTypes = useAvailableObjectTypes()
	const defaultAgent = useDefaultChatAgent()
	const { data: actors } = useActors(workspaceId, { enabled: open })

	const typeGroupId = useId()
	const commandListId = useId()

	// The picker is reachable from the New menu, the command palette, list empty
	// states and the create shortcut. A viewer creates nothing, so every one of
	// those doors closes here and says why, instead of each caller checking.
	const canWrite = useCanWrite()
	useEffect(() => {
		if (!open || canWrite) return
		toast.info(viewerReadOnlyMessage(), { id: 'viewer-read-only' })
		onOpenChange(false)
	}, [open, canWrite, onOpenChange])

	// `entityKind` is set only for loop/agent/trigger; `objectType` only for an
	// object subtype. Both null = the conversation branch.
	const [entityKind, setEntityKind] = useState<EntityKind | null>(null)
	const [objectType, setObjectType] = useState<string | null>(null)
	const [text, setText] = useState('')
	const [agentId, setAgentId] = useState<string | null>(null)
	const [full, setFull] = useState(false)
	const [commandIndex, setCommandIndex] = useState(0)
	// Esc hides the `/` type list without touching the typed text. Cleared on the
	// next edit so typing after Esc brings the list back.
	const [commandDismissed, setCommandDismissed] = useState(false)
	const [submitting, setSubmitting] = useState(false)
	const inputRef = useRef<HTMLInputElement>(null)

	// Reset on each open so a cancelled draft doesn't leak into the next one.
	// Also re-seeds from defaultType, which changes when a caller reuses one
	// picker instance across type tabs.
	useEffect(() => {
		if (!open) return
		setEntityKind(defaultType && defaultType !== 'object' ? defaultType : null)
		setObjectType(defaultType === 'object' ? defaultObjectSubtype?.trim() || null : null)
		// Seed the input from `defaultText` when supplied (the chat composer's
		// `/` picker threads its query through here). Callers that don't seed
		// still start with an empty draft, matching the header/list flows.
		setText(defaultText ?? '')
		setAgentId(null)
		setFull(false)
		setCommandIndex(0)
		setCommandDismissed(false)
		setSubmitting(false)
	}, [open, defaultType, defaultObjectSubtype, defaultText])

	useEffect(() => {
		if (!open) return
		const id = requestAnimationFrame(() => inputRef.current?.focus())
		return () => cancelAnimationFrame(id)
	}, [open])

	const displayNames = (
		workspace.settings as { display_names?: Record<string, string> } | undefined
	)?.display_names
	const fieldDefinitions = (
		workspace.settings as
			| { field_definitions?: Record<string, { name: string; type?: string }[]> }
			| undefined
	)?.field_definitions

	function objectTypeLabel(type: string): string {
		return displayNames?.[type] ?? TYPE_LABELS[type] ?? titleCase(type)
	}

	const agentOptions: AgentOption[] = useMemo(
		() =>
			(actors ?? [])
				.filter((a) => a.type === 'agent' && !a.isSystem)
				.map((a) => ({ id: a.id, name: a.name })),
		[actors],
	)

	// The routing target has to be a real agent — this app has no auto-router,
	// so the picker never claims one. Default to the workspace's configured chat
	// agent when it exists, otherwise the first agent in the workspace.
	const routedAgent: AgentOption | null = useMemo(() => {
		if (agentId) return agentOptions.find((a) => a.id === agentId) ?? null
		if (defaultAgent && agentOptions.some((a) => a.id === defaultAgent.id)) return defaultAgent
		return agentOptions[0] ?? null
	}, [agentId, agentOptions, defaultAgent])

	const typeDescription = (type: string): string | undefined => {
		const key = OBJECT_TYPE_DESCRIPTION[type]
		return key ? tr(key) : undefined
	}
	const typePlaceholder = (type: string): string | undefined => {
		const key = OBJECT_TYPE_PLACEHOLDER[type]
		return key ? tr(key) : undefined
	}
	const entityKinds = ENTITY_KINDS.map((k) => ({
		value: k.value,
		icon: k.icon,
		label: tr(k.labelKey),
		description: tr(k.descriptionKey),
	}))

	const trimmed = text.trim()
	const commandOpen =
		entityKind === null && objectType === null && text.startsWith('/') && !commandDismissed
	const commandQuery = commandOpen ? text.slice(1).trim().toLowerCase() : ''

	interface CommandRow {
		key: string
		group: 'ITEMS' | 'WORKSPACE'
		label: string
		description: string
		select: () => void
	}

	const allCommandRows: CommandRow[] = [
		...objectTypes.map((t) => ({
			key: `object:${t.value}`,
			group: 'ITEMS' as const,
			label: objectTypeLabel(t.value),
			description:
				typeDescription(t.value) ??
				tr('shared.create.createType', { article: article(t.value), type: t.value }),
			select: () => selectObjectType(t.value),
		})),
		...entityKinds.map((k) => ({
			key: `entity:${k.value}`,
			group: 'WORKSPACE' as const,
			label: k.label,
			description: k.description,
			select: () => selectEntityKind(k.value),
		})),
	]
	const commandRows = commandQuery
		? allCommandRows.filter(
				(r) =>
					r.label.toLowerCase().includes(commandQuery) ||
					r.description.toLowerCase().includes(commandQuery),
			)
		: allCommandRows

	const activeCommand = commandRows[Math.min(commandIndex, commandRows.length - 1)] ?? null

	// The list scrolls (max 300px), so keep the highlighted row in view as the arrow keys move it.
	const activeCommandKey = commandOpen ? (activeCommand?.key ?? null) : null
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the highlighted row changes
	useEffect(() => {
		if (!activeCommandKey) return
		document
			.getElementById(
				`${commandListId}-${commandRows.findIndex((r) => r.key === activeCommandKey)}`,
			)
			?.scrollIntoView?.({ block: 'nearest' })
	}, [activeCommandKey])

	function selectObjectType(type: string) {
		setEntityKind(null)
		setObjectType(type)
		setText('')
		setCommandIndex(0)
		requestAnimationFrame(() => inputRef.current?.focus())
	}

	function selectEntityKind(kind: EntityKind) {
		setObjectType(null)
		setEntityKind(kind)
		setText('')
		setCommandIndex(0)
		requestAnimationFrame(() => inputRef.current?.focus())
	}

	function clearType() {
		setEntityKind(null)
		setObjectType(null)
		setText('')
		setCommandIndex(0)
		requestAnimationFrame(() => inputRef.current?.focus())
	}

	function pickDefaultStatus(subtype: string): string {
		const statusMap = (workspace.settings as { statuses?: Record<string, string[]> } | undefined)
			?.statuses
		const first = statusMap?.[subtype]?.[0]
		return first && first.length > 0 ? first : 'todo'
	}

	const activeEntity = entityKind ? (entityKinds.find((k) => k.value === entityKind) ?? null) : null
	const activeLabel = objectType ? objectTypeLabel(objectType) : (activeEntity?.label ?? '')

	const contextLabel = activeLabel
		? tr('shared.create.creating', {
				article: article(activeLabel),
				type: activeLabel.toLowerCase(),
			})
		: tr('shared.create.contextDefault')

	const spineClass = objectType
		? (SPINE_CLASS[objectType] ?? 'bg-border-strong')
		: entityKind
			? 'bg-border-strong'
			: trimmed
				? 'bg-primary'
				: 'bg-border'

	const placeholder = objectType
		? (typePlaceholder(objectType) ??
			tr('shared.create.describeType', { type: activeLabel.toLowerCase() }))
		: entityKind
			? tr('shared.create.entityPlaceholder')
			: tr('shared.create.describeDefault')

	// Object types are structured by an agent, so they need a routing target.
	// Entity kinds are created directly from the name they're given.
	const needsAgent = entityKind === null
	const messageContent = objectType
		? `${tr('shared.create.messageIntro', {
				article: article(activeLabel),
				type: activeLabel.toLowerCase(),
			})}\n\n${trimmed}`
		: trimmed

	const sendLabel = entityKind
		? tr('shared.create.createLabel', { type: activeLabel.toLowerCase() })
		: routedAgent
			? tr('shared.create.sendTo', { name: routedAgent.name })
			: tr('shared.create.send')

	const canSubmit =
		trimmed.length > 0 && !submitting && !commandOpen && (!needsAgent || routedAgent !== null)

	async function handleSubmit(event: React.FormEvent) {
		event.preventDefault()
		if (!canSubmit) return
		setSubmitting(true)
		try {
			// Object types and free text both become a conversation with the
			// routed agent. The agent is the only thing in this system that can
			// structure prose into a typed object — it holds `get_workspace_schema`
			// and `create_objects`, so it knows this workspace's real types,
			// statuses and fields. Nothing here guesses at them.
			if (entityKind === null) {
				if (!routedAgent) return
				const conversation = await createConversation.mutateAsync({
					title: deriveConversationTitle(trimmed, routedAgent.name),
					participant_actor_ids: [routedAgent.id],
					initial_message: messageContent,
				})
				onOpenChange(false)
				navigate({
					to: '/$workspaceId/chats/$conversationId',
					params: { workspaceId, conversationId: conversation.id },
				})
				return
			}
			if (entityKind === 'loop') {
				// A loop is an object row with type='loop' (see apps/dev/src/routes/loops.ts) —
				// not a trigger. Status uses the loop lifecycle enum (LOOP_STATUSES), not the
				// workspace's per-object-type status list, so it can't go through
				// pickDefaultStatus. entry/close conditions and trigger wiring are configured
				// later from the loop detail page; the picker only seeds a name.
				const created = await createObject.mutateAsync({
					type: 'loop',
					title: trimmed,
					// 'draft' is LOOP_STATUSES[0]. A value outside that enum is accepted by
					// the free-text objects.status column and then silently coerced back to
					// 'draft' by apps/dev/src/routes/loops.ts, so the row and the loops list
					// would disagree. The loop goes live from its detail page, not here.
					status: LOOP_STATUSES[0] satisfies LoopStatus,
				})
				trackObjectCreated({
					entity_id: created.id,
					entity_type: 'object',
					object_subtype: 'loop',
				})
				onOpenChange(false)
				navigate({
					to: '/$workspaceId/loops/$loopId',
					params: { workspaceId, loopId: created.id },
				})
				return
			}
			if (entityKind === 'agent') {
				// The server adds the agent to this workspace in the same request.
				const created = await createActor.mutateAsync({
					type: 'agent',
					name: trimmed,
					workspace_id: workspaceId,
				})
				trackAgentCreated({ entity_id: created.id, entity_type: 'agent' })
				onOpenChange(false)
				navigate({
					to: '/$workspaceId/agents/$agentId',
					params: { workspaceId, agentId: created.id },
				})
				return
			}
			// Trigger. The picker only captures a name — the schema requires more.
			// We create the trigger disabled with placeholder config; the detail
			// page's TriggerForm captures the remaining fields before the user
			// enables it, so it never fires in the placeholder state.
			// `action_prompt` must be non-empty (Zod `.min(1)`) — reuse the name so
			// the trigger has a meaningful starting value the user can rewrite.
			const currentActorId = getStoredActor()?.id
			if (!currentActorId) {
				toast.error(tr('shared.create.signInRequired'))
				return
			}
			const created = await createTrigger.mutateAsync({
				name: trimmed,
				type: 'cron',
				config: { expression: '0 0 * * *' },
				action_prompt: trimmed,
				target_actor_id: currentActorId,
				enabled: false,
			})
			onOpenChange(false)
			navigate({
				to: '/$workspaceId/triggers/$triggerId',
				params: { workspaceId, triggerId: created.id },
			})
		} catch (err) {
			toast.error(
				err instanceof ApiError && err.code === 'FLOW_CAP_EXCEEDED'
					? tr('shared.create.flowCap')
					: err instanceof Error
						? err.message
						: tr('shared.create.failed'),
			)
		} finally {
			setSubmitting(false)
		}
	}

	function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
		if (commandOpen) {
			if (event.key === 'ArrowDown') {
				event.preventDefault()
				setCommandIndex((i) => Math.min(commandRows.length - 1, i + 1))
			} else if (event.key === 'ArrowUp') {
				event.preventDefault()
				setCommandIndex((i) => Math.max(0, i - 1))
			} else if (event.key === 'Enter') {
				event.preventDefault()
				activeCommand?.select()
			}
			return
		}
		if (event.key === 'Backspace' && text.length === 0 && (objectType || entityKind)) {
			event.preventDefault()
			clearType()
		}
	}

	function openChats() {
		onOpenChange(false)
		navigate({ to: '/$workspaceId/chats/new', params: { workspaceId } })
	}

	const showGreet = !objectType && !entityKind && !trimmed && !commandOpen
	const showConversation = !objectType && !entityKind && trimmed.length > 0 && !commandOpen
	const objectFields = objectType ? (fieldDefinitions?.[objectType] ?? []) : []

	const routingBlock = needsAgent ? (
		<div className="overflow-hidden rounded-xl border border-border">
			<div className="eyebrow border-b border-border px-4 py-2.5">
				{tr('shared.create.routing')}
			</div>
			{routedAgent ? (
				<div className="flex items-center gap-3 p-3">
					<ActorAvatar id={routedAgent.id} name={routedAgent.name} type="agent" size="lg" />
					<div className="flex min-w-0 flex-1 flex-col gap-1">
						<Select value={routedAgent.id} onValueChange={setAgentId}>
							<SelectTrigger className="w-full" aria-label={tr('shared.create.agentPicksUp')}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{agentOptions.map((a) => (
									<SelectItem key={a.id} value={a.id}>
										{a.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<span className="text-xs text-muted-foreground">
							{tr('shared.create.picksUpOnSend')}
						</span>
					</div>
				</div>
			) : (
				<p className="p-3 text-xs leading-relaxed text-muted-foreground">
					<Trans
						i18nKey="shared.create.noAgent"
						ns="leftovers"
						components={{
							kbd: <kbd className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]" />,
						}}
					/>
				</p>
			)}
		</div>
	) : null

	return (
		<ResponsiveDialog open={open && canWrite} onOpenChange={onOpenChange}>
			<ResponsiveDialogContent
				onEscapeKeyDown={(event) => {
					// Radix listens for Escape on the document before the input's own
					// keydown runs, so the list has to be closed here, innermost first.
					if (commandOpen && commandRows.length > 0) {
						event.preventDefault()
						setCommandDismissed(true)
						return
					}
					if (full) {
						event.preventDefault()
						setFull(false)
					}
				}}
				className={cn(
					'flex flex-row gap-0 overflow-hidden p-0 md:max-h-[86vh] md:max-w-[780px]',
					full && 'md:max-h-[95vh] md:max-w-[1120px]',
				)}
			>
				<div aria-hidden className={cn('w-[5px] shrink-0 transition-colors', spineClass)} />
				<div className="flex min-w-0 flex-1 flex-col">
					<div className="flex shrink-0 items-center gap-2.5 border-b border-border py-3 pl-4 pr-14">
						<ResponsiveDialogTitle className="flex min-w-0 items-center gap-2.5 text-sm font-semibold">
							<span className="eyebrow shrink-0 tracking-[0.16em] text-foreground">
								{tr('shared.create.new')}
							</span>
							<span aria-hidden className="shrink-0 text-border-strong">
								/
							</span>
							<span className="min-w-0 truncate text-xs font-medium text-muted-foreground">
								{contextLabel}
							</span>
						</ResponsiveDialogTitle>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="ml-auto hidden shrink-0 md:inline-flex"
							aria-label={
								full ? tr('shared.create.exitFullPage') : tr('shared.create.openFullPage')
							}
							onClick={() => setFull((v) => !v)}
						>
							{full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
						</Button>
					</div>

					<ResponsiveDialogDescription className="sr-only">
						{tr('shared.create.description')}
					</ResponsiveDialogDescription>

					<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4">
						{showGreet && (
							<>
								<Button
									type="button"
									variant="outline"
									onClick={openChats}
									className="h-auto w-full justify-start gap-3 whitespace-normal rounded-xl px-3.5 py-3 text-left"
								>
									<span className="grid size-[30px] shrink-0 place-items-center rounded-lg bg-foreground text-background">
										<MessageSquare size={15} aria-hidden />
									</span>
									<span className="min-w-0 flex-1">
										<span className="block text-[13px] font-bold">
											{tr('shared.create.justTalk')}
										</span>
										<span className="mt-0.5 block text-xs font-normal leading-relaxed text-muted-foreground">
											{tr('shared.create.justTalkHint')}
										</span>
									</span>
									<ArrowRight size={14} className="shrink-0 text-muted-foreground" aria-hidden />
								</Button>

								<div className="mt-3 flex items-center gap-2.5">
									<span className="eyebrow shrink-0">{tr('shared.create.create')}</span>
									<span className="shrink-0 text-xs text-muted-foreground">
										{tr('shared.create.createHint')}
									</span>
									<div aria-hidden className="h-px flex-1 bg-border" />
								</div>
								<RadioGroup
									value={objectType ?? ''}
									onValueChange={selectObjectType}
									className="flex flex-wrap gap-2"
									aria-label={tr('shared.create.type')}
								>
									{objectTypes.map((t) => {
										const itemId = `${typeGroupId}-${t.value}`
										return (
											<label
												key={t.value}
												htmlFor={itemId}
												className="flex h-[38px] cursor-pointer items-center gap-2 rounded-lg border border-border px-4 text-[13px] font-semibold text-foreground transition-colors hover:border-border-strong hover:bg-muted"
											>
												<RadioGroupItem id={itemId} value={t.value} className="sr-only" />
												<span
													aria-hidden
													className={cn('size-2.5 shrink-0 rounded-sm', getTypeColor(t.value).bg)}
												/>
												{objectTypeLabel(t.value)}
											</label>
										)
									})}
								</RadioGroup>
							</>
						)}

						{objectType && (
							<>
								<div className="flex items-center gap-3">
									<TypeBadge type={objectType} variant="tile" size="lg" />
									<div className="min-w-0">
										<div className="text-sm font-bold">
											{tr('shared.create.newType', { type: activeLabel.toLowerCase() })}
										</div>
										{typeDescription(objectType) && (
											<div className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
												{typeDescription(objectType)}
											</div>
										)}
									</div>
								</div>
								{trimmed.length > 0 && (
									<div className="flex flex-col items-end gap-1">
										<div className="max-w-[88%] whitespace-pre-wrap rounded-[15px] rounded-br-[4px] bg-foreground px-4 py-2.5 text-sm leading-relaxed text-background">
											{messageContent}
										</div>
										<span className="text-[10.5px] text-muted-foreground">
											{tr('shared.create.exactlySent')}
										</span>
									</div>
								)}
								{objectFields.length > 0 && (
									<div className="overflow-hidden rounded-xl border border-border">
										<div className="flex items-center justify-between border-b border-border px-4 py-2.5">
											<span className="eyebrow">{tr('shared.create.properties')}</span>
											<span className="text-[10.5px] text-muted-foreground">
												{tr('shared.create.propertiesHint')}
											</span>
										</div>
										{objectFields.map((field) => (
											<div
												key={field.name}
												className="flex items-center gap-3 border-t border-border px-4 py-2.5 first:border-t-0"
											>
												<span className="w-[118px] shrink-0 text-xs font-semibold">
													{field.name}
												</span>
												<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
													{field.type ?? 'text'}
												</span>
											</div>
										))}
									</div>
								)}
								{routingBlock}
								<p className="px-0.5 text-xs leading-relaxed text-muted-foreground">
									{tr('shared.create.sendingAsks', {
										agent: routedAgent?.name ?? tr('shared.create.anAgent'),
										type: activeLabel.toLowerCase(),
									})}
								</p>
							</>
						)}

						{activeEntity && (
							<div className="flex items-center gap-3">
								<span className="grid size-[38px] shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
									<activeEntity.icon size={18} aria-hidden />
								</span>
								<div className="min-w-0">
									<div className="text-sm font-bold">
										{tr('shared.create.newType', { type: activeLabel.toLowerCase() })}
									</div>
									<div className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
										{activeEntity.description}
									</div>
								</div>
							</div>
						)}

						{showConversation && (
							<>
								<div className="flex flex-col items-end gap-1">
									<div className="max-w-[88%] whitespace-pre-wrap rounded-[15px] rounded-br-[4px] bg-foreground px-4 py-2.5 text-sm leading-relaxed text-background">
										{messageContent}
									</div>
									<span className="text-[10.5px] text-muted-foreground">
										{tr('shared.create.you')}
									</span>
								</div>
								{routingBlock}
								<p className="px-0.5 text-xs leading-relaxed text-muted-foreground">
									<Trans
										i18nKey="shared.create.opensAsChat"
										ns="leftovers"
										components={{
											hl: <span className="font-semibold text-foreground" />,
											kbd: <kbd className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]" />,
										}}
									/>
								</p>
							</>
						)}
					</div>

					<form onSubmit={handleSubmit} className="relative shrink-0 px-4 pb-4 pt-2">
						{commandOpen && commandRows.length > 0 && (
							<div
								id={commandListId}
								// biome-ignore lint/a11y/useSemanticElements: a listbox is the correct role for a combobox popup
								role="listbox"
								tabIndex={-1}
								aria-label={tr('shared.create.pickType')}
								className="absolute inset-x-4 bottom-[calc(100%-0.5rem)] z-10 max-h-[300px] overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-lg"
							>
								{commandRows.map((row, index) => {
									const previous = commandRows[index - 1]
									const showHeading = !previous || previous.group !== row.group
									return (
										<div key={row.key}>
											{showHeading && (
												<div className="eyebrow px-2.5 pb-1 pt-2">
													{row.group === 'ITEMS'
														? tr('shared.create.groupItems')
														: tr('shared.create.groupWorkspace')}
												</div>
											)}
											<Button
												type="button"
												variant="ghost"
												id={`${commandListId}-${index}`}
												// biome-ignore lint/a11y/useSemanticElements: rendered inside a listbox
												role="option"
												aria-selected={activeCommand?.key === row.key}
												onMouseEnter={() => setCommandIndex(index)}
												onClick={row.select}
												className={cn(
													'h-auto w-full justify-start gap-2.5 whitespace-normal px-2.5 py-2 text-left',
													activeCommand?.key === row.key && 'bg-muted',
												)}
											>
												<span className="min-w-0 flex-1">
													<span className="block text-[13px] font-semibold">{row.label}</span>
													<span className="mt-0.5 block truncate text-xs font-normal text-muted-foreground">
														{row.description}
													</span>
												</span>
											</Button>
										</div>
									)
								})}
							</div>
						)}

						<div
							className={cn(
								'rounded-2xl border bg-card px-3 py-2.5 shadow-xs transition-colors',
								objectType || entityKind || trimmed ? 'border-border-strong' : 'border-border',
							)}
						>
							<div className="flex items-center gap-2.5">
								{(objectType || entityKind) && (
									<span
										className={cn(
											'inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-lg pl-2.5 pr-1 font-mono text-[10px] font-bold uppercase tracking-[0.05em]',
											objectType
												? cn(getTypeColor(objectType).bg, getTypeColor(objectType).text)
												: 'bg-muted text-muted-foreground',
										)}
									>
										{activeLabel}
										<Button
											type="button"
											variant="ghost"
											size="icon"
											aria-label={tr('shared.create.removeType', {
												type: activeLabel.toLowerCase(),
											})}
											onClick={clearType}
											className="size-4 rounded-sm text-current opacity-60 hover:bg-transparent hover:opacity-100"
										>
											<X size={11} />
										</Button>
									</span>
								)}
								<Input
									ref={inputRef}
									value={text}
									onChange={(e) => {
										setText(e.target.value)
										setCommandIndex(0)
										setCommandDismissed(false)
									}}
									onKeyDown={handleKeyDown}
									placeholder={placeholder}
									aria-label={tr('shared.create.title')}
									autoComplete="off"
									role={commandOpen ? 'combobox' : undefined}
									aria-expanded={commandOpen || undefined}
									aria-controls={commandOpen ? commandListId : undefined}
									aria-activedescendant={
										commandOpen && activeCommand
											? `${commandListId}-${commandRows.indexOf(activeCommand)}`
											: undefined
									}
									disabled={submitting}
									className="h-auto border-0 bg-transparent px-0 text-[15px] shadow-none focus-visible:ring-0"
								/>
							</div>
							<div className="mt-2 flex items-center gap-2.5">
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button
											type="button"
											variant="outline"
											size="icon"
											aria-label={tr('shared.create.pickType')}
											className="size-7 shrink-0 rounded-full"
										>
											<Plus size={15} />
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="start" side="top" className="w-64">
										{objectTypes.map((t) => (
											<DropdownMenuItem key={t.value} onSelect={() => selectObjectType(t.value)}>
												<span
													aria-hidden
													className={cn('size-2.5 shrink-0 rounded-sm', getTypeColor(t.value).bg)}
												/>
												{objectTypeLabel(t.value)}
											</DropdownMenuItem>
										))}
										<DropdownMenuSeparator />
										{entityKinds.map((k) => (
											<DropdownMenuItem key={k.value} onSelect={() => selectEntityKind(k.value)}>
												<k.icon size={14} className="text-muted-foreground" />
												{k.label}
											</DropdownMenuItem>
										))}
									</DropdownMenuContent>
								</DropdownMenu>
								<Button
									type="submit"
									size="icon"
									aria-label={sendLabel}
									title={sendLabel}
									disabled={!canSubmit}
									className="ml-auto size-7 shrink-0 rounded-full"
								>
									<ArrowUp size={15} />
								</Button>
							</div>
						</div>
					</form>
				</div>
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}

// Shared keydown guard for the `C` list-page shortcut. Ignores keystrokes
// arriving inside inputs, textareas, or contenteditable so it never hijacks
// typing (Linear convention).
export function isCreateShortcut(event: KeyboardEvent): boolean {
	if (event.key !== 'c' && event.key !== 'C') return false
	if (event.metaKey || event.ctrlKey || event.altKey) return false
	const target = event.target
	if (target instanceof HTMLInputElement) return false
	if (target instanceof HTMLTextAreaElement) return false
	if (target instanceof HTMLSelectElement) return false
	if (target instanceof HTMLElement) {
		if (target.isContentEditable) return false
		// Fallback for detached nodes and shadow trees where isContentEditable
		// resolves to false even when the attribute is set — matches Linear/Radix.
		const editable = target.getAttribute('contenteditable')
		if (editable === '' || editable === 'true' || editable === 'plaintext-only') {
			return false
		}
	}
	return true
}
