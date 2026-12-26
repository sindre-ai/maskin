import type { Database } from '@maskin/db'
import { alertOwnersOncePerDay } from '../../services/run-death-alerts'
import type { AlertSender } from './alerts'

/** Sends to the workspace owners as a For You card, once per cause per day. Never throws. True when a card was written. */
export function createOwnerAlertSender(db: Database, workspaceId: string): AlertSender {
	return {
		send: (alert) =>
			alertOwnersOncePerDay(db, {
				workspaceId,
				causeKey: alert.causeKey,
				headline: alert.headline,
				rationale: alert.rationale,
			}),
	}
}
