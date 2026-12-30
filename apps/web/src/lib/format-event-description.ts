import { statusLabel } from '@/lib/constants'
import i18n from '@/lib/i18n'
import {
	type EventLike,
	type FormatContext,
	OBJECT_DIFF_FIELDS,
	findChange,
	getChangesFromEventData,
} from '@maskin/shared'

// The sentence for one event ("created task", "changed status from A to B"), in the interface
// language. English is the same text @maskin/shared formats (the server and notifications still use
// that one); here every sentence is a whole string with slots so Danish word order works.

const OBJECT_ENTITY_TYPES = new Set(['bet', 'task', 'insight'])

function t(key: string, options?: Record<string, unknown>): string {
	return i18n.t(`objects:related.event.${key}`, options ?? {})
}

/** The entity type as a lowercase noun. Types without wording show the type as written. */
function entityName(entityType: string): string {
	return i18n.t(`objects:related.event.entity.${entityType}`, { defaultValue: entityType })
}

function prettyStatus(value: unknown): string {
	if (typeof value !== 'string' || value.length === 0) return t('none')
	// Danish has its own status names; English keeps the capitalised words it always showed.
	if (i18n.language === 'da') return statusLabel(value)
	return value
		.replace(/_/g, ' ')
		.split(' ')
		.map((w) => {
			const first = w[0]
			return first === undefined ? w : first.toUpperCase() + w.slice(1)
		})
		.join(' ')
}

function driverLabel(value: unknown, ctx?: FormatContext): string {
	if (value == null || value === '') return t('noOne')
	if (typeof value !== 'string') return t('unknown')
	return ctx?.actorsById?.get(value)?.name ?? t('unknown')
}

function titleClause(prev: unknown, next: unknown): string {
	const prevStr = typeof prev === 'string' ? prev : ''
	const nextStr = typeof next === 'string' ? next : ''
	if (prevStr === '' && nextStr !== '') return t('titleSet', { title: nextStr })
	if (prevStr !== '' && nextStr === '') return t('titleCleared')
	return t('titleChanged', { from: prevStr, to: nextStr })
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function metadataClauses(prev: unknown, next: unknown): string[] {
	const prevObj = isObject(prev) ? prev : {}
	const nextObj = isObject(next) ? next : {}
	const keys = new Set<string>([...Object.keys(prevObj), ...Object.keys(nextObj)])
	const changedKeys = [...keys].filter(
		(key) => JSON.stringify(prevObj[key] ?? null) !== JSON.stringify(nextObj[key] ?? null),
	)
	if (changedKeys.length === 0) return []
	if (changedKeys.length > 3) return [t('fieldsUpdated', { count: changedKeys.length })]
	return changedKeys.map((field) => t('fieldUpdated', { field }))
}

function joinClauses(clauses: string[]): string {
	if (clauses.length === 1) return clauses[0] ?? ''
	if (clauses.length === 2) return t('joinTwo', { first: clauses[0], second: clauses[1] })
	return t('joinMany', {
		list: clauses.slice(0, -1).join(', '),
		last: clauses[clauses.length - 1] ?? '',
	})
}

function objectUpdate(event: EventLike, ctx?: FormatContext): string | null {
	const changes = getChangesFromEventData(event.data, OBJECT_DIFF_FIELDS)
	if (!changes || changes.length === 0) return null
	const clauses: string[] = []
	for (const field of OBJECT_DIFF_FIELDS) {
		const change = changes.find((c) => c.field === field)
		if (!change) continue
		switch (change.field) {
			case 'status':
				clauses.push(
					t('statusChanged', { from: prettyStatus(change.old), to: prettyStatus(change.new) }),
				)
				break
			case 'driver':
				clauses.push(
					t('driverChanged', {
						from: driverLabel(change.old, ctx),
						to: driverLabel(change.new, ctx),
					}),
				)
				break
			case 'title':
				clauses.push(titleClause(change.old, change.new))
				break
			case 'content':
				clauses.push(t('contentUpdated'))
				break
			case 'metadata':
				clauses.push(...metadataClauses(change.old, change.new))
				break
		}
	}
	return clauses.length === 0 ? null : joinClauses(clauses)
}

const SKIP_REASONS = [
	'workspace_suppressed',
	'idle',
	'scope_matched_nothing',
	'already_claimed',
	'registration_failed',
]

function triggerSkipped(data: unknown): string {
	const { backoff_until: until, reason } = (data ?? {}) as {
		backoff_until?: unknown
		reason?: unknown
	}
	const date = typeof until === 'string' ? new Date(until) : null
	if (date && !Number.isNaN(date.getTime())) {
		return t('skippedBackoff', { until: date.toISOString().slice(0, 16).replace('T', ' ') })
	}
	if (typeof reason === 'string' && SKIP_REASONS.includes(reason)) {
		return t('skippedReason', { reason: t(`skipReason.${reason}`) })
	}
	return t('skipped')
}

/** The sentence for an event, in the interface language. */
export function formatEventDescription(event: EventLike, ctx?: FormatContext): string {
	const { action, entityType } = event
	const entity = entityName(entityType)
	switch (action) {
		case 'created':
			return entityType === 'bet' ? t('proposedBet') : t('created', { entity })
		case 'deleted':
			return t('deleted', { entity })
		case 'session_created':
			return t('sessionStarted')
		case 'session_running':
			return t('sessionRunning')
		case 'session_completed':
			return t('sessionCompleted')
		case 'session_failed':
			return t('sessionFailed')
		case 'session_timeout':
			return t('sessionTimeout')
		case 'session_stopped':
			return t('sessionStopped')
		case 'session_paused':
			return t('sessionPaused')
		case 'trigger_fired':
			return t('triggerFired')
		case 'trigger_skipped':
			return triggerSkipped(event.data)
		case 'verified':
			return t('verified', { entity })
		case 'unverified':
			return t('unverified', { entity })
		case 'knowledge_write_undone':
			return t('knowledgeWriteUndone')
		case 'next_step_set':
			return t('nextStepSet', { entity })
		case 'next_step_updated':
			return t('nextStepUpdated', { entity })
		case 'next_step_closed':
			return t('nextStepClosed', { entity })
		case 'updated':
		case 'status_changed': {
			if (OBJECT_ENTITY_TYPES.has(entityType)) {
				const detail = objectUpdate(event, ctx)
				if (detail) return detail
			}
			return t('updated', { entity })
		}
		default:
			return t('other', { action: action.replace(/_/g, ' '), entity })
	}
}

/** The short row under a status divider: the actor moved the object here. */
export function formatStatusTransitionShort(event: EventLike): string {
	const changes = getChangesFromEventData(event.data, OBJECT_DIFF_FIELDS)
	return t('statusSet', { status: prettyStatus(findChange(changes, 'status')?.new) })
}
