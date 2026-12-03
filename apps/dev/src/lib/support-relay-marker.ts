import { actors } from '@maskin/db/schema'
import { sql } from 'drizzle-orm'

/**
 * Where a support-chat relay actor is marked: actors.metadata.support_relay.workspace_id. A relay
 * actor is a hidden, human-type actor that only authors copied messages (services/support-relay.ts).
 * It is never a person: no email, no key, no workspace membership row.
 */
export const SUPPORT_RELAY_MARKER = 'support_relay'

/**
 * SQL: the actor is not a relay actor. Add it to any query that lists, counts or notifies people
 * through the actors table or a chat's participants, so a relay actor never counts as one.
 */
export const isNotSupportRelayActor = sql`((${actors.metadata} -> 'support_relay') IS NULL)`
