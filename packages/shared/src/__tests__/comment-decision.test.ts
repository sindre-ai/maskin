import { describe, expect, it } from 'vitest'
import {
	ASK_EXPIRY_MS,
	type CommentDecision,
	type CommentDecisionOption,
	commentDecisionSchema,
	findDefaultOnSilenceOption,
	findStatusActionViolations,
	isDecisionExpired,
	isPlainSendApproval,
	validateDecisionProse,
	withAskExpiry,
} from '../schemas/comment-decision'
import { createCommentSchema } from '../schemas/events'

function buildDecision(overrides: Partial<CommentDecision> = {}): CommentDecision {
	return {
		title: 'Is the onboarding bet worth running?',
		summary:
			'3 of 5 signups stall on step 2, costing about 40 activations a week. I have drafted the replacement copy.',
		ask: 'This changes what every new customer sees first, so I will not ship it alone.',
		options: [
			{
				label: '7-day window',
				recommended: true,
				consequences: ['Ships with cycle 1 tomorrow', 'Adds 18 support tickets in week one'],
			},
			{
				label: 'Hold',
				consequences: ['Nothing ships this cycle', 'Keeps losing 40 activations a week'],
			},
		],
		...overrides,
	}
}

/** Every violation quotes its own field, so tests assert on the pair. */
function violate(decision: CommentDecision) {
	return validateDecisionProse(decision).map((violation) => violation.path)
}

describe('commentDecisionSchema', () => {
	it('accepts an optional destructive flag on an option and rejects a non-boolean', () => {
		const [first, second] = buildDecision().options
		const withFlag = buildDecision({
			options: [
				{ ...(first as CommentDecisionOption), destructive: true },
				second as CommentDecisionOption,
			],
		})
		const parsed = commentDecisionSchema.safeParse(withFlag)
		expect(parsed.success && parsed.data.options[0]?.destructive).toBe(true)
		const bad = {
			...withFlag,
			options: [{ ...withFlag.options[0], destructive: 'yes' }, second],
		}
		expect(commentDecisionSchema.safeParse(bad).success).toBe(false)
	})

	it('accepts a well-formed decision', () => {
		expect(commentDecisionSchema.safeParse(buildDecision()).success).toBe(true)
		expect(validateDecisionProse(buildDecision())).toEqual([])
	})

	it('rejects fewer than 2 or more than 3 options at the schema layer', () => {
		const one = buildDecision({ options: buildDecision().options.slice(0, 1) })
		expect(commentDecisionSchema.safeParse(one).success).toBe(false)

		const four = buildDecision({
			options: Array.from({ length: 4 }, (_, index) => ({
				label: `Option ${index}`,
				consequences: ['Ships today', 'Costs a week'],
			})),
		})
		expect(commentDecisionSchema.safeParse(four).success).toBe(false)
	})

	it('rejects an option with fewer than 2 consequence lines', () => {
		const decision = buildDecision({
			options: [
				{ label: 'Hold', recommended: true, consequences: ['Nothing ships'] },
				{ label: 'Ship', consequences: ['Goes out today', 'No rollback'] },
			],
		})
		expect(commentDecisionSchema.safeParse(decision).success).toBe(false)
	})
})

describe('validateDecisionProse', () => {
	it('rejects a title outside 2-9 words, naming the count', () => {
		const [violation] = validateDecisionProse(buildDecision({ title: 'Onboarding' }))
		expect(violation?.path).toBe('title')
		expect(violation?.message).toContain('got 1')
		expect(violation?.message).toContain('"Onboarding"')

		expect(
			violate(
				buildDecision({
					title: 'Should we consider whether the onboarding bet is really worth running now?',
				}),
			),
		).toContain('title')
	})

	it('rejects a title that opens with a verb-ing status', () => {
		const violations = validateDecisionProse(
			buildDecision({ title: 'Reviewing the onboarding bet' }),
		)
		expect(violations.some((v) => v.path === 'title' && v.message.includes('status'))).toBe(true)
	})

	it('allows a short -ing word that is not a status verb', () => {
		expect(violate(buildDecision({ title: 'Ring the vendor today?' }))).not.toContain('title')
	})

	it('rejects a summary longer than 2 sentences', () => {
		const decision = buildDecision({
			summary: 'Step 2 loses 40 a week. I drafted the copy. I also wrote the migration.',
		})
		const violations = validateDecisionProse(decision)
		expect(violations.some((v) => v.path === 'summary' && v.message.includes('got 3'))).toBe(true)
	})

	it('accepts a summary with no number', () => {
		const decision = buildDecision({
			summary: 'Most signups stall on step two. The replacement copy is drafted; shipping is open.',
		})
		expect(violate(decision)).not.toContain('summary')
	})

	it('rejects a summary that carries a source path', () => {
		const decision = buildDecision({
			summary: 'The change in apps/web/src/feed-card.tsx is done. Shipping is open.',
		})
		expect(
			validateDecisionProse(decision).some(
				(v) => v.path === 'summary' && v.message.includes('source path'),
			),
		).toBe(true)
	})

	it('rejects a title that is not a question', () => {
		expect(violate(buildDecision({ title: 'Onboarding bet go or no go' }))).toContain('title')
	})

	it('accepts a decision with no ask, and still checks an ask that is there', () => {
		const { ask: _ask, ...withoutAsk } = buildDecision()
		expect(commentDecisionSchema.safeParse(withoutAsk).success).toBe(true)
		expect(validateDecisionProse(withoutAsk as CommentDecision)).toEqual([])
		expect(violate(buildDecision({ ask: 'Ship it. Now.' }))).toContain('ask')
	})

	it('rejects a summary that restates the title', () => {
		const decision = buildDecision({
			title: 'Is the onboarding bet worth running?',
			summary: 'The onboarding bet may be worth running, on 3 signals.',
		})
		expect(
			validateDecisionProse(decision).some(
				(v) => v.path === 'summary' && v.message.includes('restates the title'),
			),
		).toBe(true)
	})

	it('rejects an ask that is not one first-person sentence', () => {
		expect(violate(buildDecision({ ask: 'Approval is needed before this ships.' }))).toContain(
			'ask',
		)
		expect(
			validateDecisionProse(buildDecision({ ask: 'I need a call. I cannot make it alone.' })).some(
				(v) => v.path === 'ask' && v.message.includes('one sentence'),
			),
		).toBe(true)
	})

	it('requires exactly one recommended option', () => {
		const none = buildDecision({
			options: buildDecision().options.map((option) => ({ ...option, recommended: false })),
		})
		expect(
			validateDecisionProse(none).some((v) => v.path === 'options' && v.message.includes('got 0')),
		).toBe(true)

		const both = buildDecision({
			options: buildDecision().options.map((option) => ({ ...option, recommended: true })),
		})
		expect(
			validateDecisionProse(both).some((v) => v.path === 'options' && v.message.includes('got 2')),
		).toBe(true)
	})

	it('lets a server-built card name no recommended option, but never two', () => {
		const none = buildDecision({
			options: buildDecision().options.map((option) => ({ ...option, recommended: false })),
		})
		const both = buildDecision({
			options: buildDecision().options.map((option) => ({ ...option, recommended: true })),
		})
		const allow = { allowNoRecommended: true }
		expect(validateDecisionProse(none, new Date(), allow)).toEqual([])
		expect(
			validateDecisionProse(both, new Date(), allow).some(
				(v) => v.path === 'options' && v.message.includes('got 2'),
			),
		).toBe(true)
	})

	it('rejects an option label over 4 words', () => {
		const decision = buildDecision({
			options: [
				{
					label: 'Ship it in a seven day window',
					recommended: true,
					consequences: ['Ships tomorrow', 'Adds 18 tickets'],
				},
				{ label: 'Hold', consequences: ['Nothing ships', 'Costs 40 a week'] },
			],
		})
		expect(violate(decision)).toContain('options.0.label')
	})

	it('rejects a consequence carrying more than one clause', () => {
		const decision = buildDecision({
			options: [
				{
					label: 'Ship',
					recommended: true,
					consequences: ['Ships tomorrow, and adds 18 tickets', 'Costs nothing'],
				},
				{ label: 'Hold', consequences: ['Nothing ships', 'Costs 40 a week'] },
			],
		})
		expect(violate(decision)).toContain('options.0.consequences.0')
	})

	it('rejects em-dashes, emoji and hedge words anywhere in the block', () => {
		expect(violate(buildDecision({ ask: 'I will not ship this — it needs a person.' }))).toContain(
			'ask',
		)
		expect(violate(buildDecision({ ask: 'I will not ship this alone 🚀' }))).toContain('ask')
		expect(
			validateDecisionProse(
				buildDecision({
					summary: 'Step 2 costs us significantly more than 3 others. I drafted the copy.',
				}),
			).some((v) => v.path === 'summary' && v.message.includes('significantly')),
		).toBe(true)
	})

	// The whole point of the hard-reject design: one retry has to be enough, so
	// a decision that breaks several rules reports all of them at once.
	it('reports every violation rather than stopping at the first', () => {
		const decision = buildDecision({
			title: 'Reviewing',
			summary: 'It is quite bad — really.',
			ask: 'Approval is needed.',
		})
		const paths = violate(decision)
		expect(new Set(paths)).toEqual(new Set(['title', 'summary', 'ask']))
		expect(paths.length).toBeGreaterThan(3)
	})
})

describe('create_comment agent-facing docs', () => {
	// The descriptions are the enforcement mechanism: the MCP SDK turns them
	// into the tool's JSON Schema property docs, which is where an agent reads
	// the format. Losing them would silently remove the spec.
	it('carries the decision format on the schema an agent reads', () => {
		const decision = createCommentSchema.shape.decision
		expect(decision.description).toContain('For You')
		expect(decision.description).toContain('mentions')

		const shape = commentDecisionSchema.shape
		expect(shape.title.description).toContain('9 words or fewer')
		expect(shape.summary.description).toContain('Never restate the title')
		expect(shape.ask.description).toContain('first person')
		expect(shape.options.description).toContain('exactly one marked recommended')
	})
})

describe('decision draft', () => {
	const DRAFT = {
		label: 'Email to Hans',
		to: 'Hans Jensen, Netwerk',
		body: 'Hej Hans,\n\nJeg så at du opsagde fakturering den 12. Må jeg ringe i morgen?\n\nMvh Seb',
	}

	it('accepts a draft with a label, a recipient and a body', () => {
		const parsed = commentDecisionSchema.safeParse(buildDecision({ draft: DRAFT }))

		expect(parsed.success && parsed.data.draft).toEqual(DRAFT)
	})

	it('accepts a draft that only points at the object holding it', () => {
		const object_id = '33333333-3333-4333-8333-333333333333'

		const parsed = commentDecisionSchema.safeParse(buildDecision({ draft: { object_id } }))

		expect(parsed.success && parsed.data.draft).toEqual({ object_id })
	})

	it('rejects a draft with neither an object nor a body', () => {
		const parsed = commentDecisionSchema.safeParse(
			buildDecision({ draft: { label: 'Email to Hans' } }),
		)

		expect(parsed.success).toBe(false)
	})

	it('accepts a draft with no recipient, for a public post', () => {
		const parsed = commentDecisionSchema.safeParse(
			buildDecision({ draft: { label: 'LinkedIn post', body: 'We shipped it.' } }),
		)

		expect(parsed.success).toBe(true)
	})

	it('rejects an empty body, an empty label and a label over 30 characters', () => {
		for (const draft of [
			{ ...DRAFT, body: '' },
			{ ...DRAFT, label: '' },
			{ ...DRAFT, label: 'x'.repeat(31) },
		]) {
			expect(commentDecisionSchema.safeParse(buildDecision({ draft })).success).toBe(false)
		}
	})

	it('does not run the prose rules over the draft, so a human can keep a dash, a hedge word and an emoji', () => {
		const draft = {
			label: 'Slack message',
			body: 'Many thanks, this is great \u2014 really \u{1F680}. Several of us agree.',
		}

		expect(validateDecisionProse(buildDecision({ draft }))).toEqual([])
	})

	it('still checks the rest of the card when a draft is attached', () => {
		const decision = buildDecision({ draft: DRAFT, ask: 'Should we send it now?' })

		expect(violate(decision)).toContain('ask')
	})

	it('survives create_comment parsing end to end', () => {
		const parsed = createCommentSchema.safeParse({
			entity_id: '11111111-1111-4111-8111-111111111111',
			content: 'Approve the Danish note to Hans.',
			mentions: ['22222222-2222-4222-8222-222222222222'],
			decision: buildDecision({ draft: DRAFT }),
		})

		expect(parsed.success && parsed.data.decision?.draft).toEqual(DRAFT)
	})

	it('leaves a decision without a draft exactly as it was', () => {
		const parsed = commentDecisionSchema.safeParse(buildDecision())

		expect(parsed.success && 'draft' in parsed.data).toBe(false)
	})
})

describe('findStatusActionViolations', () => {
	const statuses = ['opportunity', 'define', 'active', 'live', 'in_progress']
	const flip = (title: string, extra: Partial<CommentDecision> = {}) =>
		buildDecision({ title, ...extra })

	it('flags a card that asks to flip a bet to a status and names the fix', () => {
		const found = findStatusActionViolations(flip('Flip the onboarding bet to active?'), statuses)
		expect(found).toHaveLength(1)
		expect(found[0]?.message).toContain('"set_status": { "status": "active" }')
	})

	it('reads a verb up to five words before the status, and underscore statuses as words', () => {
		expect(
			findStatusActionViolations(flip('Promote concurrent-edit bet to define?'), statuses),
		).toHaveLength(1)
		expect(
			findStatusActionViolations(flip('Move this task to in progress?'), statuses),
		).toHaveLength(1)
	})

	it('leaves a card alone when no verb sits near a status name', () => {
		expect(findStatusActionViolations(flip('Park the launch email?'), statuses)).toEqual([])
		expect(findStatusActionViolations(flip('Is the live demo ready?'), statuses)).toEqual([])
	})

	it('leaves a card alone when an option already has set_status, a draft, or the opt-out', () => {
		const title = 'Flip the onboarding bet to active?'
		const [first, second] = buildDecision().options as [
			CommentDecisionOption,
			CommentDecisionOption,
		]
		const withButton = flip(title, {
			options: [{ ...first, set_status: { status: 'active' } }, second],
		})
		expect(findStatusActionViolations(withButton, statuses)).toEqual([])
		expect(
			findStatusActionViolations(
				flip(title, { draft: { object_id: crypto.randomUUID() } }),
				statuses,
			),
		).toEqual([])
		expect(findStatusActionViolations(flip(title, { no_status_action: true }), statuses)).toEqual(
			[],
		)
	})
})

describe('expires_at', () => {
	const now = new Date('2026-11-02T12:00:00Z')

	it('accepts an ISO date-time with an offset and rejects other text', () => {
		const base = buildDecision()
		expect(
			commentDecisionSchema.safeParse({ ...base, expires_at: '2026-11-05T17:00:00Z' }).success,
		).toBe(true)
		expect(
			commentDecisionSchema.safeParse({ ...base, expires_at: '2026-11-05T17:00:00+01:00' }).success,
		).toBe(true)
		expect(commentDecisionSchema.safeParse({ ...base, expires_at: 'Thursday' }).success).toBe(false)
	})

	it('rejects a date that is already past when the card is posted', () => {
		const violations = validateDecisionProse(
			buildDecision({ expires_at: '2026-10-29T17:00:00Z' }),
			now,
		)
		expect(violations.map((v) => v.path)).toEqual(['expires_at'])
	})

	it('allows a future date and a card without one', () => {
		expect(
			validateDecisionProse(buildDecision({ expires_at: '2026-11-05T17:00:00Z' }), now),
		).toEqual([])
		expect(validateDecisionProse(buildDecision(), now)).toEqual([])
	})

	it('treats a card as expired only once the date has passed', () => {
		expect(isDecisionExpired(buildDecision({ expires_at: '2026-11-02T11:59:59Z' }), now)).toBe(true)
		expect(isDecisionExpired(buildDecision({ expires_at: '2026-11-02T12:00:01Z' }), now)).toBe(
			false,
		)
		expect(isDecisionExpired(buildDecision(), now)).toBe(false)
		expect(isDecisionExpired(null, now)).toBe(false)
	})
})

describe('default_on_silence', () => {
	const future = '2999-01-01T00:00:00Z'
	const withDefault = (overrides: Partial<CommentDecision> = {}) => {
		const [first, second] = buildDecision().options as [
			CommentDecisionOption,
			CommentDecisionOption,
		]
		return buildDecision({
			options: [{ ...first, default_on_silence: true }, second],
			expires_at: future,
			...overrides,
		})
	}

	it('accepts one reversible default with a deadline', () => {
		expect(validateDecisionProse(withDefault(), new Date('2026-11-02T12:00:00Z'))).toEqual([])
		expect(findDefaultOnSilenceOption(withDefault())?.label).toBe('7-day window')
	})

	it('finds no default on a card without one', () => {
		expect(findDefaultOnSilenceOption(buildDecision())).toBeNull()
	})

	it('needs a deadline', () => {
		expect(violate(withDefault({ expires_at: undefined }))).toEqual([
			'options.0.default_on_silence',
		])
	})

	it('allows only one default', () => {
		const decision = withDefault()
		const [first, second] = decision.options as [CommentDecisionOption, CommentDecisionOption]
		const two = { ...decision, options: [first, { ...second, default_on_silence: true }] }
		expect(violate(two)).toEqual(['options.0.default_on_silence'])
	})

	it('is refused on a destructive default', () => {
		const decision = withDefault()
		const [first, second] = decision.options as [CommentDecisionOption, CommentDecisionOption]
		expect(
			violate({
				...decision,
				no_draft_needed: true,
				options: [{ ...first, destructive: true }, second],
			}),
		).toEqual(['options.0.default_on_silence'])
	})

	it('is refused when another option is destructive', () => {
		const decision = withDefault()
		const [first, second] = decision.options as [CommentDecisionOption, CommentDecisionOption]
		expect(
			violate({
				...decision,
				no_draft_needed: true,
				options: [first, { ...second, destructive: true }],
			}),
		).toEqual(['options.0.default_on_silence'])
	})

	it('is refused when another option deletes an agent', () => {
		const decision = withDefault()
		const [first, second] = decision.options as [CommentDecisionOption, CommentDecisionOption]
		const deleting = {
			...second,
			delete_agent: { actor_id: '3f2b8f0e-8a47-4a58-9a0b-1c2d3e4f5a6b' },
		}
		expect(violate({ ...decision, options: [first, deleting] })).toEqual([
			'options.0.default_on_silence',
		])
	})

	it('is refused on a card with a draft', () => {
		expect(
			violate(withDefault({ draft: { object_id: '3f2b8f0e-8a47-4a58-9a0b-1c2d3e4f5a6b' } })),
		).toEqual(['options.0.default_on_silence'])
	})

	it('is refused on an option that moves a status', () => {
		const decision = withDefault()
		const [first, second] = decision.options as [CommentDecisionOption, CommentDecisionOption]
		expect(
			violate({ ...decision, options: [{ ...first, set_status: { status: 'active' } }, second] }),
		).toEqual(['options.0.default_on_silence'])
	})
})

describe('a destructive option needs a message to read', () => {
	const id = '3f2b8f0e-8a47-4a58-9a0b-1c2d3e4f5a6b'
	const sendCard = (overrides: Partial<CommentDecision> = {}) => {
		const [first, second] = buildDecision().options as [
			CommentDecisionOption,
			CommentDecisionOption,
		]
		return buildDecision({
			options: [{ ...first, label: 'Send it', destructive: true }, second],
			...overrides,
		})
	}

	it('refuses a send option with no draft, naming the option and the fix', () => {
		const found = validateDecisionProse(sendCard())
		expect(found.map((v) => v.path)).toEqual(['options.0.destructive'])
		expect(found[0]?.message).toContain('"Send it"')
		expect(found[0]?.message).toContain('draft')
		expect(found[0]?.message).toContain('drafts')
		expect(found[0]?.message).toContain('no_draft_needed')
	})

	it('accepts a send option with a draft', () => {
		expect(validateDecisionProse(sendCard({ draft: { object_id: id } }))).toEqual([])
	})

	it('accepts a send option with drafts', () => {
		expect(validateDecisionProse(sendCard({ drafts: [{ id: 'a', object_id: id }] }))).toEqual([])
	})

	it('accepts a destructive option that moves a status', () => {
		const [first, second] = buildDecision().options as [
			CommentDecisionOption,
			CommentDecisionOption,
		]
		const decision = buildDecision({
			options: [{ ...first, destructive: true, set_status: { status: 'done' } }, second],
		})
		expect(validateDecisionProse(decision)).toEqual([])
	})

	it('accepts a destructive option that deletes an agent', () => {
		const [first, second] = buildDecision().options as [
			CommentDecisionOption,
			CommentDecisionOption,
		]
		const decision = buildDecision({
			options: [{ ...first, destructive: true, delete_agent: { actor_id: id } }, second],
		})
		expect(validateDecisionProse(decision)).toEqual([])
	})

	it('accepts a spend or ship card that opts out with no_draft_needed', () => {
		expect(validateDecisionProse(sendCard({ no_draft_needed: true }))).toEqual([])
	})

	it('does not touch a card with no destructive option', () => {
		expect(validateDecisionProse(buildDecision())).toEqual([])
	})
})

describe('done_when on a decision', () => {
	const lines = [
		{
			text: 'The first 10 emails are sent and logged',
			checked_by: 'person' as const,
			needs_yes: true,
		},
		{
			text: 'At least 3 payments came in',
			checked_by: 'code' as const,
			reading: 'Stripe payments in the last 7 days',
			comparison: '>= 3',
		},
	]
	const withApprove = (overrides: Partial<CommentDecision> = {}) =>
		buildDecision({
			done_when: { questions: ['Who is the audience?'], lines },
			options: [
				{
					label: 'Approve',
					recommended: true,
					approve_done_when: true,
					consequences: ['Work starts on these lines', 'Lines that send still ask you'],
				},
				{ label: 'Hold', consequences: ['Nothing starts', 'The list stays a draft'] },
			],
			...overrides,
		})

	it('accepts a list with exactly one approving option', () => {
		const decision = withApprove()
		expect(commentDecisionSchema.safeParse(decision).success).toBe(true)
		expect(validateDecisionProse(decision)).toEqual([])
	})

	it('needs exactly one approve_done_when option', () => {
		const none = withApprove({
			options: [
				{ label: 'Go', recommended: true, consequences: ['Starts', 'Stops asking'] },
				{ label: 'Hold', consequences: ['Nothing starts', 'Stays a draft'] },
			],
		})
		expect(violate(none)).toContain('options')
	})

	it('refuses approve_done_when without a list', () => {
		const decision = withApprove({ done_when: undefined })
		expect(violate(decision)).toContain('options')
	})

	it('a code line needs a reading, and a person line may not carry one', () => {
		const decision = withApprove({
			done_when: {
				lines: [
					{ text: 'Payments came in', checked_by: 'code' },
					{ text: 'A person looked', checked_by: 'person', reading: 'something' },
				],
			},
		})
		expect(violate(decision)).toEqual(
			expect.arrayContaining(['done_when.lines.0.reading', 'done_when.lines.1.checked_by']),
		)
	})

	it('applies the wording rules to the questions and lines', () => {
		const decision = withApprove({
			done_when: { questions: ['Which — list?'], lines: [lines[0] as (typeof lines)[0]] },
		})
		expect(violate(decision)).toContain('done_when.questions.0')
	})

	it('rejects more than 8 lines', () => {
		const many = Array.from({ length: 9 }, (_, i) => ({
			text: `Line ${i}`,
			checked_by: 'person' as const,
		}))
		expect(
			commentDecisionSchema.safeParse(withApprove({ done_when: { lines: many } })).success,
		).toBe(false)
	})
})

describe('isPlainSendApproval', () => {
	const send: CommentDecisionOption = {
		label: 'Send it',
		recommended: true,
		destructive: true,
		consequences: ['The message goes out now', 'It cannot be recalled'],
	}
	const skip: CommentDecisionOption = {
		label: 'Skip',
		consequences: ['Nothing is sent', 'The draft stays'],
	}
	const hold: CommentDecisionOption = {
		label: 'Hold',
		consequences: ['Nothing is sent', 'The draft waits'],
	}
	const draft = { object_id: '11111111-1111-4111-8111-111111111111' }

	it('is true for one draft with a send and a skip', () => {
		expect(isPlainSendApproval(buildDecision({ draft, options: [send, skip] }))).toBe(true)
	})

	it('is true for a batch of drafts with a send, a skip and a hold', () => {
		expect(
			isPlainSendApproval(
				buildDecision({
					drafts: [
						{ ...draft, id: 'a' },
						{ body: 'Hi', id: 'b' },
					],
					options: [send, skip, hold],
				}),
			),
		).toBe(true)
	})

	it('is false for a real choice with no draft', () => {
		expect(isPlainSendApproval(buildDecision())).toBe(false)
		expect(isPlainSendApproval(buildDecision({ options: [send, skip] }))).toBe(false)
	})

	it('is false when an option is a choice other than send, skip or hold', () => {
		const later: CommentDecisionOption = {
			...send,
			label: 'Send tomorrow instead',
			recommended: false,
		}
		expect(isPlainSendApproval(buildDecision({ draft, options: [send, later] }))).toBe(false)
		const other: CommentDecisionOption = { label: 'Change the text', consequences: ['a', 'b'] }
		expect(isPlainSendApproval(buildDecision({ draft, options: [send, other] }))).toBe(false)
	})

	it('is false when the send also moves a status, deletes an agent or approves a list', () => {
		for (const extra of [
			{ set_status: { status: 'done' } },
			{ delete_agent: { actor_id: '22222222-2222-4222-8222-222222222222' } },
			{ approve_done_when: true },
		]) {
			expect(
				isPlainSendApproval(buildDecision({ draft, options: [{ ...send, ...extra }, skip] })),
			).toBe(false)
		}
	})

	it('is false when no option sends', () => {
		expect(isPlainSendApproval(buildDecision({ draft, options: [skip, hold] }))).toBe(false)
	})
})

describe('withAskExpiry', () => {
	const now = new Date('2026-12-28T12:00:00Z')

	it('gives a card with no deadline one 48 hours out', () => {
		const out = withAskExpiry(buildDecision(), { now, allowDefault: false })
		expect(out.decision.expires_at).toBe(new Date(now.getTime() + ASK_EXPIRY_MS).toISOString())
		expect(out.stampedExpiry).toBe(true)
		expect(out.stampedDefault).toBe(false)
		expect(validateDecisionProse(out.decision, now)).toEqual([])
	})

	it('keeps a deadline that is already set', () => {
		const out = withAskExpiry(buildDecision({ expires_at: '2999-01-01T00:00:00Z' }), {
			now,
			allowDefault: false,
		})
		expect(out.decision.expires_at).toBe('2999-01-01T00:00:00Z')
		expect(out.stampedExpiry).toBe(false)
	})

	it('names the recommended option as the default when allowed, and the card stays valid', () => {
		const out = withAskExpiry(buildDecision(), { now, allowDefault: true })
		expect(findDefaultOnSilenceOption(out.decision)?.label).toBe('7-day window')
		expect(out.stampedDefault).toBe(true)
		expect(validateDecisionProse(out.decision, now)).toEqual([])
	})

	it('keeps a default the author named', () => {
		const [first, second] = buildDecision().options as [
			CommentDecisionOption,
			CommentDecisionOption,
		]
		const out = withAskExpiry(
			buildDecision({ options: [first, { ...second, default_on_silence: true }] }),
			{ now, allowDefault: true },
		)
		expect(findDefaultOnSilenceOption(out.decision)?.label).toBe('Hold')
		expect(out.stampedDefault).toBe(false)
	})

	it.each([
		['a destructive option', (o: CommentDecisionOption) => ({ ...o, destructive: true })],
		[
			'a delete_agent option',
			(o: CommentDecisionOption) => ({
				...o,
				delete_agent: { actor_id: '00000000-0000-4000-8000-000000000001' },
			}),
		],
	])('names no default on a card with %s', (_name, change) => {
		const [first, second] = buildDecision().options as [
			CommentDecisionOption,
			CommentDecisionOption,
		]
		const out = withAskExpiry(
			buildDecision({ options: [first, change(second)], no_draft_needed: true }),
			{ now, allowDefault: true },
		)
		expect(out.stampedExpiry).toBe(true)
		expect(findDefaultOnSilenceOption(out.decision)).toBeNull()
	})

	it('names no default when the recommended option moves a status', () => {
		const [first, second] = buildDecision().options as [
			CommentDecisionOption,
			CommentDecisionOption,
		]
		const out = withAskExpiry(
			buildDecision({ options: [{ ...first, set_status: { status: 'done' } }, second] }),
			{ now, allowDefault: true },
		)
		expect(out.stampedExpiry).toBe(true)
		expect(findDefaultOnSilenceOption(out.decision)).toBeNull()
	})

	it('names no default on a card with a draft', () => {
		const out = withAskExpiry(buildDecision({ draft: { body: 'Hi Ada' } }), {
			now,
			allowDefault: true,
		})
		expect(findDefaultOnSilenceOption(out.decision)).toBeNull()
	})

	it('names no default on a card with a done-when list', () => {
		const out = withAskExpiry(
			buildDecision({ done_when: { lines: [{ text: 'It ships', checked_by: 'person' }] } }),
			{ now, allowDefault: true },
		)
		expect(findDefaultOnSilenceOption(out.decision)).toBeNull()
	})
})
