import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import { DEFAULT_UI_LANGUAGE, type UiLanguage, resolveUiLanguage } from '@maskin/shared'
import { eq, inArray, sql } from 'drizzle-orm'

/**
 * The language of a message the server writes to a person. The saved choice wins. Device (null)
 * has no device to look at on the server, so it gives English, as does anyone we cannot find.
 */
export function messageLanguage(saved: string | null | undefined): UiLanguage {
	return resolveUiLanguage(saved === 'da' || saved === 'en' ? saved : null)
}

/** The saved language of one person. Never throws: a failed read gives English. */
export async function languageOfActor(db: Database, actorId: string): Promise<UiLanguage> {
	try {
		const [row] = await db
			.select({ language: actors.language })
			.from(actors)
			.where(eq(actors.id, actorId))
			.limit(1)
		return messageLanguage(row?.language)
	} catch {
		return DEFAULT_UI_LANGUAGE
	}
}

/** The saved languages of several people in one read. Anyone not found is left out of the map. */
export async function languagesOfActors(
	db: Database,
	actorIds: string[],
): Promise<Map<string, UiLanguage>> {
	const out = new Map<string, UiLanguage>()
	if (actorIds.length === 0) return out
	try {
		const rows = await db
			.select({ id: actors.id, language: actors.language })
			.from(actors)
			.where(inArray(actors.id, actorIds))
		for (const r of rows) out.set(r.id, messageLanguage(r.language))
	} catch {
		// Leave the map empty: callers fall back to English.
	}
	return out
}

/** The saved language of the person with this address, or null when no account has it. */
export async function languageOfEmail(db: Database, email: string): Promise<UiLanguage | null> {
	try {
		const [row] = await db
			.select({ language: actors.language })
			.from(actors)
			.where(sql`lower(${actors.email}) = ${email.trim().toLowerCase()}`)
			.limit(1)
		return row ? messageLanguage(row.language) : null
	} catch {
		return null
	}
}

/**
 * The language of an invite mail. The person invited may already have an account and a saved
 * choice: that wins. Someone with no account yet has no choice to read, so the mail follows the
 * person who invites them (a Danish owner inviting a colleague writes to them in Danish).
 */
export async function inviteLanguage(
	db: Database,
	recipientEmail: string,
	inviterLanguage: string | null | undefined,
): Promise<UiLanguage> {
	return (await languageOfEmail(db, recipientEmail)) ?? messageLanguage(inviterLanguage)
}
