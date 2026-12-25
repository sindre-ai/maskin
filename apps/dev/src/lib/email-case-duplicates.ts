import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import { sql } from 'drizzle-orm'

export interface EmailCaseDuplicate {
	/** 1, 2, 3 ... one number per set of accounts whose emails differ only by case. */
	group: number
	actorId: string
	type: string
	createdAt: string | null
	/** Masked, e.g. a***@g***.com. The full address never leaves the database. */
	maskedEmail: string
	/** Whether the stored address is already lower-case. */
	isLowercase: boolean
	hasPassword: boolean
}

/** First character of the name and of the domain, the rest hidden, the top-level part kept. */
export function maskEmail(email: string): string {
	const at = email.lastIndexOf('@')
	if (at < 1) return '***'
	const name = email.slice(0, at)
	const domain = email.slice(at + 1)
	const dot = domain.lastIndexOf('.')
	const host = dot > 0 ? domain.slice(0, dot) : domain
	const tld = dot > 0 ? domain.slice(dot) : ''
	return `${name[0]}***@${host[0] ?? ''}***${tld}`
}

/**
 * Read-only. Lists accounts whose emails are the same once trimmed and lower-cased, grouped, so a
 * person can decide what to do before the one-account-per-email rule is switched on. Nothing is
 * merged or changed.
 */
export async function listEmailCaseDuplicates(db: Database): Promise<EmailCaseDuplicate[]> {
	const rows = await db
		.select({
			id: actors.id,
			type: actors.type,
			email: actors.email,
			createdAt: actors.createdAt,
			hasPassword: sql<boolean>`${actors.passwordHash} is not null`,
			key: sql<string>`lower(btrim(${actors.email}))`,
		})
		.from(actors)
		.where(
			sql`${actors.email} is not null and lower(btrim(${actors.email})) in (
				select lower(btrim(email)) from actors where email is not null
				group by lower(btrim(email)) having count(*) > 1
			)`,
		)
		.orderBy(sql`lower(btrim(${actors.email}))`, actors.createdAt, actors.id)

	const groupOf = new Map<string, number>()
	return rows.map((r) => {
		let group = groupOf.get(r.key)
		if (group === undefined) {
			group = groupOf.size + 1
			groupOf.set(r.key, group)
		}
		const email = r.email ?? ''
		return {
			group,
			actorId: r.id,
			type: r.type,
			createdAt: r.createdAt ? r.createdAt.toISOString() : null,
			maskedEmail: maskEmail(email.trim()),
			isLowercase: email === email.toLowerCase(),
			hasPassword: Boolean(r.hasPassword),
		}
	})
}
