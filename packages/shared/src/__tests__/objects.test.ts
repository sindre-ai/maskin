import { describe, expect, it } from 'vitest'
import {
	LIVE_FLOW_STATUSES,
	LOOP_STATUSES,
	SAFE_METADATA_FIELD_NAME_RE,
	TERMINAL_BET_STATUSES,
	TERMINAL_STATUSES_BY_TYPE,
	createObjectSchema,
	loopTargetSchema,
	loopTargetSourceSchema,
	objectParamsSchema,
	objectQuerySchema,
	objectTypeSchema,
	searchObjectsSchema,
	targetPeriodUnit,
	updateObjectSchema,
} from '../schemas/objects'

const uuid = '550e8400-e29b-41d4-a716-446655440000'

describe('objectTypeSchema', () => {
	it('accepts valid lowercase slug types', () => {
		expect(objectTypeSchema.parse('insight')).toBe('insight')
		expect(objectTypeSchema.parse('bet')).toBe('bet')
		expect(objectTypeSchema.parse('task')).toBe('task')
		expect(objectTypeSchema.parse('meeting')).toBe('meeting')
		expect(objectTypeSchema.parse('contact')).toBe('contact')
		expect(objectTypeSchema.parse('my_custom_type')).toBe('my_custom_type')
	})

	it('rejects empty string', () => {
		expect(() => objectTypeSchema.parse('')).toThrow()
	})

	it('rejects invalid type formats', () => {
		expect(() => objectTypeSchema.parse('My Type')).toThrow()
		expect(() => objectTypeSchema.parse('UPPER')).toThrow()
		expect(() => objectTypeSchema.parse('has space')).toThrow()
		expect(() => objectTypeSchema.parse('has-dash')).toThrow()
		expect(() => objectTypeSchema.parse('123start')).toThrow()
		expect(() => objectTypeSchema.parse('_leading')).toThrow()
	})
})

describe('createObjectSchema', () => {
	it('accepts valid input with required fields', () => {
		const result = createObjectSchema.parse({ type: 'task', status: 'todo' })
		expect(result.type).toBe('task')
		expect(result.status).toBe('todo')
	})

	it('accepts all optional fields', () => {
		const result = createObjectSchema.parse({
			id: uuid,
			type: 'bet',
			title: 'My bet',
			content: 'Details',
			status: 'active',
			metadata: { priority: 'high' },
			driver: uuid,
		})
		expect(result.id).toBe(uuid)
		expect(result.title).toBe('My bet')
		expect(result.metadata).toEqual({ priority: 'high' })
	})

	it('rejects missing type', () => {
		expect(() => createObjectSchema.parse({ status: 'todo' })).toThrow()
	})

	it('rejects missing status', () => {
		expect(() => createObjectSchema.parse({ type: 'task' })).toThrow()
	})

	it('rejects invalid uuid for id', () => {
		expect(() =>
			createObjectSchema.parse({ type: 'task', status: 'todo', id: 'not-uuid' }),
		).toThrow()
	})

	it('rejects invalid uuid for owner', () => {
		expect(() =>
			createObjectSchema.parse({ type: 'task', status: 'todo', driver: 'not-uuid' }),
		).toThrow()
	})
})

describe('updateObjectSchema', () => {
	it('accepts empty object', () => {
		const result = updateObjectSchema.parse({})
		expect(result).toEqual({})
	})

	it('accepts partial fields', () => {
		const result = updateObjectSchema.parse({ title: 'Updated' })
		expect(result.title).toBe('Updated')
	})

	it('accepts null owner to clear assignment', () => {
		const result = updateObjectSchema.parse({ driver: null })
		expect(result.driver).toBeNull()
	})

	it('accepts uuid owner', () => {
		const result = updateObjectSchema.parse({ driver: uuid })
		expect(result.driver).toBe(uuid)
	})
})

describe('objectQuerySchema', () => {
	it('provides default limit and offset', () => {
		const result = objectQuerySchema.parse({})
		expect(result.limit).toBe(50)
		expect(result.offset).toBe(0)
	})

	it('coerces string numbers', () => {
		const result = objectQuerySchema.parse({ limit: '25', offset: '10' })
		expect(result.limit).toBe(25)
		expect(result.offset).toBe(10)
	})

	it('rejects limit above 100', () => {
		expect(() => objectQuerySchema.parse({ limit: 101 })).toThrow()
	})

	it('rejects limit below 1', () => {
		expect(() => objectQuerySchema.parse({ limit: 0 })).toThrow()
	})

	it('rejects negative offset', () => {
		expect(() => objectQuerySchema.parse({ offset: -1 })).toThrow()
	})

	it('accepts optional type filter', () => {
		const result = objectQuerySchema.parse({ type: 'bet' })
		expect(result.type).toBe('bet')
	})

	it('accepts optional owner filter', () => {
		const result = objectQuerySchema.parse({ driver: uuid })
		expect(result.driver).toBe(uuid)
	})

	it('accepts ISO-8601 updated_before and updated_after', () => {
		const result = objectQuerySchema.parse({
			updated_before: '2026-06-30T00:00:00.000Z',
			updated_after: '2026-06-01T00:00:00.000Z',
		})
		expect(result.updated_before).toBe('2026-06-30T00:00:00.000Z')
		expect(result.updated_after).toBe('2026-06-01T00:00:00.000Z')
	})

	it('rejects malformed updated_before (AC-T6)', () => {
		expect(() => objectQuerySchema.parse({ updated_before: 'not-a-date' })).toThrow()
		expect(() => objectQuerySchema.parse({ updated_before: '2026-06-30' })).toThrow()
	})

	it('rejects malformed updated_after (AC-T6)', () => {
		expect(() => objectQuerySchema.parse({ updated_after: 'yesterday' })).toThrow()
	})
})

describe('searchObjectsSchema', () => {
	it('requires q with min 1 char', () => {
		const result = searchObjectsSchema.parse({ q: 'test' })
		expect(result.q).toBe('test')
	})

	it('rejects empty q', () => {
		expect(() => searchObjectsSchema.parse({ q: '' })).toThrow()
	})

	it('rejects missing q', () => {
		expect(() => searchObjectsSchema.parse({})).toThrow()
	})

	it('defaults limit to 20', () => {
		const result = searchObjectsSchema.parse({ q: 'test' })
		expect(result.limit).toBe(20)
	})

	it('defaults offset to 0', () => {
		const result = searchObjectsSchema.parse({ q: 'test' })
		expect(result.offset).toBe(0)
	})
})

describe('objectParamsSchema', () => {
	it('accepts valid uuid', () => {
		const result = objectParamsSchema.parse({ id: uuid })
		expect(result.id).toBe(uuid)
	})

	it('rejects non-uuid string', () => {
		expect(() => objectParamsSchema.parse({ id: 'abc' })).toThrow()
	})

	it('rejects missing id', () => {
		expect(() => objectParamsSchema.parse({})).toThrow()
	})
})

describe('TERMINAL_BET_STATUSES', () => {
	it('is exactly succeeded/failed/paused — archived is silent, must stay excluded', () => {
		// Locks the invariant that drives the retro fan-out gate
		// (apps/dev/src/routes/objects.ts) and the unread-feed join
		// (apps/dev/src/routes/subscriptions.ts). If `archived` slips in here,
		// archiving a bet fires a retro and posts an unread — which is the
		// exact behaviour the archived-status bet exists to prevent.
		expect([...TERMINAL_BET_STATUSES]).toEqual(['succeeded', 'failed', 'paused'])
		expect((TERMINAL_BET_STATUSES as readonly string[]).includes('archived')).toBe(false)
	})
})

describe('LIVE_FLOW_STATUSES', () => {
	it('holds every running status of a flow, in both spellings of the ladder', () => {
		const running = LOOP_STATUSES.filter((s) => s !== 'draft' && s !== 'paused' && s !== 'archived')
		for (const status of running) expect(LIVE_FLOW_STATUSES).toContain(status)
		for (const status of ['pilot', 'supervised', 'live']) {
			expect(LIVE_FLOW_STATUSES).toContain(status)
		}
		for (const status of ['draft', 'paused', 'archived']) {
			expect(LIVE_FLOW_STATUSES as readonly string[]).not.toContain(status)
		}
	})
})

describe('TERMINAL_STATUSES_BY_TYPE', () => {
	it('has a closed list for the custom types a flow uses', () => {
		expect(TERMINAL_STATUSES_BY_TYPE.event).toEqual(['wrapped_up', 'archived'])
		expect(TERMINAL_STATUSES_BY_TYPE.contact).toEqual(['converted', 'rejected', 'not_interested'])
		expect(TERMINAL_STATUSES_BY_TYPE.company).toEqual(['churned', 'not_a_fit'])
		expect(TERMINAL_STATUSES_BY_TYPE.meeting).toEqual(['processed', 'cancelled', 'archived'])
	})

	it('keeps a contact in follow_up_later open, since that is where a dated next touch lives', () => {
		expect(TERMINAL_STATUSES_BY_TYPE.contact).not.toContain('follow_up_later')
	})
})

describe('SAFE_METADATA_FIELD_NAME_RE', () => {
	it('accepts letters, numbers, and underscores starting with a letter', () => {
		expect(SAFE_METADATA_FIELD_NAME_RE.test('segment')).toBe(true)
		expect(SAFE_METADATA_FIELD_NAME_RE.test('deal_size_2')).toBe(true)
		expect(SAFE_METADATA_FIELD_NAME_RE.test('A1')).toBe(true)
	})

	it('rejects names with spaces, punctuation, or a leading digit', () => {
		expect(SAFE_METADATA_FIELD_NAME_RE.test('deal size')).toBe(false)
		expect(SAFE_METADATA_FIELD_NAME_RE.test('cost-per-lead')).toBe(false)
		expect(SAFE_METADATA_FIELD_NAME_RE.test('2024_target')).toBe(false)
		expect(SAFE_METADATA_FIELD_NAME_RE.test("bad'field")).toBe(false)
		expect(SAFE_METADATA_FIELD_NAME_RE.test('')).toBe(false)
	})
})

describe('loopTargetSourceSchema', () => {
	// Bet D5 SPEC: `source` is a plain string OR a `metric:<ns>.<key>` OR an
	// `event:<slug>` reference. All three shapes must round-trip; anything else
	// is rejected so an ad-hoc metadata write can't drift a fourth kind in.
	it('accepts a plain-string source (human label before wiring)', () => {
		expect(loopTargetSourceSchema.parse('posts published this month')).toBe(
			'posts published this month',
		)
	})

	it('accepts a metric: reference in the metric:<namespace>.<key> shape', () => {
		expect(loopTargetSourceSchema.parse('metric:linkedin.impressions')).toBe(
			'metric:linkedin.impressions',
		)
		expect(loopTargetSourceSchema.parse('metric:sales.pipeline.opps_open')).toBe(
			'metric:sales.pipeline.opps_open',
		)
	})

	it('accepts an event: reference in the event:<slug> shape', () => {
		expect(loopTargetSourceSchema.parse('event:cycle_closed')).toBe('event:cycle_closed')
		expect(loopTargetSourceSchema.parse('event:demo-booked')).toBe('event:demo-booked')
	})

	it('rejects an empty string', () => {
		expect(() => loopTargetSourceSchema.parse('')).toThrow()
	})

	it('accepts a sentence with a read date, and one well over 200 characters', () => {
		const dated = 'Week of 23 Nov: 2 of 26 commitment-days kept'
		expect(loopTargetSourceSchema.parse(dated)).toBe(dated)
		const long = `Read 30 Nov by the flow owner. ${'cadence 3 of 4, routing 85 of 80. '.repeat(10)}`
		expect(long.length).toBeGreaterThan(200)
		expect(loopTargetSourceSchema.parse(long)).toBe(long)
	})

	it('says what is wrong with an empty or too long source, not that it must look like metric:', () => {
		const message = (value: string) => {
			const result = loopTargetSourceSchema.safeParse(value)
			return result.success ? '' : result.error.issues.map((i) => i.message).join(' ')
		}
		expect(message('')).toBe('source cannot be empty')
		expect(message('x'.repeat(501))).toBe('source can be at most 500 characters')
	})

	it('rejects non-string inputs', () => {
		expect(() => loopTargetSourceSchema.parse(42)).toThrow()
		expect(() => loopTargetSourceSchema.parse(null)).toThrow()
	})
})

describe('loopTargetSchema', () => {
	it('accepts a well-formed target with a plain-string source', () => {
		const parsed = loopTargetSchema.parse({
			label: 'Posts published',
			source: 'posts published this month',
			actual: 6,
			target: 8,
		})
		expect(parsed.label).toBe('Posts published')
		expect(parsed.source).toBe('posts published this month')
		expect(parsed.actual).toBe(6)
		expect(parsed.target).toBe(8)
	})

	it('accepts a target with a metric: source', () => {
		const parsed = loopTargetSchema.parse({
			label: 'LinkedIn impressions',
			source: 'metric:linkedin.impressions',
			actual: 4200,
			target: 5000,
			ownerActorId: '550e8400-e29b-41d4-a716-446655440000',
		})
		expect(parsed.source).toBe('metric:linkedin.impressions')
		expect(parsed.ownerActorId).toBe('550e8400-e29b-41d4-a716-446655440000')
	})

	it('accepts a target with an event: source and a pace_policy', () => {
		const parsed = loopTargetSchema.parse({
			label: 'Cycles closed this week',
			source: 'event:cycle_closed',
			actual: 12,
			target: 20,
			pace_policy: 'strict',
		})
		expect(parsed.source).toBe('event:cycle_closed')
		expect(parsed.pace_policy).toBe('strict')
	})

	it('reads a target with no period_unit as per week, and keeps one that is set', () => {
		const row = { label: 'Calls', source: 'plain', actual: 7, target: 40 }
		const without = loopTargetSchema.parse(row)
		expect(without.period_unit).toBeUndefined()
		expect(targetPeriodUnit(without)).toBe('week')
		for (const unit of ['day', 'week', 'month'] as const) {
			expect(targetPeriodUnit(loopTargetSchema.parse({ ...row, period_unit: unit }))).toBe(unit)
		}
		expect(loopTargetSchema.safeParse({ ...row, period_unit: 'year' }).success).toBe(false)
	})

	it('strips a persisted pace field — pace is only ever derived on read', () => {
		// pace is derived on read from actual/target — never persisted. The
		// schema is `.object({...})` (not `.passthrough()`) so an extra key
		// causes strict Zod parsing to strip it, not error. Verify it's dropped.
		const input: Record<string, unknown> = {
			label: 'Posts',
			source: 'posts',
			actual: 3,
			target: 5,
			pace: 'behind',
		}
		const parsed = loopTargetSchema.parse(input)
		expect('pace' in parsed).toBe(false)
	})

	it('rejects a target with a missing required field', () => {
		expect(() => loopTargetSchema.parse({ label: 'Posts', source: 'posts', target: 5 })).toThrow()
	})

	it('rejects an ownerActorId that is not a uuid', () => {
		expect(() =>
			loopTargetSchema.parse({
				label: 'Posts',
				source: 'posts',
				actual: 3,
				target: 5,
				ownerActorId: 'not-a-uuid',
			}),
		).toThrow()
	})
})

describe('updateObjectSchema: loop targets', () => {
	it('accepts metadata.targets as a list of rows and rejects a bad row', () => {
		const row = { label: 'Funds engaged', source: 'manual', actual: 0, target: 4 }
		expect(updateObjectSchema.safeParse({ metadata: { targets: [row] } }).success).toBe(true)
		expect(
			updateObjectSchema.safeParse({ metadata: { targets: [{ ...row, label: undefined }] } })
				.success,
		).toBe(false)
		expect(
			updateObjectSchema.safeParse({ metadata: { targets: [{ ...row, actual: '0' }] } }).success,
		).toBe(false)
	})
})

describe('updateObjectSchema: loop views', () => {
	const row = { name: 'Results', file_id: '11111111-1111-1111-1111-111111111111' }

	it('accepts metadata.views as a list of { name, file_id } rows, or an empty list', () => {
		expect(updateObjectSchema.safeParse({ metadata: { views: [row, row] } }).success).toBe(true)
		expect(updateObjectSchema.safeParse({ metadata: { views: [] } }).success).toBe(true)
	})

	it('rejects a bad row: empty or long name, non-uuid file id, or not a list', () => {
		for (const bad of [
			{ ...row, name: '' },
			{ ...row, name: 'a'.repeat(31) },
			{ ...row, file_id: 'nope' },
			{ name: 'Results' },
		]) {
			expect(updateObjectSchema.safeParse({ metadata: { views: [bad] } }).success).toBe(false)
		}
		expect(updateObjectSchema.safeParse({ metadata: { views: 'Results' } }).success).toBe(false)
	})

	it('still rejects a list of objects under any other key', () => {
		expect(updateObjectSchema.safeParse({ metadata: { tabs: [row] } }).success).toBe(false)
	})
})
