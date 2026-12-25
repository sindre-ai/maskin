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
import type { TFunction } from 'i18next'
import { Bell, Clock, Plus, X, Zap } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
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

/** Built-in condition field for object triggers. The value is the driver's actor id.
 *  Its label is looked up at render time (see ConditionEditor), so the label here stays unused. */
const DRIVER_FIELD: FieldDefinition = { name: 'driver', type: 'actor' }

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

/** Wording key for each object action option in the "Changes to" dropdown. */
const OBJECT_ACTION_LABEL_KEY: Record<(typeof DEFAULT_OBJECT_ACTIONS)[number], string> = {
	created: 'triggerForm.action.created',
	updated: 'triggerForm.action.updated',
	status_changed: 'triggerForm.action.statusChanged',
	commented: 'triggerForm.action.commented',
}

/**
 * "NEW" ribbon shows next to the commented action for the flag rollout window.
 * The UI spec calls for an auto-fade after ~2 weeks of `flagEnabledForWorkspaceAt`
 * — since that timestamp is not persisted today (§Open questions #3), the
 * ribbon ships without the fade and Developer will remove it in a follow-up
 * once persistence lands. Non-blocking per spec.
 */
const NEW_RIBBON_ACTIONS = new Set<string>(['commented'])

// The label of each operator is looked up at render time: triggerForm.operator.<value>.
const OPERATORS_BY_TYPE: Record<string, { value: ConditionOperator }[]> = {
	text: [
		{ value: 'equals' },
		{ value: 'not_equals' },
		{ value: 'contains' },
		{ value: 'is_set' },
		{ value: 'is_not_set' },
	],
	number: [
		{ value: 'equals' },
		{ value: 'not_equals' },
		{ value: 'greater_than' },
		{ value: 'less_than' },
		{ value: 'is_set' },
		{ value: 'is_not_set' },
	],
	date: [
		{ value: 'before' },
		{ value: 'after' },
		{ value: 'within_days' },
		{ value: 'is_set' },
		{ value: 'is_not_set' },
	],
	enum: [
		{ value: 'equals' },
		{ value: 'not_equals' },
		{ value: 'is_set' },
		{ value: 'is_not_set' },
	],
	boolean: [{ value: 'equals' }, { value: 'is_set' }, { value: 'is_not_set' }],
	actor: [
		{ value: 'equals' },
		{ value: 'not_equals' },
		{ value: 'is_set' },
		{ value: 'is_not_set' },
	],
}

const NO_VALUE_OPERATORS = new Set(['is_set', 'is_not_set'])

// Dashed suggestion chips above the language bar, shown when there is nothing
// to say yet (mockup 1822–1828).
const UTTERANCE_SUGGESTION_KEYS = [
	'triggerForm.suggestion.weekly',
	'triggerForm.suggestion.askFirst',
	'triggerForm.suggestion.otherAgent',
]

const HOURS = Array.from({ length: 24 }, (_, i) => ({
	value: String(i),
	label: `${String(i).padStart(2, '0')}:00`,
}))

const MINUTES = Array.from({ length: 60 }, (_, i) => ({
	value: String(i),
	label: String(i).padStart(2, '0'),
}))

/** Weekday options, Monday first; the names follow the interface language. 7 Jan 2024 is a Sunday. */
function daysOfWeek(): { value: string; label: string }[] {
	return [1, 2, 3, 4, 5, 6, 0].map((day) => ({
		value: String(day),
		label: new Date(2024, 0, 7 + day, 12).toLocaleDateString(uiLocale('en-US'), {
			weekday: 'long',
		}),
	}))
}

const DAYS_OF_MONTH = Array.from({ length: 31 }, (_, i) => ({
	value: String(i + 1),
	label: String(i + 1),
}))

// --- Trigger type descriptions ---

// The label and description of each type are looked up at render time:
// triggerForm.type.<type>.label and triggerForm.type.<type>.description.
const TRIGGER_TYPE_INFO: Record<
	'event' | 'cron' | 'reminder',
	{ icon: typeof Zap; tagline: string }
> = {
	event: {
		icon: Zap,
		tagline: 'Something happens',
	},
	cron: {
		icon: Clock,
		tagline: 'Recurring schedule',
	},
	reminder: {
		icon: Bell,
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

/** A type id in words for a sentence: the three built-in item types follow the language, others stay as they are. */
function entityTypeLabel(entityType: string, t: TFunction<'agents'>): string {
	return entityType === 'bet' || entityType === 'task' || entityType === 'insight'
		? t(`shared:objectType.${entityType}`).toLowerCase()
		: entityType
}

/** "a task" / "an insight" in English; the Danish wording has its own article. */
function withArticle(word: string, t: TFunction<'agents'>): string {
	return t(
		/^[aeiou]/i.test(word) ? 'triggerForm.summary.subjectAn' : 'triggerForm.summary.subjectA',
		{
			entity: entityTypeLabel(word, t),
		},
	)
}

/** The reminder date in the interface language. English keeps the stored yyyy-mm-dd text. */
function formatSummaryDate(isoDate: string): string {
	const locale = uiLocale()
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate)
	if (!locale || !match) return isoDate
	const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12)
	return date.toLocaleDateString(locale, { year: 'numeric', month: 'long', day: 'numeric' })
}

function buildTriggerSummary({
	t,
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
	t: TFunction<'agents'>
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
	const agent = agentName ? `"${agentName}"` : t('triggerForm.summary.assignedAgent')

	if (type === 'event') {
		if (action === 'commented' && commentFilter) {
			// One clause per populated filter, per UI spec §Plain-language
			// readback. Empty filters skip their clause entirely — the
			// deliberate firehose copy renders when nothing is set.
			const clauses: string[] = []
			if (commentFilter.onTargetType !== 'any')
				clauses.push(
					t('triggerForm.summary.clauseOnType', {
						type: entityTypeLabel(commentFilter.onTargetType, t),
					}),
				)
			if (commentAuthorName)
				clauses.push(t('triggerForm.summary.clauseByAuthor', { name: commentAuthorName }))
			if (commentFilter.attention !== null) {
				clauses.push(
					t('triggerForm.summary.clauseAttention', { attention: commentFilter.attention }),
				)
			}
			if (commentMentionedActorName)
				clauses.push(t('triggerForm.summary.clauseMentions', { name: commentMentionedActorName }))
			if (clauses.length === 0) {
				return t('triggerForm.summary.commentAny', { agent })
			}
			return t('triggerForm.summary.commentFiltered', { clauses: clauses.join(' '), agent })
		}
		const subject = withArticle(entityType ?? 'item', t)
		if (action === 'status_changed') {
			const anyStatus = t('triggerForm.summary.anyStatus')
			const from = fromStatus && fromStatus !== '__any__' ? fromStatus : anyStatus
			const to = toStatus && toStatus !== '__any__' ? toStatus : anyStatus
			return t('triggerForm.summary.statusChanged', { subject, from, to, agent })
		}
		if (action === 'created') return t('triggerForm.summary.created', { subject, agent })
		if (action === 'updated') return t('triggerForm.summary.updated', { subject, agent })
		return t('triggerForm.summary.otherAction', { subject, action: action ?? 'modified', agent })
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
			: t('triggerForm.summary.onSchedule')
		return t('triggerForm.summary.cron', { schedule, agent })
	}

	if (type === 'reminder' && scheduledDate) {
		return t('triggerForm.summary.reminder', {
			date: formatSummaryDate(scheduledDate),
			time: scheduledTime ?? '09:00',
			agent,
		})
	}

	return name ? t('triggerForm.summary.named', { name, agent }) : t('triggerForm.summary.configure')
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
	const { t } = useTranslation('agents')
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
		firedCount === 0
			? t('triggerForm.meta.neverFired')
			: t('triggerForm.meta.fired', { count: firedCount })
	const itemDriverLabel = t('triggerForm.itemDriver')
	const agentName = usesItemDriver
		? itemDriverLabel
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
		t,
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
					{t('triggerForm.noAgents')}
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
					placeholder={t('triggerForm.name.label')}
					aria-label={t('triggerForm.name.label')}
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
					{t(`triggerForm.type.${type}.label`)}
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
					{isCreated ? firedLine : t('triggerForm.meta.notCreated')}
					{initialValues?.updatedAt && (
						<>
							{' · '}
							<Trans
								i18nKey="agents:triggerForm.meta.updated"
								components={{ rel: <RelativeTime date={initialValues.updatedAt} /> }}
							/>
						</>
					)}
					{' · '}
					{ownerFlow ? (
						<Link
							to="/$workspaceId/loops/$loopId"
							params={{ workspaceId, loopId: ownerFlow.id }}
							className="font-semibold text-foreground hover:underline"
						>
							{ownerFlow.name ?? t('triggerForm.meta.untitledFlow')}
						</Link>
					) : (
						t('triggerForm.meta.noFlow')
					)}
				</span>
			</div>

			{/* TRIGGER TYPE */}
			<section className="mt-6">
				<h2 className="eyebrow">{t('triggerForm.section.type')}</h2>
				<RadioGroup
					value={type}
					onValueChange={(v) => setType(v as 'cron' | 'event' | 'reminder')}
					aria-label={t('triggerForm.type.ariaLabel')}
					className="mt-2.5 inline-flex max-w-full flex-wrap overflow-hidden rounded-lg border border-border bg-card"
				>
					{(['event', 'cron', 'reminder'] as const).map((triggerType) => {
						const info = TRIGGER_TYPE_INFO[triggerType]
						const Icon = info.icon
						const selected = type === triggerType
						const id = `trigger-type-${triggerType}`
						return (
							<label
								key={triggerType}
								htmlFor={id}
								className={cn(
									'inline-flex min-h-11 cursor-pointer items-center gap-1.5 border-r border-border px-3.5 text-[12.5px] font-semibold transition-colors last:border-r-0 sm:min-h-8',
									selected
										? 'bg-primary text-primary-foreground'
										: 'bg-card text-muted-foreground hover:bg-muted hover:text-foreground',
								)}
							>
								<RadioGroupItem id={id} value={triggerType} className="sr-only" />
								<Icon size={14} aria-hidden="true" />
								{t(`triggerForm.type.${triggerType}.label`)}
							</label>
						)
					})}
				</RadioGroup>
				<p className="mt-2.5 text-[11.5px] leading-relaxed text-muted-foreground">
					{t(`triggerForm.type.${type}.description`)}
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
					<p className="eyebrow mb-1">{t('triggerForm.summary.title')}</p>
					<p className="text-[12.5px] leading-relaxed text-foreground">{summary}</p>
				</div>
			</section>

			{type === 'cron' && (
				<section className="mt-6">
					<h2 className="eyebrow">{t('triggerForm.section.schedule')}</h2>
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
					<h2 className="eyebrow">{t('triggerForm.section.whenToFire')}</h2>
					<div className="mt-2.5 flex flex-col gap-2 sm:flex-row">
						<Input
							type="date"
							value={scheduledDate}
							onChange={(e) => setScheduledDate(e.target.value)}
							aria-label={t('triggerForm.reminder.date')}
							className="min-h-11 flex-1 sm:min-h-10"
						/>
						<Input
							type="time"
							value={scheduledTime}
							onChange={(e) => setScheduledTime(e.target.value)}
							aria-label={t('triggerForm.reminder.time')}
							className="min-h-11 w-full sm:min-h-10 sm:w-[130px]"
						/>
					</div>
					<p className="mt-2.5 text-[11.5px] text-muted-foreground">
						{t('triggerForm.reminder.once')}
					</p>
				</section>
			)}

			{type === 'event' && (
				<>
					<section className="mt-6">
						<h2 className="eyebrow">{t('triggerForm.section.whenThisHappens')}</h2>
						<div className="mt-2.5 flex max-w-[500px] flex-wrap gap-2.5">
							<FieldColumn label={t('triggerForm.event.subject')} htmlFor="trigger-subject">
								{isCommentedAction ? (
									<div
										id="trigger-subject"
										title={t('triggerForm.event.pinnedTitle')}
										aria-label={t('triggerForm.event.pinnedLabel')}
										className="flex min-h-11 w-full items-center rounded-md border border-border bg-muted px-3 text-[12.5px] font-semibold text-muted-foreground sm:min-h-9"
									>
										{t('triggerForm.event.anyItem')}
									</div>
								) : (
									<Select value={entityType} onValueChange={handleEntityTypeChange}>
										<SelectTrigger id="trigger-subject" className="min-h-11 w-full sm:min-h-9">
											<SelectValue placeholder={t('triggerForm.event.subjectPlaceholder')} />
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
							<FieldColumn label={t('triggerForm.event.action')} htmlFor="trigger-action">
								<Select value={action} onValueChange={handleActionChange}>
									<SelectTrigger id="trigger-action" className="min-h-11 w-full sm:min-h-9">
										<SelectValue placeholder={t('triggerForm.event.actionPlaceholder')} />
									</SelectTrigger>
									<SelectContent>
										{availableActions.map((a) => (
											<SelectItem key={a} value={a}>
												<span className="inline-flex items-center gap-2">
													{OBJECT_ACTION_LABEL_KEY[a as keyof typeof OBJECT_ACTION_LABEL_KEY]
														? t(OBJECT_ACTION_LABEL_KEY[a as keyof typeof OBJECT_ACTION_LABEL_KEY])
														: a}
													{NEW_RIBBON_ACTIONS.has(a) && (
														<span
															aria-label={t('triggerForm.event.new')}
															className="inline-flex h-4 items-center rounded-sm bg-brand-subtle px-1 font-mono text-[9px] font-bold uppercase tracking-[0.09em] text-brand-subtle-foreground"
														>
															{t('triggerForm.event.new')}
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
								{t('triggerForm.event.commentNote')}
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
							<h2 className="eyebrow">{t('triggerForm.section.statusTransition')}</h2>
							<div className="mt-2.5 flex max-w-[500px] flex-col gap-2.5 sm:flex-row">
								<FieldColumn label={t('triggerForm.status.from')} htmlFor="trigger-from-status">
									<Select value={fromStatus} onValueChange={setFromStatus}>
										<SelectTrigger id="trigger-from-status" className="min-h-11 w-full sm:min-h-9">
											<SelectValue placeholder={t('triggerForm.status.fromPlaceholder')} />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="__any__">{t('triggerForm.status.any')}</SelectItem>
											{statuses.map((s) => (
												<SelectItem key={s} value={s}>
													{s}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</FieldColumn>
								<FieldColumn label={t('triggerForm.status.to')} htmlFor="trigger-to-status">
									<Select value={toStatus} onValueChange={setToStatus}>
										<SelectTrigger id="trigger-to-status" className="min-h-11 w-full sm:min-h-9">
											<SelectValue placeholder={t('triggerForm.status.toPlaceholder')} />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="__any__">{t('triggerForm.status.any')}</SelectItem>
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
						<h2 className="eyebrow">{t('triggerForm.section.conditions')}</h2>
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
								{t('triggerForm.conditions.add')}
							</Button>
							{fieldDefs.length === 0 && (
								<p className="text-xs text-muted-foreground">
									{isInternal
										? t('triggerForm.conditions.noProperties', { entityType })
										: t('triggerForm.conditions.payloadHint')}
								</p>
							)}
						</div>
					</section>
				</>
			)}

			{/* WHERE IT LISTENS */}
			{type === 'event' && isSlack && (
				<section className="mt-6">
					<h2 className="eyebrow">{t('triggerForm.section.whereItListens')}</h2>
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
								{slackIntegrationId
									? t('triggerForm.slack.connected')
									: t('triggerForm.slack.notConnected')}
							</span>
							<span className="min-w-0 text-[11.5px] text-muted-foreground">
								{t('triggerForm.slack.forwarded')}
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
					<h2 className="eyebrow">{t('triggerForm.section.doThis')}</h2>
					{skillName && (
						<span className="rounded-md border border-border bg-card px-2 py-0.5 font-mono text-[10px] font-semibold text-muted-foreground">
							{t('triggerForm.skillChip', { name: skillName })}
						</span>
					)}
				</div>
				<Textarea
					value={prompt}
					onChange={(e) => setPrompt(e.target.value)}
					placeholder={t('triggerForm.prompt.placeholder')}
					aria-label={t('triggerForm.prompt.label')}
					className="mt-2.5 min-h-[104px]"
				/>
			</section>

			{/* USING THIS AGENT */}
			{agents.length > 0 && (
				<section className="mt-5">
					<h2 className="eyebrow">{t('triggerForm.section.agent')}</h2>
					<div className="mt-2.5 max-w-[280px]">
						<FieldColumn label={t('triggerForm.agent.label')} htmlFor="trigger-agent">
							<Select
								value={usesItemDriver ? ITEM_DRIVER_OPTION : targetActorId}
								onValueChange={(value) => {
									setTargetsItemDriver(value === ITEM_DRIVER_OPTION)
									if (value !== ITEM_DRIVER_OPTION) setTargetActorId(value)
								}}
							>
								<SelectTrigger id="trigger-agent" className="min-h-11 w-full sm:min-h-9">
									<SelectValue placeholder={t('triggerForm.agent.placeholder')} />
								</SelectTrigger>
								<SelectContent>
									{itemDriverAllowed && (
										<SelectItem value={ITEM_DRIVER_OPTION}>{itemDriverLabel}</SelectItem>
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
					<h2 className="eyebrow">{t('triggerForm.section.model')}</h2>
					<div className="mt-2.5 max-w-[280px]">
						<FieldColumn label={t('triggerForm.model.label')} htmlFor="trigger-model">
							<Select value={model} onValueChange={setModel}>
								<SelectTrigger id="trigger-model" className="min-h-11 w-full sm:min-h-9">
									<SelectValue placeholder={t('triggerForm.model.default')} />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value={AGENT_DEFAULT_MODEL}>
										{t('triggerForm.model.default')}
									</SelectItem>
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
					<h2 className="eyebrow">{t('triggerForm.section.writes')}</h2>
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
					<h2 className="eyebrow">{t('triggerForm.section.stopsForYou')}</h2>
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
							? t('triggerForm.status.notRegistered')
							: inBackoff
								? t('triggerForm.status.backoff', {
										time: new Date(backoffUntil as string).toLocaleString(uiLocale(), {
											month: 'short',
											day: 'numeric',
											hour: '2-digit',
											minute: '2-digit',
										}),
									})
								: enabled
									? t('triggerForm.status.enabled')
									: t('triggerForm.status.disabled')}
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
							{enabled ? t('triggerForm.status.disable') : t('triggerForm.status.enable')}
						</Button>
					</ViewerTooltip>
				</div>
			)}

			{shownError && (
				<div className="mt-4 rounded-lg bg-error/10 px-3 py-2 text-sm text-error">
					{shownError.message || t('triggerForm.error.generic')}
				</div>
			)}

			{/* Sticky language edit bar (mockup 1818–1837) */}
			<div className={`pointer-events-none sticky bottom-0 z-10 mt-7 ${FLOATING_CONTROLS}`}>
				<div className="pb-[max(0.625rem,env(safe-area-inset-bottom))]">
					{isCreated && !hasChanges && (
						<div
							className="flex flex-wrap gap-1.5 pb-2.5"
							aria-label={t('triggerForm.suggestion.label')}
						>
							{UTTERANCE_SUGGESTION_KEYS.map((suggestionKey) => (
								<ViewerTooltip key={suggestionKey}>
									<Button
										variant="ghost"
										size="sm"
										className="h-[26px] rounded-full border border-dashed border-border px-3 text-[11.5px] font-semibold text-muted-foreground hover:border-border-strong hover:text-foreground"
										disabled={!canWrite}
										onClick={() => void handleUtterance(t(suggestionKey))}
									>
										{t(suggestionKey)}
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
							placeholder={canWrite ? t('triggerForm.bar.placeholder') : VIEWER_READ_ONLY_MESSAGE}
							selection={EMPTY_CHAT_SELECTION}
							onRemoveAgent={() => {}}
							onRemoveObject={() => {}}
							onRemoveNotification={() => {}}
							onRemoveFile={() => {}}
							textareaLabel={t('triggerForm.bar.textareaLabel')}
						/>
					</ViewerTooltip>
					<p className="mt-1.5 text-[11px] text-muted-foreground">{t('triggerForm.bar.hint')}</p>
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
	const { t } = useTranslation('agents')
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
					placeholder={t('triggerForm.conditions.eventField')}
					aria-label={t('triggerForm.conditions.fieldLabel')}
					className="min-h-11 w-40 font-mono text-xs sm:min-h-8"
				/>
			) : (
				<Select value={condition.field} onValueChange={handleFieldChange}>
					<SelectTrigger
						aria-label={t('triggerForm.conditions.fieldLabel')}
						className="min-h-11 sm:min-h-8"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{fieldDefs.map((f) => (
							<SelectItem key={f.name} value={f.name}>
								{f === DRIVER_FIELD ? t('triggerForm.conditions.driver') : (f.label ?? f.name)}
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
							{t(`triggerForm.operator.${op.value}`)}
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
				aria-label={t('triggerForm.conditions.remove')}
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
	const { t } = useTranslation('agents')
	const fieldType = fieldDef?.type ?? 'text'

	if (operator === 'within_days') {
		return (
			<Input
				type="number"
				min={1}
				value={String(value ?? '')}
				onChange={(e) => onChange(Number(e.target.value))}
				placeholder={t('triggerForm.conditions.days')}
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
					placeholder={t('triggerForm.conditions.pickActor')}
					ariaLabel={t('triggerForm.conditions.pickActor')}
					onChange={(id) => onChange(id ?? '')}
				/>
			</div>
		)
	}

	if (fieldType === 'enum' && fieldDef?.values) {
		return (
			<Select value={String(value ?? '')} onValueChange={onChange}>
				<SelectTrigger className="min-h-11 sm:min-h-8">
					<SelectValue placeholder={t('triggerForm.conditions.select')} />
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
					<SelectItem value="true">{t('triggerForm.conditions.yes')}</SelectItem>
					<SelectItem value="false">{t('triggerForm.conditions.no')}</SelectItem>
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
			placeholder={t('triggerForm.conditions.value')}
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
	const { t } = useTranslation('agents')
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
						{t(`triggerForm.cron.${f}`)}
					</Button>
				))}
			</div>

			<div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
				{frequency === 'monthly' && (
					<>
						<span>{t('triggerForm.cron.onDay')}</span>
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
						<span>{t('triggerForm.cron.on')}</span>
						<Select value={dayOfWeek} onValueChange={onDayOfWeekChange}>
							<SelectTrigger className="min-h-11 sm:min-h-8">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{daysOfWeek().map((d) => (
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
						<span>{t('triggerForm.cron.at')}</span>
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
						<span>{t('triggerForm.cron.atMinute')}</span>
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
