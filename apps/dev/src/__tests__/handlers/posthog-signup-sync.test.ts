import { describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/comments', () => ({ postComment: vi.fn() }))
vi.mock('../../lib/object-update', () => ({ applyObjectUpdate: vi.fn() }))
vi.mock('../../lib/integrations/lookup', () => ({ getCredential: vi.fn() }))

const {
	createPosthogReader,
	isIgnoredEmail,
	parseSignupStatus,
	runPosthogSignupSync,
	signupSyncSettingsSchema,
	statusAfterSignup,
	workingDaysBetween,
} = await import('../../handlers/posthog-signup-sync')
import type {
	ActivitySummary,
	ContactRow,
	SignupEvent,
	SignupSyncStore,
} from '../../handlers/posthog-signup-sync'

const WS = '11111111-1111-4111-8111-111111111111'
const ACTOR = '22222222-2222-4222-8222-222222222222'
const ACTIVATION = '33333333-3333-4333-8333-333333333333'
const SALES = '44444444-4444-4444-8444-444444444444'
const MAGNUS = '55555555-5555-4555-8555-555555555555'
const NOW = new Date('2026-12-02T12:00:00Z')

const settings = signupSyncSettingsSchema.parse({
	workspaceId: WS,
	actorId: ACTOR,
	projectId: '191282',
	activationLoopId: ACTIVATION,
	salesLoopId: SALES,
	internalEmailDomains: ['maskin.io'],
	ownerActors: { magnus: MAGNUS },
})

function contact(over: Partial<ContactRow> & { email?: string } = {}): ContactRow {
	const { email, ...rest } = over
	return {
		id: 'c1',
		title: 'Pat Example',
		status: 'new_lead',
		inSalesLoop: false,
		...rest,
		metadata: { email: email ?? 'pat@acme.dk', ...(rest.metadata ?? {}) },
	}
}

function fakeStore(contacts: ContactRow[], loopText: string | null = null) {
	const updates: Array<{ contactId: string; metadata: Record<string, unknown>; status?: string }> =
		[]
	const comments: Array<{
		entityId: string
		content: string
		attention: number
		mentions?: string[]
	}> = []
	const linked: string[] = []
	const store: SignupSyncStore = {
		loopDescription: async () => loopText,
		findContactsByEmail: async (emails) =>
			contacts.filter((c) => emails.includes(String(c.metadata.email).toLowerCase())),
		listProductContacts: async () =>
			contacts.filter((c) =>
				['trial_active', 'signed_up'].includes(String(c.metadata.product_stage)),
			),
		updateContact: async (a) => void updates.push(a),
		ensureInLoop: async (_loop, id) => void linked.push(id),
		comment: async (a) => void comments.push(a),
		isMember: async (id) => id === MAGNUS,
	}
	return { store, updates, comments, linked }
}

const activity = (email: string, over: Partial<ActivitySummary> = {}): ActivitySummary => ({
	email,
	lastAt: new Date('2026-12-02T09:00:00Z'),
	count: 12,
	top: [
		{ event: 'agent_session_started', count: 7 },
		{ event: 'object_created', count: 5 },
	],
	...over,
})

const reader = (signups: SignupEvent[], acts: ActivitySummary[] = []) => ({
	signups: async () => signups,
	activity: async () => acts,
})

describe('helpers', () => {
	it('reads the status from the Sign-up status line', () => {
		expect(parseSignupStatus('Intro\nSign-up status: trial\nMore')).toBe('trial')
		expect(parseSignupStatus('Sign-up status: `qualified`')).toBe('qualified')
		expect(parseSignupStatus('no such line')).toBeNull()
		expect(parseSignupStatus(null)).toBeNull()
	})

	it('moves a contact forward in the pipeline and never backward or out of it', () => {
		expect(statusAfterSignup('new_lead', 'meeting_booked')).toBe('meeting_booked')
		expect(statusAfterSignup('meeting_booked', 'qualified')).toBeNull()
		expect(statusAfterSignup('qualified', 'qualified')).toBeNull()
		expect(statusAfterSignup('converted', 'meeting_booked')).toBeNull()
		expect(statusAfterSignup('not_interested', 'meeting_booked')).toBeNull()
		expect(statusAfterSignup('new_lead', null)).toBeNull()
		expect(statusAfterSignup('new_lead', 'trial')).toBeNull()
	})

	it('ignores internal and test emails', () => {
		expect(isIgnoredEmail('a@maskin.io', ['maskin.io'])).toBe(true)
		expect(isIgnoredEmail('a@mail.maskin.io', ['maskin.io'])).toBe(true)
		expect(isIgnoredEmail('test@acme.dk', [])).toBe(true)
		expect(isIgnoredEmail('pat+test@acme.dk', [])).toBe(true)
		expect(isIgnoredEmail('pat@example.com', [])).toBe(true)
		expect(isIgnoredEmail('pat@acme.dk', ['maskin.io'])).toBe(false)
		expect(isIgnoredEmail('contest@acme.dk', [])).toBe(false)
	})

	it('counts whole working days that have passed', () => {
		// Fri 27 Nov to Wed 2 Dec: Mon, Tue, Wed
		expect(workingDaysBetween(new Date('2026-11-27T10:00:00Z'), NOW)).toBe(3)
		expect(workingDaysBetween(new Date('2026-12-02T01:00:00Z'), NOW)).toBe(0)
		expect(workingDaysBetween(new Date('2026-12-01T10:00:00Z'), NOW)).toBe(1)
	})
})

describe('runPosthogSignupSync', () => {
	it('merges sign-up fields into a matching contact, links it and comments once', async () => {
		const { store, updates, comments, linked } = fakeStore([
			contact({ metadata: { owner: 'magnus' } }),
		])
		const result = await runPosthogSignupSync(
			{
				store,
				reader: reader(
					[
						{
							email: 'pat@acme.dk',
							event: 'signup_completed',
							at: new Date('2026-12-02T08:00:00Z'),
						},
						{ email: 'pat@acme.dk', event: 'trial_started', at: new Date('2026-12-02T08:05:00Z') },
					],
					[activity('pat@acme.dk')],
				),
				now: () => NOW,
			},
			settings,
		)
		expect(updates).toHaveLength(1)
		expect(updates[0]?.metadata).toMatchObject({
			product_stage: 'trial_active',
			signed_up_at: '2026-12-02T08:00:00.000Z',
			trial_started_at: '2026-12-02T08:05:00.000Z',
			last_active_at: '2026-12-02T09:00:00.000Z',
		})
		expect(String(updates[0]?.metadata.usage_note)).toContain('12 events in 7 days')
		expect(linked).toEqual(['c1'])
		expect(comments.filter((c) => c.attention === 2)).toHaveLength(1)
		expect(comments.find((c) => c.attention === 3)?.mentions).toEqual([MAGNUS])
		expect(result.session).toBeNull()
	})

	it('applies the sign-up status rule forward only and says so in the comment', async () => {
		const { store, updates, comments } = fakeStore([contact()], 'Sign-up status: qualified')
		await runPosthogSignupSync(
			{
				store,
				reader: reader([
					{ email: 'pat@acme.dk', event: 'signup_completed', at: new Date('2026-12-02T08:00:00Z') },
				]),
				now: () => NOW,
			},
			settings,
		)
		expect(updates[0]?.status).toBe('qualified')
		expect(comments[0]?.content).toContain('status moved from new_lead to qualified')
	})

	it('leaves the status alone when the loop has no rule', async () => {
		const { store, updates } = fakeStore([contact()])
		await runPosthogSignupSync(
			{
				store,
				reader: reader([
					{ email: 'pat@acme.dk', event: 'signup_completed', at: new Date('2026-12-02T08:00:00Z') },
				]),
				now: () => NOW,
			},
			settings,
		)
		expect(updates[0]?.status).toBeUndefined()
	})

	it('leaves contacts with a hold alone', async () => {
		for (const field of ['held_reason', 'dnc', 'needs_review']) {
			const { store, updates, linked } = fakeStore([contact({ metadata: { [field]: 'yes' } })])
			const result = await runPosthogSignupSync(
				{
					store,
					reader: reader([
						{
							email: 'pat@acme.dk',
							event: 'signup_completed',
							at: new Date('2026-12-02T08:00:00Z'),
						},
					]),
					now: () => NOW,
				},
				settings,
			)
			expect(updates).toHaveLength(0)
			expect(linked).toHaveLength(0)
			expect(result.counts.skipped_held).toBe(1)
		}
	})

	it('hands a sign-up with no contact to the model and creates nothing', async () => {
		const { store, updates } = fakeStore([])
		const result = await runPosthogSignupSync(
			{
				store,
				reader: reader([
					{
						email: 'new@startup.io',
						event: 'signup_completed',
						at: new Date('2026-12-02T08:00:00Z'),
					},
				]),
				now: () => NOW,
			},
			settings,
		)
		expect(updates).toHaveLength(0)
		expect(result.session?.prompt).toContain('new@startup.io')
		expect(result.session?.prompt).toContain('no_contact')
	})

	it('prefers the contact in the sales flow when several share an email', async () => {
		const { store, updates } = fakeStore([
			contact({ id: 'a' }),
			contact({ id: 'b', inSalesLoop: true }),
		])
		await runPosthogSignupSync(
			{
				store,
				reader: reader([
					{ email: 'pat@acme.dk', event: 'signup_completed', at: new Date('2026-12-02T08:00:00Z') },
				]),
				now: () => NOW,
			},
			settings,
		)
		expect(updates.map((u) => u.contactId)).toEqual(['b'])
	})

	it('ignores internal emails', async () => {
		const { store, updates } = fakeStore([contact({ email: 'dev@maskin.io' })])
		const result = await runPosthogSignupSync(
			{
				store,
				reader: reader([
					{
						email: 'dev@maskin.io',
						event: 'signup_completed',
						at: new Date('2026-12-02T08:00:00Z'),
					},
				]),
				now: () => NOW,
			},
			settings,
		)
		expect(updates).toHaveLength(0)
		expect(result.session).toBeNull()
	})

	it('never moves trial_active back to signed_up and writes nothing when nothing changed', async () => {
		const meta = {
			product_stage: 'trial_active',
			signed_up_at: '2026-12-01T08:00:00.000Z',
			trial_started_at: '2026-12-01T08:05:00.000Z',
			last_active_at: '2026-12-02T09:00:00.000Z',
			usage_note:
				'12 events in 7 days (agent_session_started x7, object_created x5). Source PostHog, 2026-12-02.',
		}
		const { store, updates, comments } = fakeStore([contact({ metadata: meta })])
		await runPosthogSignupSync(
			{
				store,
				reader: reader(
					[
						{
							email: 'pat@acme.dk',
							event: 'signup_completed',
							at: new Date('2026-12-02T08:00:00Z'),
						},
					],
					[activity('pat@acme.dk')],
				),
				now: () => NOW,
			},
			settings,
		)
		expect(updates).toHaveLength(0)
		expect(comments).toHaveLength(0)
	})

	it('lists a trial with three quiet working days once, not on every run', async () => {
		const meta = {
			product_stage: 'trial_active',
			signed_up_at: '2026-11-26T08:00:00.000Z',
			trial_started_at: '2026-11-26T08:05:00.000Z',
			last_active_at: '2026-11-27T09:00:00.000Z',
			owner: 'magnus',
		}
		const first = fakeStore([contact({ metadata: meta })])
		const run = (store: SignupSyncStore) =>
			runPosthogSignupSync({ store, reader: reader([], []), now: () => NOW }, settings)
		const result = await run(first.store)
		expect(result.session?.prompt).toContain('stalled_trial')
		expect(first.updates[0]?.metadata.nudge_listed_for).toBe('2026-11-27T09:00:00.000Z')

		const again = fakeStore([
			contact({ metadata: { ...meta, nudge_listed_for: '2026-11-27T09:00:00.000Z' } }),
		])
		expect((await run(again.store)).session).toBeNull()
	})

	it('does nothing when there is nothing to read', async () => {
		const { store } = fakeStore([])
		const result = await runPosthogSignupSync(
			{ store, reader: reader([]), now: () => NOW },
			settings,
		)
		expect(result.status).toBe('done')
		expect(result.session).toBeNull()
	})
})

describe('createPosthogReader', () => {
	it('sends HogQL with the bearer key and reads sign-ups and activity', async () => {
		const calls: Array<{ url: string; auth: string; query: string }> = []
		const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { query: { query: string } }
			calls.push({
				url: String(url),
				auth: String((init?.headers as Record<string, string>).Authorization),
				query: body.query.query,
			})
			const results = body.query.query.includes('first_at')
				? [
						['pat@acme.dk', 'signup_completed', '2026-12-02T08:00:00Z'],
						['bad', 'signup_completed', 'x'],
					]
				: [
						['pat@acme.dk', 'object_created', 5, '2026-12-02T09:00:00Z'],
						['pat@acme.dk', 'agent_session_started', 7, '2026-12-02T08:00:00Z'],
					]
			return new Response(JSON.stringify({ results }), { status: 200 })
		}) as unknown as typeof fetch
		const r = createPosthogReader({
			apiKey: 'phx_key',
			projectId: '191282',
			host: 'https://eu.i.posthog.com/',
			fetchImpl,
		})
		const signups = await r.signups(36)
		expect(signups).toEqual([
			{ email: 'pat@acme.dk', event: 'signup_completed', at: new Date('2026-12-02T08:00:00Z') },
		])
		const acts = await r.activity(['pat@acme.dk', "bad'; drop"])
		expect(acts).toHaveLength(1)
		expect(acts[0]?.count).toBe(12)
		expect(acts[0]?.top[0]?.event).toBe('agent_session_started')
		expect(calls[0]?.url).toBe('https://eu.i.posthog.com/api/projects/191282/query/')
		expect(calls[0]?.auth).toBe('Bearer phx_key')
		expect(calls[1]?.query).not.toContain('drop')
	})

	it('throws on a failed read so the run shows as failed', async () => {
		const fetchImpl = vi.fn(
			async () => new Response('no', { status: 401 }),
		) as unknown as typeof fetch
		const r = createPosthogReader({
			apiKey: 'k',
			projectId: '1',
			host: 'https://x.test',
			fetchImpl,
		})
		await expect(r.signups(36)).rejects.toThrow('status 401')
	})
})
