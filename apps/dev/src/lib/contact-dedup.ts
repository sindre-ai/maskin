import type { Database } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import { and, eq, notInArray, or, sql } from 'drizzle-orm'
import { createApiError } from './errors'
import { slugFromLinkedinUrl } from './integrations/providers/linkedin-unipile/linkedin-slug'

export interface ContactDuplicate {
	id: string
	title: string | null
}

// A contact in one of these statuses is no longer live, so its LinkedIn
// profile can be used again (same idea as RETIRED_KNOWLEDGE_STATUSES in
// knowledge-dedup.ts).
const RETIRED_CONTACT_STATUSES = ['archived']

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

/**
 * The profile slug of a contact's `metadata.linkedin_url`, or null when the
 * metadata has no usable LinkedIn profile URL. Case, `www`, a trailing slash
 * and a query string do not change the slug.
 */
export function contactLinkedinSlug(metadata: unknown): string | null {
	if (!metadata || typeof metadata !== 'object') return null
	return slugFromLinkedinUrl(
		(metadata as { linkedin_url?: unknown }).linkedin_url as string | undefined,
	)
}

/**
 * Finds an existing, live (not archived) `contact` in the workspace whose
 * `linkedin_url` carries exactly this profile slug. Name is never compared:
 * two real people can share a name. When several match, the oldest wins.
 */
export async function findContactDuplicate(
	db: Database,
	workspaceId: string,
	metadata: unknown,
): Promise<ContactDuplicate | null> {
	const slug = contactLinkedinSlug(metadata)
	if (!slug) return null

	const url = sql<string | null>`${objects.metadata}->>'linkedin_url'`
	// A stored url may hold the slug percent-encoded or decoded. SQL only
	// narrows (substring); equality on the slug is decided in code, so "martin"
	// never matches "martin-emil-55a6655".
	const patterns = [
		...new Set([slug, encodeURIComponent(slug).toLowerCase()].map((s) => `%/in/${escapeLike(s)}%`)),
	]
	const rows = await db
		.select({ id: objects.id, title: objects.title, url })
		.from(objects)
		.where(
			and(
				eq(objects.workspaceId, workspaceId),
				eq(objects.type, 'contact'),
				notInArray(objects.status, RETIRED_CONTACT_STATUSES),
				or(...patterns.map((p) => sql`lower(${url}) like ${p}`)),
			),
		)
		.orderBy(objects.createdAt, objects.id)

	const match = rows.find((row) => slugFromLinkedinUrl(row.url) === slug)
	return match ? { id: match.id, title: match.title } : null
}

/** The 409 body for a contact whose LinkedIn profile already belongs to another contact. */
export function contactDuplicateConflict(
	duplicate: ContactDuplicate,
	opts: { field: string; received: unknown; prefix?: string },
) {
	return createApiError(
		'CONFLICT',
		`${opts.prefix ?? 'A contact with this LinkedIn profile already exists'}: '${duplicate.title}' (${duplicate.id})`,
		[
			{
				field: opts.field,
				message: 'LinkedIn profile matches an existing, non-archived contact',
				received: `'${String(opts.received)}'`,
			},
		],
		`Update the existing contact (PATCH /api/objects/${duplicate.id}) or link them with a 'duplicates' relationship instead of creating a new one.`,
	)
}
