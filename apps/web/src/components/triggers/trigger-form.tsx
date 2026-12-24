import { Composer } from '@/components/chat/chat'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { FLOATING_CONTROLS } from '@/components/shared/floating-footer'
import { RelativeTime } from '@/components/shared/relative-time'
import { StatusBadge } from '@/components/shared/status-badge'
import { TypeBadge } from '@/components/shared/type-badge'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useActors } from '@/hooks/use-actors'
import { useAutoSave } from '@/hooks/use-auto-save'
import { useCanWrite } from '@/hooks/use-can-write'
import { useCustomExtensions } from '@/hooks/use-custom-extensions'
import { useEnabledModules } from '@/hooks/use-enabled-modules'
import { useEntityEvents } from '@/hooks/use-events'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useIntegrations, useProviders } from '@/hooks/use-integrations'
import { useLoops } from '@/hooks/use-loops'
import { useWorkspaceSessions } from '@/hooks/use-sessions'
import { useTriggerModels } from '@/hooks/use-triggers'
import type { ProviderEventDefinition, TriggerResponse, WorkspaceWithRole } from '@/lib/api'
import { EMPTY_CHAT_SELECTION } from '@/lib/chat-selection'
import { cn } from '@/lib/cn'
import {
	copenhagenDateAndTime,
	copenhagenWallToInstant,
	cronCopenhagenToUtc,
	cronUtcToCopenhagen,
	describeCronSchedule,
	parseCronExpression,
} from '@/lib/cron'
import { isTriggerChange } from '@/lib/triggers'
import { VIEWER_READ_ONLY_MESSAGE } from '@/lib/workspace-role'
import {
	ITEM_DRIVER_TARGET,
	type SafeJsonValue,
	type conditionOperatorSchema,
	usesItemDriverTarget,
} from '@maskin/shared'
import { Link, useNavigate } from '@tanstack/react-router'
import { Bell, Clock, Plus, X, Zap } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { z } from 'zod'
import {
	ActorAutocomplete,
	type CommentFilterState,
	CommentFilters,
	EMPTY_COMMENT_FILTER_STATE,
	commentFilterStateFromConfig,
	commentFilterStateToConfig,
	isCommentFilterCondition,
} from './comment-filters'
import {
	EMPTY_SLACK_FILTER_STATE,
	type SlackFilterState,
	SlackFilters,
	isSlackEntityType,
	slackFiltersFromConditions,
	slackFiltersToConditions,
} from './slack-filters'
import { SlackTriggerSetupStatus } from './slack-trigger-setup-status'
import { TriggerHistory } from './trigger-history'

// --- Types ---

/** Derived from the shared enum rather than re-declared: a hand-maintained copy
 *  had already drifted (it was missing `in` / `not_in`), and combined with an
 *  unchecked cast on load that silently rewrote MCP-created conditions the form
 *  couldn't represent. */
type ConditionOperator = z.infer<typeof conditionOperatorSchema>

/** The subset this form offers in its operator dropdowns. A condition whose
 *  operator falls outside it can't be edited here without being rewritten, so
 *  it is preserved untouched instead — see `initialConditions`. */
const EDITABLE_OPERATORS = [
	'equals',
	'not_equals',
	'greater_than',
	'less_than',
	'before',
	'after',
	'within_days',
	'is_set',
	'is_not_set',
	'contains',
] as const satisfies readonly ConditionOperator[]

function isEditableOperator(value: unknown): value is ConditionOperator {
	return EDITABLE_OPERATORS.includes(value as (typeof EDITABLE_OPERATORS)[number])
}

interface FieldDefinition {
	name: string
	/** Shown in the field dropdown instead of `name` when set. */
	label?: string
	type: 'text' | 'number' | 'date' | 'enum' | 'boolean' | 'actor'
	values?: string[]
}

/** Built-in condition field for object triggers. The value is the driver's actor id. */
const DRIVER_FIELD: FieldDefinition = { name: 'driver', label: 'Driver', type: 'actor' }

interface ConditionRow {
	id: string
	field: string
	operator: ConditionOperator
	value: SafeJsonValue
}

export interface TriggerFormPayload {
	name: string
	type: 'cron' | 'event' | 'reminder'
	action_prompt: string
	target_actor_id: string
	config: Record<string, unknown>
	enabled?: boolean
}

// --- Constants ---

import { uiLocale } from '@/lib/ui-language'
import { getAllWebModules } from '@maskin/module-sdk'

const DEFAULT_ENTITY_TYPE = 'insight'

const DEFAULT_OBJECT_ACTIONS = ['created', 'updated', 'status_changed', 'commented'] as const

/** Agent-select value for "start whoever drives the item"; saved as config.target. */
const ITEM_DRIVER_OPTION = '__item_driver__'
/** Select value for "no model set on the trigger": the agent's own setting applies. */
const AGENT_DEFAULT_MODEL = '__agent_default__'
const ITEM_DRIVER_LABEL = "The item's driver"

/** Human-readable label for each object action option in the "Changes to" dropdown. */
const OBJECT_ACTION_LABEL: Record<(typeof DEFAULT_OBJECT_ACTIONS)[number], string> = {
	created: 'created',
	updated: 'updated',
	status_changed: 'status_changed',
	commented: 'On comment posted',
}

/**
 * "NEW" ribbon shows next to the commented action for the flag rollout window.
 * The UI spec calls for an auto-fade after ~2 weeks of `flagEnabledForWorkspaceAt`
 * — since that timestamp is not persisted today (§Open questions #3), the
 * ribbon ships without the fade and Developer will remove it in a follow-up
 * once persistence lands. Non-blocking per spec.
 */
const NEW_RIBBON_ACTIONS = new Set<string>(['commented'])

const OPERATORS_BY_TYPE: Record<string, { value: ConditionOperator; label: string }[]> = {
	text: [
		{ value: 'equals', label: 'equals' },
		{ value: 'not_equals', label: 'does not equal' },
		{ value: 'contains', label: 'contains' },
		{ value: 'is_set', label: 'is set' },
		{ value: 'is_not_set', label: 'is not set' },
	],
	number: [
		{ value: 'equals', label: 'equals' },
		{ value: 'not_equals', label: 'does not equal' },
		{ value: 'greater_than', label: 'greater than' },
		{ value: 'less_than', label: 'less than' },
		{ value: 'is_set', label: 'is set' },
		{ value: 'is_not_set', label: 'is not set' },
	],
	date: [
		{ value: 'before', label: 'before' },
		{ value: 'after', label: 'after' },
		{ value: 'within_days', label: 'within days from today' },
		{ value: 'is_set', label: 'is set' },
		{ value: 'is_not_set', label: 'is not set' },
	],
	enum: [
		{ value: 'equals', label: 'equals' },
		{ value: 'not_equals', label: 'does not equal' },
		{ value: 'is_set', label: 'is set' },
		{ value: 'is_not_set', label: 'is not set' },
	],
	boolean: [
		{ value: 'equals', label: 'equals' },
		{ value: 'is_set', label: 'is set' },
		{ value: 'is_not_set', label: 'is not set' },
	],
	actor: [
		{ value: 'equals', label: 'equals' },
		{ value: 'not_equals', label: 'does not equal' },
		{ value: 'is_set', label: 'is set' },
		{ value: 'is_not_set', label: 'is not set' },
	],
}

const NO_VALUE_OPERATORS = new Set(['is_set', 'is_not_set'])

// Dashed suggestion chips above the language bar, shown when there is nothing
// to say yet (mockup 1822–1828).
const UTTERANCE_SUGGESTIONS = [
	'Run it weekly instead',
	'Ask me before it acts',
	'Hand it to a different agent',
]

const HOURS = Array.from({ length: 24 }, (_, i) => ({
	value: String(i),
	label: `${String(i).padStart(2, '0')}:00`,
}))

const MINUTES = Array.from({ length: 60 }, (_, i) => ({
	value: String(i),
	label: String(i).padStart(2, '0'),
}))

const DAYS_OF_WEEK = [
	{ value: '1', label: 'Monday' },
	{ value: '2', label: 'Tuesday' },
	{ value: '3', label: 'Wednesday' },
	{ value: '4', label: 'Thursday' },
	{ value: '5', label: 'Friday' },
	{ value: '6', label: 'Saturday' },
	{ value: '0', label: 'Sunday' },
]

const DAYS_OF_MONTH = Array.from({ length: 31 }, (_, i) => ({
	value: String(i + 1),
	label: String(i + 1),
}))

// --- Trigger type descriptions ---

const TRIGGER_TYPE_INFO: Record<
	'event' | 'cron' | 'reminder',
	{ icon: typeof Zap; label: string; description: string; tagline: string }
> = {
	event: {
		icon: Zap,
		label: 'Event',
		description:
			'Fires when something happens — e.g., an item is created, updated, or changes status.',
		tagline: 'Something happens',
	},
	cron: {
		icon: Clock,
		label: 'Schedule',
		description: 'Fires on a recurring schedule — e.g., every day at 9 AM or every Monday.',
		tagline: 'Recurring schedule',
	},
	reminder: {
		icon: Bell,
		label: 'Reminder',
		description: 'Fires once at a specific date and time.',
		tagline: 'Once — date & time',
	},
}

// MCP-created triggers write status filters as `config.filter.status` (string
// or array), while form-created triggers write `config.from_status` /
// `config.to_status`. Both shapes are valid per the shared schema — read either
// so agent-authored triggers render correctly.
export function readEventStatusTransition(config: Record<string, unknown> | null | undefined): {
	fromStatus: string
	toStatus: string
} {
	const fromStatus = typeof config?.from_status === 'string' ? config.from_status : '__any__'
	if (typeof config?.to_status === 'string') return { fromStatus, toStatus: config.to_status }
	const filter = config?.filter
	if (filter && typeof filter === 'object') {
		const s = (filter as Record<string, unknown>).status
		if (typeof s === 'string') return { fromStatus, toStatus: s }
		if (Array.isArray(s) && s.every((v): v is string => typeof v === 'string') && s.length > 0) {
			return { fromStatus, toStatus: s.join(' or ') }
		}
	}
	return { fromStatus, toStatus: '__any__' }
}

function withArticle(word: string): string {
	return `${/^[aeiou]/i.test(word) ? 'an' : 'a'} ${word}`
}

function buildTriggerSummary({
	type,
	name,
	entityType,
	action,
	fromStatus,
	toStatus,
	agentName,
	frequency,
	hour,
	minute,
	dayOfWeek,
	dayOfMonth,
	scheduledDate,
	scheduledTime,
	commentFilter,
	commentAuthorName,
	commentMentionedActorName,
}: {
	type: 'cron' | 'event' | 'reminder'
	name: string
	entityType?: string
	action?: string
	fromStatus?: string
	toStatus?: string
	agentName?: string
	frequency?: string
	hour?: string
	minute?: string
	dayOfWeek?: string
	dayOfMonth?: string
	scheduledDate?: string
	scheduledTime?: string
	commentFilter?: CommentFilterState
	commentAuthorName?: string
	commentMentionedActorName?: string
}): string {
	const agent = agentName ? `"${agentName}"` : 'the assigned agent'

	if (type === 'event') {
		if (action === 'commented' && commentFilter) {
			// One clause per populated filter, per UI spec §Plain-language
			// readback. Empty filters skip their clause entirely — the
			// deliberate firehose copy renders when nothing is set.
			const clauses: string[] = []
			if (commentFilter.onTargetType !== 'any')
				clauses.push(`on a **${commentFilter.onTargetType}**`)
			if (commentAuthorName) clauses.push(`by **${commentAuthorName}**`)
			if (commentFilter.attention !== null) {
				clauses.push(`with attention **${commentFilter.attention} or higher**`)
			}
			if (commentMentionedActorName) clauses.push(`that mentions **${commentMentionedActorName}**`)
			if (clauses.length === 0) {
				return `When any comment is posted anywhere in the workspace, ${agent} will be prompted to act.`
			}
			return `When a comment is posted ${clauses.join(' ')}, ${agent} will be prompted to act.`
		}
		let when = `${withArticle(entityType ?? 'item')} is ${action ?? 'modified'}`
		if (action === 'status_changed') {
			const from = fromStatus && fromStatus !== '__any__' ? fromStatus : 'any status'
			const to = toStatus && toStatus !== '__any__' ? toStatus : 'any status'
			when = `${withArticle(entityType ?? 'item')} changes from ${from} to ${to}`
		}
		return `When ${when}, ${agent} will be prompted to act.`
	}

	if (type === 'cron') {
		const validFrequency =
			frequency === 'hourly' ||
			frequency === 'daily' ||
			frequency === 'weekly' ||
			frequency === 'monthly'
				? frequency
				: null
		const schedule = validFrequency
			? describeCronSchedule({
					frequency: validFrequency,
					minute: minute ?? '0',
					hour: hour ?? '9',
					dayOfWeek: dayOfWeek ?? '1',
					dayOfMonth: dayOfMonth ?? '1',
				})
			: 'on a schedule'
		return `Runs ${schedule} — ${agent} will be prompted to act.`
	}

	if (type === 'reminder' && scheduledDate) {
		return `On ${scheduledDate} at ${scheduledTime ?? '09:00'}, ${agent} will be prompted to act.`
	}

	return name
		? `"${name}" will prompt ${agent} when triggered.`
		: 'Configure the trigger details above.'
}

// --- Main form ---

export function TriggerForm({
	workspaceId,
	workspace,
	agents,
	initialValues,
	backoffUntil,
	registrationFailed,
	onAutoCreate,
	onSave,
	onToggleEnabled,
	onSavedChange,
	isPending: _isPending = false,
	error,
	isCreated = false,
}: {
	workspaceId: string
	workspace: WorkspaceWithRole
	agents: { id: string; name: string }[]
	initialValues?: TriggerResponse
	/** Set while the runner is skipping this trigger: it shows as in backoff, not plain enabled. */
	backoffUntil?: string | null
	/** Set when the runner could not register the cron schedule: enabled, but it will never fire. */
	registrationFailed?: boolean
	onAutoCreate?: (payload: TriggerFormPayload) => void
	/** Return a promise to have the auto-save indicator wait on the real outcome
	 *  rather than reporting success the moment the request is issued. */
	onSave?: (payload: TriggerFormPayload) => unknown
	onToggleEnabled?: () => void
	/** Debounced autosave state, lifted so the shared top nav can render the
	 *  `✓ Saved` marker in the header row (mockup 1586). */
	onSavedChange?: (saved: boolean) => void
	isPending?: boolean
	error?: Error | null
	isCreated?: boolean
}) {
	const navigate = useNavigate()
	const canWrite = useCanWrite()
	const { data: integrations } = useIntegrations(workspaceId)
	const { data: providers } = useProviders()
	const { data: sessions } = useWorkspaceSessions(workspaceId)
	const { data: loops } = useLoops(workspaceId)
	const ownerFlow = initialValues
		? loops?.find((l) => l.triggerIds.includes(initialValues.id))
		: undefined
	const enabledModules = useEnabledModules()
	const customExtensions = useCustomExtensions()

	const webModules = useMemo(
		() => getAllWebModules().filter((m) => enabledModules.includes(m.id)),
		[enabledModules],
	)

	// Entity types from modules + custom extensions (not integrations) — used to gate conditions UI
	const internalEntityTypes = useMemo(() => {
		const types = new Set<string>()
		for (const mod of webModules) for (const t of mod.objectTypeTabs) types.add(t.value)
		for (const ext of customExtensions) {
			if (ext.enabled) for (const t of ext.tabs) types.add(t.value)
		}
		return types
	}, [webModules, customExtensions])

	// Parse initial config
	const initConfig = (initialValues?.config as Record<string, unknown>) ?? {}
	// The server runs every schedule in UTC; the form shows and takes Copenhagen time.
	const initCron =
		initialValues?.type === 'cron' && initConfig.expression
			? parseCronExpression(String(initConfig.expression))
			: null
	const initCronCopenhagen = initCron ? cronUtcToCopenhagen(initCron) : null

	const [name, setName] = useState(initialValues?.name ?? '')
	const [type, setType] = useState<'cron' | 'event' | 'reminder'>(
		(initialValues?.type as 'cron' | 'event' | 'reminder') ?? 'event',
	)
	const [frequency, setFrequency] = useState<'hourly' | 'daily' | 'weekly' | 'monthly'>(
		initCronCopenhagen?.frequency ?? 'daily',
	)
	const [minute, setMinute] = useState(initCronCopenhagen?.minute ?? '0')
	const [hour, setHour] = useState(initCronCopenhagen?.hour ?? '9')
	const [dayOfWeek, setDayOfWeek] = useState(initCronCopenhagen?.dayOfWeek ?? '1')
	const [dayOfMonth, setDayOfMonth] = useState(initCronCopenhagen?.dayOfMonth ?? '1')

	const buildCronExpression = useCallback(() => {
		// Untouched fields keep the stored expression exactly, so opening and saving a
		// trigger never moves it (a day-31 schedule near midnight would not survive the round trip).
		const unchanged =
			initCron &&
			initCronCopenhagen &&
			frequency === initCronCopenhagen.frequency &&
			minute === initCronCopenhagen.minute &&
			hour === initCronCopenhagen.hour &&
			dayOfWeek === initCronCopenhagen.dayOfWeek &&
			dayOfMonth === initCronCopenhagen.dayOfMonth
		if (unchanged) return String(initConfig.expression)
		const utc = cronCopenhagenToUtc({ frequency, minute, hour, dayOfWeek, dayOfMonth })
		switch (frequency) {
			case 'hourly':
				return `${minute} * * * *`
			case 'daily':
				return `${utc.minute} ${utc.hour} * * *`
			case 'weekly':
				return `${utc.minute} ${utc.hour} * * ${utc.dayOfWeek}`
			case 'monthly':
				return `${utc.minute} ${utc.hour} ${utc.dayOfMonth} * *`
		}
	}, [
		frequency,
		minute,
		hour,
		dayOfWeek,
		dayOfMonth,
		initCron,
		initCronCopenhagen,
		initConfig.expression,
	])

	const initScheduledAt =
		initialValues?.type === 'reminder' && initConfig.scheduled_at
			? new Date(String(initConfig.scheduled_at))
			: null
	const initScheduledAtCopenhagen =
		initScheduledAt && !Number.isNaN(initScheduledAt.getTime())
			? copenhagenDateAndTime(initScheduledAt)
			: null
	const [scheduledDate, setScheduledDate] = useState(initScheduledAtCopenhagen?.date ?? '')
	const [scheduledTime, setScheduledTime] = useState(initScheduledAtCopenhagen?.time ?? '09:00')

	const [entityType, setEntityType] = useState(
		initialValues?.type === 'event' && initConfig.entity_type
			? String(initConfig.entity_type)
			: DEFAULT_ENTITY_TYPE,
	)
	const [action, setAction] = useState(
		initialValues?.type === 'event' && initConfig.action ? String(initConfig.action) : 'created',
	)
	const [prompt, setPrompt] = useState(initialValues?.actionPrompt ?? '')
	const [targetActorId, setTargetActorId] = useState(
		initialValues?.targetActorId ?? agents[0]?.id ?? '',
	)
	const savedItemDriver = initialValues?.type === 'event' && usesItemDriverTarget(initConfig)
	const [targetsItemDriver, setTargetsItemDriver] = useState(savedItemDriver)
	const [enabled, setEnabled] = useState(initialValues?.enabled ?? true)
	// The model this trigger runs on. Empty is "Agent default": the field is left out of the config.
	const showModelField = useFeatureFlag('trigger-model')
	const { data: runnableModels } = useTriggerModels(workspaceId, { enabled: showModelField })
	const [model, setModel] = useState(
		typeof initConfig.model === 'string' ? initConfig.model : AGENT_DEFAULT_MODEL,
	)
	// Read both `from_status`/`to_status` (form-written) and `filter.status`
	// (MCP-written) so agent-created triggers don't render as "any → any".
	const initTransition =
		initialValues?.type === 'event'
			? readEventStatusTransition(initConfig)
			: { fromStatus: '__any__', toStatus: '__any__' }
	const [fromStatus, setFromStatus] = useState(initTransition.fromStatus)
	const [toStatus, setToStatus] = useState(initTransition.toStatus)
	const initialEntityType =
		initialValues?.type === 'event' && initConfig.entity_type
			? String(initConfig.entity_type)
			: 'insight'

	const initialConditionsRaw =
		initialValues?.type === 'event' && Array.isArray(initConfig.conditions)
			? (initConfig.conditions as { field: string; operator: string; value?: SafeJsonValue }[])
			: []

	// Slack filter conditions are managed by SlackFilters; comment filter
	// conditions (a `mentions contains <uuid>` row) are managed by CommentFilters;
	// regular conditions (other field/operator/value rows) are managed by
	// ConditionEditor. We partition the loaded conditions by which group they
	// belong to.
	const slackFilterFields = new Set([
		'event.channel',
		'event.item.channel',
		'event.user',
		'event.reaction',
	])
	const isSlackFilterCondition = (c: { field: string }) =>
		isSlackEntityType(initialEntityType) && slackFilterFields.has(c.field)
	const isCommentedInitial = initialValues?.type === 'event' && initConfig.action === 'commented'
	const isOwnedByCommentFilters = (c: { field: string; operator: string; value?: unknown }) =>
		isCommentedInitial && isCommentFilterCondition(c)

	const editableConditionsRaw = initialConditionsRaw.filter(
		(c) =>
			!isSlackFilterCondition(c) && !isOwnedByCommentFilters(c) && isEditableOperator(c.operator),
	)

	// Conditions this form has no editor for — `in` / `not_in` are valid per
	// `conditionOperatorSchema` and the backend evaluates them, but no dropdown
	// offers them. They're held aside verbatim and re-emitted by `buildPayload`,
	// so autosaving an unrelated field can't silently drop a condition that was
	// set through MCP or the API.
	// Held in state (never set) so the reference is stable — it feeds
	// `buildPayload`, and a fresh array each render would reset the auto-save
	// debounce on every keystroke.
	const [preservedConditions] = useState(() =>
		initialConditionsRaw.filter(
			(c) =>
				!isSlackFilterCondition(c) &&
				!isOwnedByCommentFilters(c) &&
				!isEditableOperator(c.operator),
		),
	)

	const [conditions, setConditions] = useState<ConditionRow[]>(() =>
		editableConditionsRaw.map((c) => ({
			id: crypto.randomUUID(),
			field: c.field,
			operator: c.operator as ConditionOperator,
			value: (c.value ?? '') as SafeJsonValue,
		})),
	)

	const [slackFilterState, setSlackFilterState] = useState<SlackFilterState>(() =>
		isSlackEntityType(initialEntityType)
			? slackFiltersFromConditions(initialEntityType, initialConditionsRaw)
			: EMPTY_SLACK_FILTER_STATE,
	)

	// Comment-filter state is only meaningful when action === 'commented' —
	// initialise from the loaded config for edit flows so a reload preserves
	// the four rows and the Reply-in-thread advanced field.
	const initialFilter = (initConfig.filter as Record<string, unknown> | undefined) ?? undefined
	const [commentFilterState, setCommentFilterState] = useState<CommentFilterState>(() =>
		initialValues?.type === 'event' && initConfig.action === 'commented'
			? commentFilterStateFromConfig(initialFilter, initialConditionsRaw)
			: EMPTY_COMMENT_FILTER_STATE,
	)

	// Trigger-engine v2 flag gate — see the FLAGS entry doc for the shape.
	// When off, the "commented" action is filtered out of the dropdown (soft
	// hide) rather than shown as a disabled item that surprises the author;
	// the error copy renders only in the edit path when a saved trigger's
	// action = 'commented' and the flag is off, since the author already
	// committed to the shape and needs to know the trigger is unshipped.

	// Workspace settings
	const settings = workspace.settings as Record<string, unknown>
	const fieldDefs =
		(settings?.field_definitions as Record<string, FieldDefinition[]> | undefined)?.[entityType] ??
		[]
	const statuses = (settings?.statuses as Record<string, string[]> | undefined)?.[entityType] ?? []

	// Build grouped event definitions from modules, custom extensions, and connected integrations
	const eventGroups = useMemo(() => {
		const groups: { label: string; events: ProviderEventDefinition[] }[] = []

		const seen = new Set<string>()

		// Module groups (e.g., "Work")
		for (const mod of webModules) {
			const events = mod.objectTypeTabs
				.filter((t) => !seen.has(t.value))
				.map((t) => {
					seen.add(t.value)
					return { entityType: t.value, actions: [...DEFAULT_OBJECT_ACTIONS], label: t.label }
				})
			if (events.length > 0) {
				groups.push({ label: mod.name, events })
			}
		}

		// Custom extension groups
		for (const ext of customExtensions) {
			if (!ext.enabled) continue
			const events = ext.tabs
				.filter((t) => !seen.has(t.value))
				.map((t) => {
					seen.add(t.value)
					return { entityType: t.value, actions: [...DEFAULT_OBJECT_ACTIONS], label: t.label }
				})
			if (events.length > 0) {
				groups.push({ label: ext.name, events })
			}
		}

		// Integration provider groups (e.g., "GitHub", "Linear", "Slack")
		const connectedProviders = new Set(
			(integrations ?? []).filter((i) => i.status === 'active').map((i) => i.provider),
		)
		const connected = (providers ?? []).filter((p) => connectedProviders.has(p.name))
		for (const provider of connected) {
			const events = provider.events.filter((e) => !seen.has(e.entityType))
			for (const e of events) seen.add(e.entityType)
			if (events.length > 0) {
				groups.push({ label: provider.displayName, events })
			}
		}

		return groups
	}, [webModules, customExtensions, providers, integrations])

	const allEvents = useMemo(() => eventGroups.flatMap((g) => g.events), [eventGroups])

	const currentEventDef = allEvents.find((e) => e.entityType === entityType)
	// Comment-action gating: available only for internal object types (matches
	// the internalEntityTypes registry — comments live on `objects`). Non-internal event
	// types (Slack, GitHub, integration providers) never expose `commented`.
	// The pinned 'object' subject (action = commented) is not a module type, so
	// it has no event definition — list the default object actions for it.
	const isPinnedObject = entityType === 'object'
	const rawActions = isPinnedObject ? [...DEFAULT_OBJECT_ACTIONS] : (currentEventDef?.actions ?? [])
	const availableActions = rawActions.filter((a) => {
		if (a !== 'commented') return true
		return isPinnedObject || internalEntityTypes.has(entityType)
	})
	const isInternal = internalEntityTypes.has(entityType)
	// Object triggers can also filter on the item's driver, next to the workspace fields.
	const conditionFieldDefs = useMemo(
		() =>
			isInternal && !fieldDefs.some((f) => f.name === DRIVER_FIELD.name)
				? [...fieldDefs, DRIVER_FIELD]
				: fieldDefs,
		[isInternal, fieldDefs],
	)
	const isSlack = isSlackEntityType(entityType)
	const isCommentedAction = action === 'commented'
	const slackIntegrationId = useMemo(
		() => (integrations ?? []).find((i) => i.provider === 'slack' && i.status === 'active')?.id,
		[integrations],
	)

	// The item's driver needs an item with a driver: only object events have one.
	const itemDriverAllowed =
		type === 'event' && !isSlack && (DEFAULT_OBJECT_ACTIONS as readonly string[]).includes(action)
	const usesItemDriver = targetsItemDriver && itemDriverAllowed

	const isValid =
		name.trim() && prompt.trim() && targetActorId && (type === 'reminder' ? scheduledDate : true)

	// --- Build payload from current form state ---
	const hasAutoCreatedRef = useRef(false)

	const buildPayload = useCallback((): TriggerFormPayload | null => {
		if (!name.trim() || !prompt.trim() || !targetActorId) return null
		if (type === 'reminder' && !scheduledDate) return null

		const userConditions = conditions
			.filter((c) => c.field && c.operator)
			.map((c) =>
				NO_VALUE_OPERATORS.has(c.operator)
					? ({ field: c.field, operator: c.operator } as {
							field: string
							operator: string
							value?: SafeJsonValue
						})
					: c,
			)
		const slackConditions = isSlackEntityType(entityType)
			? slackFiltersToConditions(entityType, slackFilterState)
			: []
		const commentSerialized =
			action === 'commented'
				? commentFilterStateToConfig(commentFilterState)
				: {
						filter: undefined,
						conditions: undefined as
							| { field: string; operator: 'contains'; value: string }[]
							| undefined,
					}
		const commentConditions = commentSerialized.conditions ?? []
		const allConditions = [
			...userConditions,
			...slackConditions,
			...commentConditions,
			...preservedConditions,
		]
		// Pin entity_type = 'object' at save-time for the commented action (spec
		// §5.4 fold 5). Pin is UI-side only — no server rewrite path.
		const effectiveEntityType = action === 'commented' ? 'object' : entityType

		// A saved model stays in the config while the field is hidden, so the flag only hides the field.
		const modelConfig =
			model && model !== AGENT_DEFAULT_MODEL ? { model } : ({} as { model?: string })
		const config =
			type === 'cron'
				? { expression: buildCronExpression(), ...modelConfig }
				: type === 'reminder'
					? {
							scheduled_at: copenhagenWallToInstant(scheduledDate, scheduledTime)?.toISOString(),
							...modelConfig,
						}
					: {
							...modelConfig,
							entity_type: effectiveEntityType,
							action,
							...(fromStatus && fromStatus !== '__any__' && { from_status: fromStatus }),
							...(toStatus && toStatus !== '__any__' && { to_status: toStatus }),
							...(commentSerialized.filter && { filter: commentSerialized.filter }),
							...(allConditions.length > 0 && { conditions: allConditions }),
							...(usesItemDriver && { target: ITEM_DRIVER_TARGET }),
						}

		return {
			name: name.trim(),
			type,
			action_prompt: prompt.trim(),
			target_actor_id: targetActorId,
			config,
			enabled,
		}
	}, [
		name,
		prompt,
		targetActorId,
		enabled,
		type,
		scheduledDate,
		scheduledTime,
		conditions,
		preservedConditions,
		slackFilterState,
		commentFilterState,
		buildCronExpression,
		entityType,
		action,
		fromStatus,
		toStatus,
		usesItemDriver,
		model,
	])

	// --- Auto-create: fire once when form first becomes valid ---
	useEffect(() => {
		if (!onAutoCreate || hasAutoCreatedRef.current || !isValid || !canWrite) return
		const payload = buildPayload()
		if (!payload) return
		hasAutoCreatedRef.current = true
		onAutoCreate(payload)
	}, [isValid, onAutoCreate, buildPayload, canWrite])

	// --- Debounced auto-save for edits ---
	const { showSaved: showSaving, error: autoSaveError } = useAutoSave({
		isActive: isCreated && canWrite,
		isValid: !!isValid,
		buildPayload,
		onSave,
	})

	// A failed auto-save has no other surface — the caller's `error` prop covers
	// create/update mutations it drives itself, not the debounced save.
	const shownError = error ?? autoSaveError

	useEffect(() => {
		onSavedChange?.(showSaving)
	}, [showSaving, onSavedChange])

	// The `⋯` Pause/Resume item lives in the shared header, so the server row is
	// the source of truth for enabled — resync when it changes under us.
	const initialEnabled = initialValues?.enabled
	useEffect(() => {
		if (initialEnabled !== undefined) setEnabled(initialEnabled)
	}, [initialEnabled])

	// When the trigger record arrives after the form has already mounted (e.g.
	// deep-linked into a not-yet-cached trigger), useState's one-shot initializer
	// leaves the agent select stuck on `agents[0]` — which reads as "Workspace
	// Driver" (or whatever the alphabetical first agent is), not the trigger's
	// actual target. Same adopted-value guard as `name` above so the user's own
	// edits aren't clobbered by their own autosave round-trip.
	const savedTargetActorId = initialValues?.targetActorId
	const adoptedTargetActorIdRef = useRef(savedTargetActorId)
	useEffect(() => {
		if (savedTargetActorId === undefined || savedTargetActorId === adoptedTargetActorIdRef.current)
			return
		adoptedTargetActorIdRef.current = savedTargetActorId
		setTargetActorId(savedTargetActorId)
	}, [savedTargetActorId])

	// Same guard for the item's driver choice, which lives in the config. A change of
	// action that makes it unavailable falls back to the agent in the select.
	const adoptedItemDriverRef = useRef(savedItemDriver)
	useEffect(() => {
		if (savedItemDriver === adoptedItemDriverRef.current) return
		adoptedItemDriverRef.current = savedItemDriver
		setTargetsItemDriver(savedItemDriver)
	}, [savedItemDriver])
	useEffect(() => {
		if (targetsItemDriver && !itemDriverAllowed) {
			setTargetsItemDriver(false)
			setTargetActorId(agents[0]?.id ?? '')
		}
	}, [targetsItemDriver, itemDriverAllowed, agents])

	// Two rename paths coexist by decision: this field's debounced autosave, and
	// the language bar below (which hands the utterance to an agent that may
	// rename the trigger server-side). If a rename lands while this field is
	// focused or dirty, the saved value wins — otherwise the next autosave would
	// write the stale local name straight back over the rename that just landed.
	// Keyed off the last value we adopted, not off the current field, so the
	// field's own saves round-trip without re-triggering a reset.
	const savedName = initialValues?.name
	const adoptedNameRef = useRef(savedName)
	useEffect(() => {
		if (savedName === undefined || savedName === adoptedNameRef.current) return
		adoptedNameRef.current = savedName
		setName(savedName)
	}, [savedName])

	const handleEntityTypeChange = (val: string) => {
		setEntityType(val)
		const def = allEvents.find((e) => e.entityType === val)
		if (def?.actions.length) setAction(def.actions[0])
		setFromStatus('__any__')
		setToStatus('__any__')
		setConditions([])
		setSlackFilterState(EMPTY_SLACK_FILTER_STATE)
		setCommentFilterState(EMPTY_COMMENT_FILTER_STATE)
	}

	// entity_type = 'object' is only valid for action = commented, so leaving
	// commented while pinned resets Subject to the create-flow default rather
	// than saving a trigger that can never match.
	const handleActionChange = (val: string) => {
		setAction(val)
		if (val !== 'commented' && entityType === 'object') {
			setEntityType(DEFAULT_ENTITY_TYPE)
			setFromStatus('__any__')
			setToStatus('__any__')
			setConditions([])
			setCommentFilterState(EMPTY_COMMENT_FILTER_STATE)
		}
	}

	// UI-side pin per spec §5.4 fold 5 — action = commented locks Subject to
	// entity_type = 'object'. Fires from an effect (not inside setAction) so an
	// edit form loading a commented trigger against a non-object entity_type
	// self-heals to the pinned value before autosave sees it. NO server-side
	// rewrite — silent server rewrites are exactly the failure mode bet #8
	// exists to kill.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only re-run on action change
	useEffect(() => {
		if (action === 'commented' && entityType !== 'object') {
			setEntityType('object')
		}
	}, [action])

	// Integration-sourced event types (GitHub, Linear, …) have no workspace
	// field definitions — their conditions address the event payload by path
	// (`action`, `pull_request.merged`), the same shape the Slack filters write
	// and `evaluateConditions` already resolves. So a missing field-def list
	// means a free-text field, not a disabled section.
	const addCondition = () => {
		const first = conditionFieldDefs[0]
		const ops = first
			? (OPERATORS_BY_TYPE[first.type] ?? OPERATORS_BY_TYPE.text)
			: OPERATORS_BY_TYPE.text
		setConditions([
			...conditions,
			{ id: crypto.randomUUID(), field: first?.name ?? '', operator: ops[0].value, value: '' },
		])
	}

	const updateCondition = (index: number, updates: Partial<ConditionRow>) => {
		setConditions(conditions.map((c, i) => (i === index ? { ...c, ...updates } : c)))
	}

	const removeCondition = (index: number) => {
		setConditions(conditions.filter((_, i) => i !== index))
	}

	// Fired count has no column on the trigger row — derive it from the sessions
	// this trigger actually dispatched, so the meta line never invents a number.
	const firedCount = useMemo(
		() => (sessions ?? []).filter((s) => s.triggerId === initialValues?.id).length,
		[sessions, initialValues?.id],
	)
	const scheduleFailed = enabled && Boolean(registrationFailed)
	const inBackoff = enabled && !scheduleFailed && Boolean(backoffUntil)
	const firedLine =
		firedCount === 0 ? 'never fired' : `fired ${firedCount} time${firedCount === 1 ? '' : 's'}`
	const agentName = usesItemDriver
		? ITEM_DRIVER_LABEL
		: agents.find((a) => a.id === targetActorId)?.name
	const sourceLabel = isSlack ? 'Slack' : null

	// `writes` / `stops_for_you` / `skill` are open `config` fields — nothing
	// writes them today, so each section is gated on its own presence exactly
	// like the mockup's tdWritesShow / tdAskShow / tdSkillShow.
	const skillName = typeof initConfig.skill === 'string' ? initConfig.skill : null
	const writes = Array.isArray(initConfig.writes)
		? (initConfig.writes as { act?: unknown; type?: unknown; state?: unknown }[])
		: []
	const stopsForYou = typeof initConfig.stops_for_you === 'string' ? initConfig.stops_for_you : null

	// Author + mentioned-actor pickers in CommentFilters read the full workspace
	// actor list (humans + agents), so the readback must resolve names from that
	// same list — the type-filtered `agents` prop would drop the clause silently
	// for any human author or mention. Reuses CommentFilters' cached query.
	const { data: allActors } = useActors(workspaceId, { enabled: true })
	const commentAuthorName = commentFilterState.authorId
		? allActors?.find((a) => a.id === commentFilterState.authorId)?.name
		: undefined
	const commentMentionedActorName = commentFilterState.mentionedActorId
		? allActors?.find((a) => a.id === commentFilterState.mentionedActorId)?.name
		: undefined

	const summary = buildTriggerSummary({
		type,
		name,
		entityType,
		action,
		fromStatus,
		toStatus,
		agentName,
		frequency,
		hour,
		minute,
		dayOfWeek,
		dayOfMonth,
		scheduledDate,
		scheduledTime,
		commentFilter: action === 'commented' ? commentFilterState : undefined,
		commentAuthorName,
		commentMentionedActorName,
	})

	const triggerId = initialValues?.id
	// Suggestion chips are the zero state of the language bar: they only stand
	// in for a transcript that isn't there yet (mockup 1821–1827). Shares the
	// `events.byEntity` cache entry TriggerHistory already reads, so gating on
	// it costs no extra request — and shares its predicate, so the chips stand
	// down exactly when CHANGES appears, not when the trigger's own `created`
	// event lands.
	const { data: triggerEvents } = useEntityEvents(workspaceId, triggerId ?? '')
	const hasChanges = (triggerEvents ?? []).some((e) => isTriggerChange(e, triggerId ?? ''))

	const handleUtterance = useCallback(
		async (_content: string) => {
			if (!canWrite) return
			// An in-place language patch has no backend contract yet — hand the
			// utterance to a chat with this trigger attached, the same way loop
			// detail does, so the operator's words still reach an agent.
			navigate({
				to: '/$workspaceId/chats/new',
				params: { workspaceId },
				search: {
					objectId: triggerId,
					objectTitle: name || undefined,
					objectType: 'trigger',
				},
			})
		},
		[navigate, workspaceId, triggerId, name, canWrite],
	)

	return (
		// A viewer gets the whole form read-only: a disabled fieldset switches off
		// every field, picker and button inside it.
		<fieldset
			disabled={!canWrite}
			className="mx-auto w-full min-w-0 max-w-[700px] border-0 px-4 pb-6 sm:px-0"
		>
			{agents.length === 0 && (
				<div className="mb-4 rounded-lg bg-warning/10 px-3 py-2 text-sm text-warning">
					No agents available. Create an agent first before setting up triggers.
				</div>
			)}

			{/* Name — still editable in place. The mockup's h1 is static because
			    renaming is meant to happen through the language bar, but that bar
			    can only hand off to a chat today, so removing this would leave the
			    app with no way to rename a trigger at all. */}
			<ViewerTooltip className="block w-full">
				<textarea
					value={name}
					onChange={(e) => {
						setName(e.target.value)
						e.target.style.height = 'auto'
						e.target.style.height = `${e.target.scrollHeight}px`
					}}
					placeholder="Trigger name"
					aria-label="Trigger name"
					// biome-ignore lint/a11y/noAutofocus: focus title on create
					autoFocus={!initialValues}
					rows={1}
					className="w-full resize-none overflow-hidden border-none bg-transparent p-0 text-[26px] font-bold leading-tight tracking-[-0.025em] text-foreground outline-none focus:outline-none"
					ref={(el) => {
						if (el) {
							el.style.height = 'auto'
							el.style.height = `${el.scrollHeight}px`
						}
					}}
				/>
			</ViewerTooltip>

			{/* Meta row (mockup 1604–1609) */}
			<div className="mt-3 flex flex-wrap items-center gap-2">
				<span className="inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-md bg-brand-subtle px-2.5 font-mono text-[9px] font-bold uppercase tracking-[0.09em] text-brand-subtle-foreground">
					{TRIGGER_TYPE_INFO[type].label}
				</span>
				{sourceLabel && (
					<span className="inline-flex h-[22px] shrink-0 items-center rounded-md bg-secondary px-2.5 font-mono text-[9px] font-bold uppercase tracking-[0.09em] text-secondary-foreground">
						{sourceLabel}
					</span>
				)}
				{agentName && (
					<span className="inline-flex shrink-0 items-center gap-1.5">
						{!usesItemDriver && <ActorAvatar id={targetActorId} name={agentName} type="agent" />}
						<span className="text-[11.5px] font-semibold text-muted-foreground">{agentName}</span>
					</span>
				)}
				<span className="text-[11.5px] text-muted-foreground">
					{isCreated ? firedLine : 'not created yet'}
					{initialValues?.updatedAt && (
						<>
							{' · updated '}
							<RelativeTime date={initialValues.updatedAt} />
						</>
					)}
					{' · '}
					{ownerFlow ? (
						<Link
							to="/$workspaceId/loops/$loopId"
							params={{ workspaceId, loopId: ownerFlow.id }}
							className="font-semibold text-foreground hover:underline"
						>
							{ownerFlow.name ?? 'Untitled flow'}
						</Link>
					) : (
						'not tied to a flow'
					)}
				</span>
			</div>

			{/* TRIGGER TYPE */}
			<section className="mt-6">
				<h2 className="eyebrow">TRIGGER TYPE</h2>
				<RadioGroup
					value={type}
					onValueChange={(v) => setType(v as 'cron' | 'event' | 'reminder')}
					aria-label="Trigger type"
					className="mt-2.5 inline-flex max-w-full flex-wrap overflow-hidden rounded-lg border border-border bg-card"
				>
					{(['event', 'cron', 'reminder'] as const).map((t) => {
						const info = TRIGGER_TYPE_INFO[t]
						const Icon = info.icon
						const selected = type === t
						const id = `trigger-type-${t}`
						return (
							<label
								key={t}
								htmlFor={id}
								className={cn(
									'inline-flex min-h-11 cursor-pointer items-center gap-1.5 border-r border-border px-3.5 text-[12.5px] font-semibold transition-colors last:border-r-0 sm:min-h-8',
									selected
										? 'bg-primary text-primary-foreground'
										: 'bg-card text-muted-foreground hover:bg-muted hover:text-foreground',
								)}
							>
								<RadioGroupItem id={id} value={t} className="sr-only" />
								<Icon size={14} aria-hidden="true" />
								{info.label}
							</label>
						)
					})}
				</RadioGroup>
				<p className="mt-2.5 text-[11.5px] leading-relaxed text-muted-foreground">
					{TRIGGER_TYPE_INFO[type].description}
				</p>
			</section>

			{/* Live read-back sentence, directly under the type so each choice below
			    visibly rewrites it (v3) */}
			<section
				aria-live="polite"
				className="mt-4 flex items-start gap-2.5 rounded-xl border border-border bg-card px-3.5 py-3"
			>
				<span
					aria-hidden="true"
					className="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border border-border-strong text-[9.5px] font-bold text-muted-foreground"
				>
					i
				</span>
				<div>
					<p className="eyebrow mb-1">What happens</p>
					<p className="text-[12.5px] leading-relaxed text-foreground">{summary}</p>
				</div>
			</section>

			{type === 'cron' && (
				<section className="mt-6">
					<h2 className="eyebrow">SCHEDULE</h2>
					<CronScheduleBuilder
						frequency={frequency}
						minute={minute}
						hour={hour}
						dayOfWeek={dayOfWeek}
						dayOfMonth={dayOfMonth}
						onFrequencyChange={setFrequency}
						onMinuteChange={setMinute}
						onHourChange={setHour}
						onDayOfWeekChange={setDayOfWeek}
						onDayOfMonthChange={setDayOfMonth}
					/>
				</section>
			)}

			{type === 'reminder' && (
				<section className="mt-6">
					<h2 className="eyebrow">WHEN TO FIRE</h2>
					<div className="mt-2.5 flex flex-col gap-2 sm:flex-row">
						<Input
							type="date"
							value={scheduledDate}
							onChange={(e) => setScheduledDate(e.target.value)}
							aria-label="Date"
							className="min-h-11 flex-1 sm:min-h-10"
						/>
						<Input
							type="time"
							value={scheduledTime}
							onChange={(e) => setScheduledTime(e.target.value)}
							aria-label="Time"
							className="min-h-11 w-full sm:min-h-10 sm:w-[130px]"
						/>
					</div>
					<p className="mt-2.5 text-[11.5px] text-muted-foreground">
						Fires once, then stops. Nothing repeats.
					</p>
				</section>
			)}

			{type === 'event' && (
				<>
					<section className="mt-6">
						<h2 className="eyebrow">WHEN THIS HAPPENS</h2>
						<div className="mt-2.5 flex max-w-[500px] flex-wrap gap-2.5">
							<FieldColumn label="Subject" htmlFor="trigger-subject">
								{isCommentedAction ? (
									<div
										id="trigger-subject"
										title="Comment triggers fire on any item type; use the on-target-type filter below to narrow."
										aria-label="Subject pinned to Any item"
										className="flex min-h-11 w-full items-center rounded-md border border-border bg-muted px-3 text-[12.5px] font-semibold text-muted-foreground sm:min-h-9"
									>
										Any item
									</div>
								) : (
									<Select value={entityType} onValueChange={handleEntityTypeChange}>
										<SelectTrigger id="trigger-subject" className="min-h-11 w-full sm:min-h-9">
											<SelectValue placeholder="Select an entity type" />
										</SelectTrigger>
										<SelectContent className="max-h-[300px]">
											{eventGroups.map((group) => (
												<SelectGroup key={group.label}>
													<SelectLabel>{group.label}</SelectLabel>
													{group.events.map((e) => (
														<SelectItem key={e.entityType} value={e.entityType}>
															{e.label}
														</SelectItem>
													))}
												</SelectGroup>
											))}
										</SelectContent>
									</Select>
								)}
							</FieldColumn>
							<FieldColumn label="Changes to" htmlFor="trigger-action">
								<Select value={action} onValueChange={handleActionChange}>
									<SelectTrigger id="trigger-action" className="min-h-11 w-full sm:min-h-9">
										<SelectValue placeholder="Select an action" />
									</SelectTrigger>
									<SelectContent>
										{availableActions.map((a) => (
											<SelectItem key={a} value={a}>
												<span className="inline-flex items-center gap-2">
													{OBJECT_ACTION_LABEL[a as keyof typeof OBJECT_ACTION_LABEL] ?? a}
													{NEW_RIBBON_ACTIONS.has(a) && (
														<span
															aria-label="NEW"
															className="inline-flex h-4 items-center rounded-sm bg-brand-subtle px-1 font-mono text-[9px] font-bold uppercase tracking-[0.09em] text-brand-subtle-foreground"
														>
															NEW
														</span>
													)}
												</span>
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</FieldColumn>
						</div>
						{isCommentedAction && (
							<div
								role="note"
								className="mt-2.5 rounded-xl border border-ask-border bg-ask-surface px-3.5 py-3 text-[12.5px] leading-relaxed text-foreground"
							>
								Comments where an agent is @mentioned already auto-dispatch that agent. This trigger
								runs in addition, not instead.
							</div>
						)}
					</section>

					{isCommentedAction && (
						<CommentFilters
							workspaceId={workspaceId}
							value={commentFilterState}
							onChange={setCommentFilterState}
						/>
					)}

					{action === 'status_changed' && statuses.length > 0 && (
						<section className="mt-5">
							<h2 className="eyebrow">STATUS TRANSITION</h2>
							<div className="mt-2.5 flex max-w-[500px] flex-col gap-2.5 sm:flex-row">
								<FieldColumn label="From" htmlFor="trigger-from-status">
									<Select value={fromStatus} onValueChange={setFromStatus}>
										<SelectTrigger id="trigger-from-status" className="min-h-11 w-full sm:min-h-9">
											<SelectValue placeholder="From status (any)" />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="__any__">Any status</SelectItem>
											{statuses.map((s) => (
												<SelectItem key={s} value={s}>
													{s}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</FieldColumn>
								<FieldColumn label="To" htmlFor="trigger-to-status">
									<Select value={toStatus} onValueChange={setToStatus}>
										<SelectTrigger id="trigger-to-status" className="min-h-11 w-full sm:min-h-9">
											<SelectValue placeholder="To status (any)" />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="__any__">Any status</SelectItem>
											{statuses.map((s) => (
												<SelectItem key={s} value={s}>
													{s}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</FieldColumn>
							</div>
						</section>
					)}

					{/* Any event trigger gets conditions (mockup 1698–1710), not just
					    the ones backed by workspace field definitions. */}
					<section className="mt-5">
						<h2 className="eyebrow">ADDITIONAL CONDITIONS</h2>
						<div className="mt-2.5 flex flex-col gap-2">
							{conditions.length > 0 && (
								<div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
									{conditions.map((condition, index) => (
										<ConditionEditor
											key={condition.id}
											condition={condition}
											fieldDefs={conditionFieldDefs}
											actors={allActors ?? []}
											onChange={(updates) => updateCondition(index, updates)}
											onRemove={() => removeCondition(index)}
										/>
									))}
								</div>
							)}
							<Button
								variant="ghost"
								size="sm"
								onClick={addCondition}
								className="min-h-11 w-fit border border-dashed border-border font-semibold text-muted-foreground hover:border-border-strong hover:text-foreground sm:min-h-8"
							>
								<Plus size={14} className="mr-1.5" />
								Add condition
							</Button>
							{fieldDefs.length === 0 && (
								<p className="text-xs text-muted-foreground">
									{isInternal
										? `No properties defined for ${entityType}s — configure properties in settings.`
										: 'Name a field on the event payload, e.g. action or pull_request.merged.'}
								</p>
							)}
						</div>
					</section>
				</>
			)}

			{/* WHERE IT LISTENS */}
			{type === 'event' && isSlack && (
				<section className="mt-6">
					<h2 className="eyebrow">WHERE IT LISTENS</h2>
					<SlackTriggerSetupStatus
						trigger={initialValues}
						integrationId={slackIntegrationId}
						workspaceId={workspaceId}
					/>
					<div className="mt-2.5 rounded-xl border border-border bg-card px-3.5 py-3">
						<div className="flex flex-wrap items-center gap-2.5">
							<span className="text-[12.5px] font-bold text-foreground">Slack</span>
							<span
								className={cn(
									'text-[11px] font-semibold',
									slackIntegrationId ? 'text-success' : 'text-muted-foreground',
								)}
							>
								{slackIntegrationId ? 'connected' : 'not connected'}
							</span>
							<span className="min-w-0 text-[11.5px] text-muted-foreground">
								Only matching Slack events are forwarded to the agent.
							</span>
						</div>
						<div className="mt-3 border-t border-border pt-3">
							<SlackFilters
								entityType={entityType}
								integrationId={slackIntegrationId}
								workspaceId={workspaceId}
								value={slackFilterState}
								onChange={setSlackFilterState}
							/>
						</div>
					</div>
				</section>
			)}

			{/* DO THIS */}
			<section className="mt-6">
				<div className="flex flex-wrap items-center gap-2.5">
					<h2 className="eyebrow">DO THIS</h2>
					{skillName && (
						<span className="rounded-md border border-border bg-card px-2 py-0.5 font-mono text-[10px] font-semibold text-muted-foreground">
							skill · {skillName}
						</span>
					)}
				</div>
				<Textarea
					value={prompt}
					onChange={(e) => setPrompt(e.target.value)}
					placeholder="Describe what the agent should do when this trigger fires..."
					aria-label="What the agent should do"
					className="mt-2.5 min-h-[104px]"
				/>
			</section>

			{/* USING THIS AGENT */}
			{agents.length > 0 && (
				<section className="mt-5">
					<h2 className="eyebrow">USING THIS AGENT</h2>
					<div className="mt-2.5 max-w-[280px]">
						<FieldColumn label="Agent" htmlFor="trigger-agent">
							<Select
								value={usesItemDriver ? ITEM_DRIVER_OPTION : targetActorId}
								onValueChange={(value) => {
									setTargetsItemDriver(value === ITEM_DRIVER_OPTION)
									if (value !== ITEM_DRIVER_OPTION) setTargetActorId(value)
								}}
							>
								<SelectTrigger id="trigger-agent" className="min-h-11 w-full sm:min-h-9">
									<SelectValue placeholder="Select an agent..." />
								</SelectTrigger>
								<SelectContent>
									{itemDriverAllowed && (
										<SelectItem value={ITEM_DRIVER_OPTION}>{ITEM_DRIVER_LABEL}</SelectItem>
									)}
									{agents.map((a) => (
										<SelectItem key={a.id} value={a.id}>
											{a.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</FieldColumn>
					</div>
				</section>
			)}

			{/* MODEL */}
			{showModelField && agents.length > 0 && (
				<section className="mt-5">
					<h2 className="eyebrow">MODEL</h2>
					<div className="mt-2.5 max-w-[280px]">
						<FieldColumn label="Model" htmlFor="trigger-model">
							<Select value={model} onValueChange={setModel}>
								<SelectTrigger id="trigger-model" className="min-h-11 w-full sm:min-h-9">
									<SelectValue placeholder="Agent default" />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value={AGENT_DEFAULT_MODEL}>Agent default</SelectItem>
									{/* A stored model the workspace can no longer run still shows, so it can be cleared. */}
									{model !== AGENT_DEFAULT_MODEL &&
										!runnableModels?.some((m) => m.id === model) && (
											<SelectItem value={model}>{model}</SelectItem>
										)}
									{runnableModels?.map((m) => (
										<SelectItem key={m.id} value={m.id}>
											{m.displayName}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</FieldColumn>
					</div>
				</section>
			)}

			{/* WHAT IT WRITES */}
			{writes.length > 0 && (
				<section className="mt-5">
					<h2 className="eyebrow">WHAT IT WRITES</h2>
					<div className="mt-2.5 flex flex-wrap gap-2">
						{writes.map((w, i) => (
							<span
								// biome-ignore lint/suspicious/noArrayIndexKey: config-derived list with no stable id
								key={i}
								className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1"
							>
								<span className="text-[11.5px] text-muted-foreground">{String(w.act ?? '')}</span>
								{typeof w.type === 'string' && <TypeBadge type={w.type} />}
								{typeof w.state === 'string' && <StatusBadge status={w.state} />}
							</span>
						))}
					</div>
				</section>
			)}

			{/* IT STOPS FOR YOU WHEN */}
			{stopsForYou && (
				<section className="mt-5">
					<h2 className="eyebrow">IT STOPS FOR YOU WHEN</h2>
					<p className="mt-2.5 rounded-xl border border-ask-border bg-ask-surface px-3.5 py-3 text-[12.5px] leading-relaxed text-foreground">
						{stopsForYou}
					</p>
				</section>
			)}

			{isCreated && initialValues && (
				<TriggerHistory workspaceId={workspaceId} triggerId={initialValues.id} />
			)}

			{/* Status pill + text toggle (mockup 1813–1816) */}
			{isCreated && (
				<div className="mt-6 flex flex-wrap items-center gap-3">
					<span
						className={cn(
							'inline-flex h-[26px] items-center gap-1.5 rounded-full px-3 text-[11.5px] font-semibold',
							scheduleFailed
								? 'bg-destructive/10 text-destructive'
								: inBackoff
									? 'bg-warning/10 text-warning'
									: enabled
										? 'bg-success/10 text-success'
										: 'bg-muted text-muted-foreground',
						)}
					>
						<span
							aria-hidden="true"
							className={cn(
								'size-1.5 rounded-full',
								scheduleFailed
									? 'bg-destructive'
									: inBackoff
										? 'bg-warning'
										: enabled
											? 'bg-success'
											: 'bg-muted-foreground',
							)}
						/>
						{scheduleFailed
							? 'Schedule not registered'
							: inBackoff
								? `In backoff until ${new Date(backoffUntil as string).toLocaleString(uiLocale(), {
										month: 'short',
										day: 'numeric',
										hour: '2-digit',
										minute: '2-digit',
									})}`
								: enabled
									? 'Enabled'
									: 'Disabled'}
					</span>
					<ViewerTooltip>
						<Button
							variant="outline"
							size="sm"
							className="min-h-11 sm:min-h-9"
							disabled={!canWrite}
							onClick={() => {
								setEnabled(!enabled)
								onToggleEnabled?.()
							}}
						>
							{enabled ? 'Disable' : 'Enable'}
						</Button>
					</ViewerTooltip>
				</div>
			)}

			{shownError && (
				<div className="mt-4 rounded-lg bg-error/10 px-3 py-2 text-sm text-error">
					{shownError.message || 'Something went wrong'}
				</div>
			)}

			{/* Sticky language edit bar (mockup 1818–1837) */}
			<div className={`pointer-events-none sticky bottom-0 z-10 mt-7 ${FLOATING_CONTROLS}`}>
				<div className="pb-[max(0.625rem,env(safe-area-inset-bottom))]">
					{isCreated && !hasChanges && (
						<div className="flex flex-wrap gap-1.5 pb-2.5" aria-label="Suggested changes">
							{UTTERANCE_SUGGESTIONS.map((suggestion) => (
								<ViewerTooltip key={suggestion}>
									<Button
										variant="ghost"
										size="sm"
										className="h-[26px] rounded-full border border-dashed border-border px-3 text-[11.5px] font-semibold text-muted-foreground hover:border-border-strong hover:text-foreground"
										disabled={!canWrite}
										onClick={() => void handleUtterance(suggestion)}
									>
										{suggestion}
									</Button>
								</ViewerTooltip>
							))}
						</div>
					)}
					<ViewerTooltip className="block w-full">
						<Composer
							workspaceId={workspaceId}
							onSend={handleUtterance}
							disabled={!isCreated || !canWrite}
							pending={false}
							surface="pulse-bar"
							placeholder={canWrite ? 'Say what should change…' : VIEWER_READ_ONLY_MESSAGE}
							selection={EMPTY_CHAT_SELECTION}
							onRemoveAgent={() => {}}
							onRemoveObject={() => {}}
							onRemoveNotification={() => {}}
							onRemoveFile={() => {}}
							textareaLabel="Say what should change about this trigger"
						/>
					</ViewerTooltip>
					<p className="mt-1.5 text-[11px] text-muted-foreground">
						Say what should change — it edits the trigger above
					</p>
				</div>
			</div>
		</fieldset>
	)
}

/** Labelled 36px control column — mockup 1631's `flex:1 1 180px;min-width:148px`. */
function FieldColumn({
	label,
	htmlFor,
	children,
}: { label: string; htmlFor: string; children: React.ReactNode }) {
	return (
		<div className="flex min-w-[148px] flex-1 basis-[180px] flex-col gap-1.5">
			<Label htmlFor={htmlFor} className="text-[10.5px] font-normal text-muted-foreground">
				{label}
			</Label>
			{children}
		</div>
	)
}

// --- Sub-components ---

function ConditionEditor({
	condition,
	fieldDefs,
	actors,
	onChange,
	onRemove,
}: {
	condition: ConditionRow
	fieldDefs: FieldDefinition[]
	actors: { id: string; name: string; type: string }[]
	onChange: (updates: Partial<ConditionRow>) => void
	onRemove: () => void
}) {
	const fieldDef = fieldDefs.find((f) => f.name === condition.field)
	const fieldType = fieldDef?.type ?? 'text'
	const operators = OPERATORS_BY_TYPE[fieldType] ?? OPERATORS_BY_TYPE.text
	const needsValue = !NO_VALUE_OPERATORS.has(condition.operator)

	const handleFieldChange = (newField: string) => {
		const def = fieldDefs.find((f) => f.name === newField)
		const newType = def?.type ?? 'text'
		const newOps = OPERATORS_BY_TYPE[newType] ?? OPERATORS_BY_TYPE.text
		onChange({ field: newField, operator: newOps[0].value, value: '' })
	}

	return (
		<div className="flex flex-wrap items-center gap-1.5 px-3 py-2">
			{fieldDefs.length === 0 ? (
				<Input
					value={condition.field}
					onChange={(e) => onChange({ field: e.target.value })}
					placeholder="event field"
					aria-label="Condition field"
					className="min-h-11 w-40 font-mono text-xs sm:min-h-8"
				/>
			) : (
				<Select value={condition.field} onValueChange={handleFieldChange}>
					<SelectTrigger aria-label="Condition field" className="min-h-11 sm:min-h-8">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{fieldDefs.map((f) => (
							<SelectItem key={f.name} value={f.name}>
								{f.label ?? f.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			)}

			<Select
				value={condition.operator}
				onValueChange={(op) => onChange({ operator: op as ConditionOperator, value: '' })}
			>
				<SelectTrigger className="min-h-11 sm:min-h-8">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{operators.map((op) => (
						<SelectItem key={op.value} value={op.value}>
							{op.label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>

			{needsValue && (
				<ConditionValueInput
					fieldDef={fieldDef}
					actors={actors}
					conditionId={condition.id}
					operator={condition.operator}
					value={condition.value}
					onChange={(value) => onChange({ value })}
				/>
			)}

			<Button
				variant="ghost"
				size="icon"
				className="min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-error sm:min-h-9 sm:min-w-9"
				onClick={onRemove}
				aria-label="Remove condition"
			>
				<X size={14} />
			</Button>
		</div>
	)
}

function ConditionValueInput({
	fieldDef,
	actors,
	conditionId,
	operator,
	value,
	onChange,
}: {
	fieldDef?: FieldDefinition
	actors: { id: string; name: string; type: string }[]
	conditionId: string
	operator: string
	value: SafeJsonValue
	onChange: (value: SafeJsonValue) => void
}) {
	const fieldType = fieldDef?.type ?? 'text'

	if (operator === 'within_days') {
		return (
			<Input
				type="number"
				min={1}
				value={String(value ?? '')}
				onChange={(e) => onChange(Number(e.target.value))}
				placeholder="days"
				className="min-h-11 w-20 text-xs sm:min-h-8"
			/>
		)
	}

	if (fieldType === 'actor') {
		return (
			<div className="w-48">
				<ActorAutocomplete
					id={`condition-actor-${conditionId}`}
					actors={actors}
					selectedId={typeof value === 'string' && value ? value : null}
					placeholder="Pick a person or agent"
					ariaLabel="Pick a person or agent"
					onChange={(id) => onChange(id ?? '')}
				/>
			</div>
		)
	}

	if (fieldType === 'enum' && fieldDef?.values) {
		return (
			<Select value={String(value ?? '')} onValueChange={onChange}>
				<SelectTrigger className="min-h-11 sm:min-h-8">
					<SelectValue placeholder="Select..." />
				</SelectTrigger>
				<SelectContent>
					{fieldDef.values.map((v) => (
						<SelectItem key={v} value={v}>
							{v}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		)
	}

	if (fieldType === 'boolean') {
		return (
			<Select value={String(value ?? 'true')} onValueChange={(v) => onChange(v === 'true')}>
				<SelectTrigger className="min-h-11 sm:min-h-8">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="true">Yes</SelectItem>
					<SelectItem value="false">No</SelectItem>
				</SelectContent>
			</Select>
		)
	}

	if (fieldType === 'date') {
		return (
			<Input
				type="date"
				value={String(value ?? '')}
				onChange={(e) => onChange(e.target.value)}
				className="min-h-11 w-36 text-xs sm:min-h-8"
			/>
		)
	}

	if (fieldType === 'number') {
		return (
			<Input
				type="number"
				value={String(value ?? '')}
				onChange={(e) => onChange(Number(e.target.value))}
				className="min-h-11 w-24 text-xs sm:min-h-8"
			/>
		)
	}

	return (
		<Input
			type="text"
			value={String(value ?? '')}
			onChange={(e) => onChange(e.target.value)}
			placeholder="value"
			className="min-h-11 w-32 text-xs sm:min-h-8"
		/>
	)
}

function CronScheduleBuilder({
	frequency,
	minute,
	hour,
	dayOfWeek,
	dayOfMonth,
	onFrequencyChange,
	onMinuteChange,
	onHourChange,
	onDayOfWeekChange,
	onDayOfMonthChange,
}: {
	frequency: 'hourly' | 'daily' | 'weekly' | 'monthly'
	minute: string
	hour: string
	dayOfWeek: string
	dayOfMonth: string
	onFrequencyChange: (v: 'hourly' | 'daily' | 'weekly' | 'monthly') => void
	onMinuteChange: (v: string) => void
	onHourChange: (v: string) => void
	onDayOfWeekChange: (v: string) => void
	onDayOfMonthChange: (v: string) => void
}) {
	return (
		<div className="space-y-3">
			<div className="flex flex-wrap gap-2">
				{(['hourly', 'daily', 'weekly', 'monthly'] as const).map((f) => (
					<Button
						key={f}
						variant={frequency === f ? 'default' : 'secondary'}
						size="sm"
						className="min-h-11 sm:min-h-9"
						onClick={() => onFrequencyChange(f)}
					>
						{f.charAt(0).toUpperCase() + f.slice(1)}
					</Button>
				))}
			</div>

			<div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
				{frequency === 'monthly' && (
					<>
						<span>on day</span>
						<Select value={dayOfMonth} onValueChange={onDayOfMonthChange}>
							<SelectTrigger className="min-h-11 sm:min-h-8">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{DAYS_OF_MONTH.map((d) => (
									<SelectItem key={d.value} value={d.value}>
										{d.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</>
				)}

				{frequency === 'weekly' && (
					<>
						<span>on</span>
						<Select value={dayOfWeek} onValueChange={onDayOfWeekChange}>
							<SelectTrigger className="min-h-11 sm:min-h-8">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{DAYS_OF_WEEK.map((d) => (
									<SelectItem key={d.value} value={d.value}>
										{d.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</>
				)}

				{frequency !== 'hourly' && (
					<>
						<span>at</span>
						<Select value={hour} onValueChange={onHourChange}>
							<SelectTrigger className="min-h-11 sm:min-h-8">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{HOURS.map((h) => (
									<SelectItem key={h.value} value={h.value}>
										{h.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</>
				)}

				{frequency === 'hourly' && (
					<>
						<span>at minute</span>
						<Select value={minute} onValueChange={onMinuteChange}>
							<SelectTrigger className="min-h-11 sm:min-h-8">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{MINUTES.map((m) => (
									<SelectItem key={m.value} value={m.value}>
										{m.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</>
				)}
			</div>
		</div>
	)
}
