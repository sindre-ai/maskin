/**
 * Read-only report of accounts whose emails differ only by case (or surrounding spaces). Built to
 * dist/list-email-case-duplicates.js and run inside the production app container, so the database
 * URL stays in the container's own environment. Prints one JSON object per line: group number,
 * account id, type, created date and a masked email. Never prints a full address. Changes nothing.
 *
 *   node dist/list-email-case-duplicates.js
 *
 * Env: DATABASE_URL_DIRECT (or DATABASE_URL).
 */
import { createDb } from '@maskin/db'
import { listEmailCaseDuplicates } from '../lib/email-case-duplicates'

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL_DIRECT or DATABASE_URL is required')

const db = createDb(url)
const rows = await listEmailCaseDuplicates(db)
for (const row of rows) console.log(JSON.stringify(row))
console.error(
	`${rows.length} accounts in ${new Set(rows.map((r) => r.group)).size} groups of emails that differ only by case`,
)
process.exit(0)
