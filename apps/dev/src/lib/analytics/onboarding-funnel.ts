import type { Database } from '@maskin/db'
import { sessions } from '@maskin/db/schema'
import { actors, messages, workspaces } from '@maskin/db/schema'
import {
	type FlowErrorCategory,
	type FlowStepDetail,
	type FlowStepName,
	type FlowTrialState,
	workspaceSettingsSchema,
} from '@maskin/shared'
import { and, asc, count, eq, isNotNull, lt, ne, sql } from 'drizzle-orm'
import { logger } from '../logger'
import { startedByPerson } from '../session-access'
import { trackFlowError, trackFlowStep } from './flow-events'
import { SIGNUP_ONBOARDING_DELIVERY_KIND } from './onboarding-events'

// The server steps of the sign-up to first result flow (tracking plan, row 3). The web sends
// the first sign-up and the result-opened steps. Every step is sent on the person's own id,
// and the person's id is also the flow_id, so web and server steps land on one person and
// one flow without passing state between them.
const FLOW = 'signup_to_first_result' as const
type OnboardingStep = FlowStepName<typeof FLOW>

/** One step of the flow for one person. Best-effort: never throws. */
export function trackOnboardingStep(p: {
	workspaceId: string
	humanId: string
	step: OnboardingStep
	detail?: FlowStepDetail
}): Promise<void> {
	return trackFlowStep({
		workspaceId: p.workspaceId,
		actorId: p.humanId,
		flow: FLOW,
		step: p.step,
		flowId: p.humanId,
		detail: p.detail,
	})
}

/**
 * The workspace's card trial state for the first-result steps: awaiting_card, started, or none
 * (a paid plan, or a workspace made before the card step). Undefined when it cannot be read, so
 * the step is still sent without it. Never throws.
 */
export async function readTrialState(
	db: Database,
	workspaceId: string,
): Promise<FlowTrialState | undefined> {
	try {
		const [workspace] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.limit(1)
		if (!workspace) return undefined
		const parsed = workspaceSettingsSchema.partial().safeParse(workspace.settings ?? {})
		return parsed.success ? (parsed.data.billing?.trial_state ?? 'none') : undefined
	} catch (err) {
		logger.warn('Failed to read trial state', { workspaceId, error: String(err) })
		return undefined
	}
}

/**
 * `intro_clicked`, once, for the first message a person writes in the chat that opens with an
 * agent's intro. `via` says whether the message came from tapping a send step (the web marks it
 * with from_suggested_step) or was typed, and `step_index` which step was tapped. A fill step only
 * fills the message box, so it reads as typed once the person sends. Best-effort: never throws.
 */
export async function trackIntroReply(
	db: Database,
	p: {
		workspaceId: string
		conversationId: string
		humanId: string
		messageId: number
		tappedStepIndex: number | null
	},
): Promise<void> {
	try {
		const [firstHuman] = await db
			.select({ id: messages.id })
			.from(messages)
			.innerJoin(actors, eq(actors.id, messages.actorId))
			.where(and(eq(messages.conversationId, p.conversationId), eq(actors.type, 'human')))
			.orderBy(asc(messages.id))
			.limit(1)
		if (firstHuman?.id !== p.messageId) return
		const [opening] = await db
			.select({ metadata: messages.metadata })
			.from(messages)
			.where(eq(messages.conversationId, p.conversationId))
			.orderBy(asc(messages.id))
			.limit(1)
		const kind = (opening?.metadata as { delivery?: { kind?: string } } | null)?.delivery?.kind
		if (kind !== 'agent_intro') return
		await trackOnboardingStep({
			workspaceId: p.workspaceId,
			humanId: p.humanId,
			step: 'intro_clicked',
			detail:
				p.tappedStepIndex === null
					? { via: 'typed' }
					: { via: 'button', step_index: p.tappedStepIndex },
		})
	} catch (err) {
		logger.warn('Failed to emit intro_clicked', {
			conversationId: p.conversationId,
			error: String(err),
		})
	}
}

/**
 * `welcome_replied`, once, for the first message a person writes in their sign-up welcome chat.
 * The chat is told by the delivery marker on its opening (hidden) briefing, which is not a message
 * the person wrote and is not counted. This is the funnel step; `onboarding_second_message` is the
 * separate event for the person's second message, so one message never reaches both. Best-effort:
 * never throws.
 */
export async function trackWelcomeReply(
	db: Database,
	p: { workspaceId: string; conversationId: string; humanId: string },
): Promise<void> {
	try {
		const [opening] = await db
			.select({ metadata: messages.metadata })
			.from(messages)
			.where(eq(messages.conversationId, p.conversationId))
			.orderBy(asc(messages.id))
			.limit(1)
		const kind = (opening?.metadata as { delivery?: { kind?: string } } | null)?.delivery?.kind
		if (kind !== SIGNUP_ONBOARDING_DELIVERY_KIND) return

		const [written] = await db
			.select({ value: count() })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, p.conversationId),
					eq(messages.actorId, p.humanId),
					eq(messages.kind, 'message'),
					sql`${messages.metadata}->>'hidden_from_chat' IS DISTINCT FROM 'true'`,
				),
			)
		if (written?.value !== 1) return
		await trackOnboardingStep({
			workspaceId: p.workspaceId,
			humanId: p.humanId,
			step: 'welcome_replied',
		})
	} catch (err) {
		logger.warn('Failed to emit welcome_replied', {
			conversationId: p.conversationId,
			error: String(err),
		})
	}
}

type SessionFacts = Pick<
	typeof sessions.$inferSelect,
	'id' | 'workspaceId' | 'createdBy' | 'triggerId' | 'conversationId' | 'createdAt'
>

/**
 * The person whose first chat run this session is, or null. A run counts when a person started
 * it (no trigger, a human creator) in a chat, which leaves out the welcome session the platform
 * starts at sign-up and every trigger run. First means no earlier chat run by the same person in
 * the same workspace.
 */
async function humanOfFirstChatRun(db: Database, session: SessionFacts): Promise<string | null> {
	if (!session.conversationId || !session.createdAt) return null
	if (!(await startedByPerson(db, session))) return null
	const [earlier] = await db
		.select({ id: sessions.id })
		.from(sessions)
		.where(
			and(
				eq(sessions.workspaceId, session.workspaceId),
				eq(sessions.createdBy, session.createdBy),
				isNotNull(sessions.conversationId),
				ne(sessions.id, session.id),
				lt(sessions.createdAt, session.createdAt),
			),
		)
		.limit(1)
	return earlier ? null : session.createdBy
}

/** `first_run_started`, once, when a person's first chat run is created. Best-effort: never throws. */
export async function trackFirstRunStarted(db: Database, session: SessionFacts): Promise<void> {
	try {
		const humanId = await humanOfFirstChatRun(db, session)
		if (humanId) {
			const trialState = await readTrialState(db, session.workspaceId)
			await trackOnboardingStep({
				workspaceId: session.workspaceId,
				humanId,
				step: 'first_run_started',
				detail: trialState ? { trial_state: trialState } : undefined,
			})
		}
	} catch (err) {
		logger.warn('Failed to emit first_run_started', { sessionId: session.id, error: String(err) })
	}
}

/** Why a first run failed, as a category from the fixed list. Never the failure text. */
export function firstRunErrorCategory(p: {
	reasonCode: string | undefined
	outcome: 'failed' | 'timeout'
}): FlowErrorCategory {
	if (p.reasonCode === 'not_logged_in') return 'missing_model_key'
	return p.outcome === 'timeout' ? 'timeout' : 'unknown'
}

/**
 * The end of a person's first chat run: `first_run_completed` when it completed, `flow_error`
 * on that step when it failed or timed out. A stop or pause sends nothing. Best-effort: never throws.
 */
export async function trackFirstRunSettled(
	db: Database,
	sessionId: string,
	outcome: 'completed' | 'failed' | 'timeout' | 'user_stopped' | 'paused',
	reasonCode: string | undefined,
): Promise<void> {
	if (outcome === 'user_stopped' || outcome === 'paused') return
	try {
		const [session] = await db
			.select({
				id: sessions.id,
				workspaceId: sessions.workspaceId,
				createdBy: sessions.createdBy,
				triggerId: sessions.triggerId,
				conversationId: sessions.conversationId,
				createdAt: sessions.createdAt,
			})
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		if (!session) return
		const humanId = await humanOfFirstChatRun(db, session)
		if (!humanId) return
		const trialState = await readTrialState(db, session.workspaceId)
		if (outcome === 'completed') {
			await trackOnboardingStep({
				workspaceId: session.workspaceId,
				humanId,
				step: 'first_run_completed',
				detail: trialState ? { trial_state: trialState } : undefined,
			})
			return
		}
		await trackFlowError({
			workspaceId: session.workspaceId,
			actorId: humanId,
			flow: FLOW,
			step: 'first_run_completed',
			flowId: humanId,
			errorCategory: firstRunErrorCategory({ reasonCode, outcome }),
			trialState,
		})
	} catch (err) {
		logger.warn('Failed to emit first run result', { sessionId, error: String(err) })
	}
}

/**
 * Why a reply started no run, as a category from the fixed list. A trial with no card
 * (TrialNotStartedError) or a workspace with no working model key reads as `missing_model_key`;
 * anything else is `unknown`. Never the error text.
 */
export function startRefusalCategory(err: unknown): FlowErrorCategory {
	// By error name, not instanceof: this file stays free of the billing module's imports.
	const name = err instanceof Error ? err.name : ''
	return name === 'TrialNotStartedError' || name === 'LlmCredentialsUnavailableError'
		? 'missing_model_key'
		: 'unknown'
}

/**
 * `flow_error` on `first_run_started` when a person's reply in a chat started no run and they
 * have no earlier chat run: the first-run wall (no card, no key) that otherwise leaves nothing
 * behind. Replies from agents and later runs send nothing. Best-effort: never throws.
 */
export async function trackFirstRunRefused(
	db: Database,
	p: { workspaceId: string; humanId: string; err: unknown },
): Promise<void> {
	try {
		const [earlier] = await db
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					eq(sessions.workspaceId, p.workspaceId),
					eq(sessions.createdBy, p.humanId),
					isNotNull(sessions.conversationId),
				),
			)
			.limit(1)
		if (earlier) return
		const trialState = await readTrialState(db, p.workspaceId)
		await trackFlowError({
			workspaceId: p.workspaceId,
			actorId: p.humanId,
			flow: FLOW,
			step: 'first_run_started',
			flowId: p.humanId,
			errorCategory: startRefusalCategory(p.err),
			trialState,
		})
	} catch (err) {
		logger.warn('Failed to emit first_run_started error', {
			workspaceId: p.workspaceId,
			error: String(err),
		})
	}
}
