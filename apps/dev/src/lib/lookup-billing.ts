import { createHmac } from 'node:crypto'
import type { Database } from '@maskin/db'
import { lookupCalls, lookupFreeUses, workspaceCreditLedger, workspaces } from '@maskin/db/schema'
import { and, count, eq, gte, sql } from 'drizzle-orm'
import { evictBillingUsage } from './billing-usage-cache'
import { normalizeToUsdMinor } from './credit-billing'
import { recordEvent } from './events/record-event'
import { creditBalanceCents } from './llm-routing'
import type { WorkspaceSettings } from './types'

// Charging for prospecting lookups: each lookup is counted and paid for once per call id.
//
// Order of use, per lookup:
//   1. the free allowance (only when the caller passes a verified email, i.e. an outsider),
//   2. the included lookups of the workspace's prospecting tier,
//   3. the workspace credit balance, at LOOKUP_PRICE_DKK_MINOR a lookup,
//   4. otherwise a plain answer with one link. Nothing is ever charged automatically.
//
// A lookup is its own debit. It never goes through `debitCreditForSession`, and its ledger row
// carries `accountedOverageCents: 0`, so the session-end debit never counts a lookup and a lookup
// never shrinks a session's overage slice.

/**
 * Free lookups per person, one time. Keyed on the normalised email, not on the workspace. The count
 * lives in lookup_free_uses, which has no link to workspaces, so deleting a workspace never gives
 * free lookups back.
 */
export const FREE_LOOKUPS_PER_PERSON = 2

/** Price of one lookup bought with credits: 2 kr, in kroner minor units (øre). */
export const LOOKUP_PRICE_DKK_MINOR = 200

/**
 * The same price in USD cents, the unit of the credit balance. Uses the fixed reference already
 * used for top-ups (349 DKK = $50), so there is no live exchange rate here either.
 */
export const LOOKUP_PRICE_USD_CENTS = normalizeToUsdMinor(LOOKUP_PRICE_DKK_MINOR, 'dkk')

export type LookupSource = 'free' | 'tier' | 'credit'

export type LookupChargeResult =
	| {
			status: 'charged' | 'duplicate'
			source: LookupSource
			/** USD cents taken from the credit balance for this call. 0 for free and tier. */
			priceChargedCents: number
	  }
	| {
			status: 'out_of_allowance'
			/** Plain words for the person, with one link. No kroner and no token counts. */
			message: string
	  }

const MIN_SECRET_LENGTH = 32
const MAX_CALL_ID_LENGTH = 200
const MAX_CALL_NAME_LENGTH = 100

function freeKeySecret(): string | null {
	const raw = process.env.LOOKUP_FREE_KEY_SECRET?.trim()
	return raw && raw.length >= MIN_SECRET_LENGTH ? raw : null
}

/**
 * One person, one key: lowercased, plus-tag removed from the part before the @, and for gmail.com
 * and googlemail.com dots removed from that part and googlemail treated as gmail. Returns null for
 * something that is not an address.
 */
export function normalizeEmailForAllowance(email: string): string | null {
	const trimmed = email.trim().toLowerCase()
	const at = trimmed.lastIndexOf('@')
	if (at <= 0 || at === trimmed.length - 1) return null
	let local = trimmed.slice(0, at)
	let domain = trimmed.slice(at + 1)
	if (/\s/.test(local) || /\s/.test(domain) || domain.includes('@')) return null
	const plus = local.indexOf('+')
	if (plus >= 0) local = local.slice(0, plus)
	if (domain === 'googlemail.com') domain = 'gmail.com'
	if (domain === 'gmail.com') local = local.replaceAll('.', '')
	if (!local) return null
	return `${local}@${domain}`
}

/**
 * Keyed hash of the normalised email (HMAC-SHA256, hex). The secret LOOKUP_FREE_KEY_SECRET must
 * never be rotated: a new secret gives every person a new key and wipes everyone's free history. Returns null when the email is not an
 * address or when no key is configured: the free allowance then refuses rather than count against
 * an unkeyed value.
 */
export function freeAllowanceKey(email: string): string | null {
	const key = freeKeySecret()
	if (!key) return null
	const normalised = normalizeEmailForAllowance(email)
	if (!normalised) return null
	return createHmac('sha256', key).update(`lookup_free:${normalised}`).digest('hex')
}

function outOfAllowanceMessage(workspaceId: string): string {
	const base = process.env.APP_URL?.trim().replace(/\/+$/, '') || 'https://maskin.io'
	return `You have used all the lookups you can make for now. To keep going, add credit here: ${base}/${workspaceId}/settings/billing`
}

type ChargeParams = {
	db: Database
	workspaceId: string
	/** The caller's id for this call. The same id sent twice is one row and one debit. */
	callId: string
	/** Name of the lookup tool, e.g. the tool that was called. Never a firm name or number. */
	callName: string
	actorId: string
	sessionId?: string | null
	/**
	 * The verified email of an outsider. Set it only for a person who connected from outside a
	 * workspace: it turns the free allowance on. Leave it out for members.
	 */
	freeAllowanceEmail?: string | null
}

type BillingRaw = {
	status?: string
	credit_balance_cents?: number
	lookup_included?: number
	lookup_period_start?: number
}

/**
 * Counts and pays for one lookup. The duplicate check, the allowance check and the debit run in one
 * transaction under the workspace row lock; the free draw also holds a lock on the email key (taken
 * first, always in that order), so two parallel calls cannot both pass on the last unit.
 */
export async function chargeLookup(params: ChargeParams): Promise<LookupChargeResult> {
	const { db, workspaceId, callId, callName, actorId } = params
	if (!callId || callId.length > MAX_CALL_ID_LENGTH) throw new TypeError('Invalid lookup call id')
	if (!callName || callName.length > MAX_CALL_NAME_LENGTH) {
		throw new TypeError('Invalid lookup call name')
	}
	const freeKey = params.freeAllowanceEmail ? freeAllowanceKey(params.freeAllowanceEmail) : null

	let creditDebited = false
	const result = await db.transaction(async (tx): Promise<LookupChargeResult> => {
		// Lock order: email key first, workspace second. Every caller does the same, so two calls
		// cannot wait on each other.
		if (freeKey) {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtextextended(${`lookup_free:${freeKey}`}, 0))`,
			)
		}
		const [workspace] = await tx
			.select({ id: workspaces.id, settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.for('update')
			.limit(1)
		if (!workspace) throw new Error('Workspace not found')

		// Same call id again: no second row, no second debit.
		const [existing] = await tx
			.select({ source: lookupCalls.source, price: lookupCalls.priceChargedCents })
			.from(lookupCalls)
			.where(and(eq(lookupCalls.workspaceId, workspaceId), eq(lookupCalls.callId, callId)))
			.limit(1)
		if (existing) {
			return {
				status: 'duplicate',
				source: existing.source as LookupSource,
				priceChargedCents: existing.price,
			}
		}

		const insertRow = async (source: LookupSource, priceChargedCents: number) => {
			await tx.insert(lookupCalls).values({
				workspaceId,
				callId,
				callName,
				actorId,
				sessionId: params.sessionId ?? null,
				source,
				priceChargedCents,
			})
		}

		// 1. Free allowance, per person.
		if (freeKey) {
			// One atomic step: take a unit only while the person has fewer than the allowance.
			const taken = await tx
				.insert(lookupFreeUses)
				.values({ freeKeyHash: freeKey, used: 1 })
				.onConflictDoUpdate({
					target: lookupFreeUses.freeKeyHash,
					set: { used: sql`${lookupFreeUses.used} + 1`, updatedAt: new Date() },
					setWhere: sql`${lookupFreeUses.used} < ${FREE_LOOKUPS_PER_PERSON}`,
				})
				.returning({ used: lookupFreeUses.used })
			if (taken.length > 0) {
				await insertRow('free', 0)
				return { status: 'charged', source: 'free', priceChargedCents: 0 }
			}
		}

		const settings = (workspace.settings ?? {}) as { billing?: BillingRaw }
		const billing = settings.billing ?? {}

		// 2. Included lookups of the prospecting tier, within the tier's period.
		const included = typeof billing.lookup_included === 'number' ? billing.lookup_included : 0
		if (included > 0) {
			const periodStartMs =
				typeof billing.lookup_period_start === 'number' ? billing.lookup_period_start * 1000 : 0
			const [used] = await tx
				.select({ n: count() })
				.from(lookupCalls)
				.where(
					and(
						eq(lookupCalls.workspaceId, workspaceId),
						eq(lookupCalls.source, 'tier'),
						gte(lookupCalls.createdAt, new Date(periodStartMs)),
					),
				)
			if ((used?.n ?? 0) < included) {
				await insertRow('tier', 0)
				return { status: 'charged', source: 'tier', priceChargedCents: 0 }
			}
		}

		// 3. Credits, one balance per workspace. Spendable only while the account is in good
		// standing, as for sessions. A lookup that does not fit in the balance is not charged.
		const asBilling = billing as WorkspaceSettings['billing']
		const balance = creditBalanceCents(asBilling)
		const spendable = billing.status !== 'past_due' && billing.status !== 'canceled'
		if (spendable && balance >= LOOKUP_PRICE_USD_CENTS) {
			const balanceAfter = balance - LOOKUP_PRICE_USD_CENTS
			await insertRow('credit', LOOKUP_PRICE_USD_CENTS)
			await tx.insert(workspaceCreditLedger).values({
				workspaceId,
				type: 'debit',
				amountCents: -LOOKUP_PRICE_USD_CENTS,
				balanceAfterCents: balanceAfter,
				accountedOverageCents: 0,
			})
			await tx
				.update(workspaces)
				.set({
					settings: sql`jsonb_set(${workspaces.settings}, '{billing,credit_balance_cents}', to_jsonb(${balanceAfter}::bigint), true)`,
					updatedAt: new Date(),
				})
				.where(eq(workspaces.id, workspaceId))
			await recordEvent(tx, {
				workspaceId,
				actorId,
				action: 'lookup_credit_debited',
				entityType: 'workspace',
				entityId: workspaceId,
				data: {
					call_name: callName,
					debited_cents: LOOKUP_PRICE_USD_CENTS,
					balance_after_cents: balanceAfter,
				},
			})
			creditDebited = true
			return { status: 'charged', source: 'credit', priceChargedCents: LOOKUP_PRICE_USD_CENTS }
		}

		// 4. Nothing left. Nothing is written and nothing is charged.
		return { status: 'out_of_allowance', message: outOfAllowanceMessage(workspaceId) }
	})

	// The usage cache may have been filled before this commit; drop it now the debit is visible.
	if (creditDebited) evictBillingUsage(workspaceId)
	return result
}
