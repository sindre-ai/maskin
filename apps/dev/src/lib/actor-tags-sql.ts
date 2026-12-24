import { actors } from '@maskin/db/schema'
import { sql } from 'drizzle-orm'

/** The actor's tags off its metadata. Anything that is not an array reads as none. Writes go through PATCH, which stores a clean list. */
export const actorTagsSql = sql<
	string[]
>`CASE WHEN jsonb_typeof(${actors.metadata}->'tags') = 'array' THEN ${actors.metadata}->'tags' ELSE '[]'::jsonb END`
