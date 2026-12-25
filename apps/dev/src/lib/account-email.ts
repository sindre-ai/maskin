import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import { sql } from 'drizzle-orm'

type ActorRow = typeof actors.$inferSelect

/**
 * The one spelling of an email every sign-in path looks up and saves: trimmed and lower-case.
 * Accounts made before this rule may still hold a mixed-case address, so lookups go through
 * lookupActorByEmail, which matches regardless of case.
 */
export function normalizeEmail(raw: string): string {
	return raw.trim().toLowerCase()
}

export type EmailLookup =
	| { kind: 'none' }
	| { kind: 'found'; actor: ActorRow }
	// Two or more accounts differ only by case and none of them is the address as typed. Picking
	// one could sign a person in to someone else's account, so callers refuse.
	| { kind: 'ambiguous' }

// More than any real case-only duplicate set; bounds the read.
const MAX_CASE_VARIANTS = 20

/**
 * Finds an account by email. An account stored exactly as typed (after trimming) wins, which keeps
 * every login that worked before the case rule working. Otherwise the case-insensitive match
 * counts only when exactly one account matches.
 */
export async function lookupActorByEmail(db: Database, rawEmail: string): Promise<EmailLookup> {
	const normalized = normalizeEmail(rawEmail)
	const typed = rawEmail.trim()
	const rows = await db
		.select()
		.from(actors)
		.where(sql`lower(${actors.email}) = ${normalized}`)
		.limit(MAX_CASE_VARIANTS)
	const exact = rows.find((r) => r.email === typed)
	if (exact) return { kind: 'found', actor: exact }
	if (rows.length === 1 && rows[0]) return { kind: 'found', actor: rows[0] }
	if (rows.length === 0) return { kind: 'none' }
	return { kind: 'ambiguous' }
}

/** The account for an email, or undefined when there is none or the match is ambiguous. */
export async function findActorByEmail(db: Database, rawEmail: string) {
	const found = await lookupActorByEmail(db, rawEmail)
	return found.kind === 'found' ? found.actor : undefined
}

/** True when any account holds this email in any case. Sign-up refuses on it. */
export async function isEmailTaken(db: Database, rawEmail: string): Promise<boolean> {
	const [row] = await db
		.select({ id: actors.id })
		.from(actors)
		.where(sql`lower(${actors.email}) = ${normalizeEmail(rawEmail)}`)
		.limit(1)
	return Boolean(row)
}
