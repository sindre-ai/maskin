/**
 * The Digital Post failure alert reaches the workspace owner as a For You card, against real
 * Postgres, through the existing run death alert path: one card per cause per day, and a
 * different level is its own card.
 */
import { notifications } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { createOwnerAlertSender } from '../../lib/digital-post/owner-alert-sender'
import { ensureWorkspaceMember, insertActor, insertWorkspace } from '../factories'
import { db } from './global-setup'

async function setup() {
	const owner = await insertActor(db, { type: 'human' })
	const ownerId = owner?.id as string
	const ws = await insertWorkspace(db, ownerId)
	const workspaceId = ws?.id as string
	const agent = await insertActor(db, { type: 'agent', name: 'Chief of Staff' })
	await ensureWorkspaceMember(db, workspaceId, agent?.id as string)
	return { ownerId, workspaceId }
}

const cards = (workspaceId: string) =>
	db
		.select()
		.from(notifications)
		.where(
			and(
				eq(notifications.workspaceId, workspaceId),
				sql`${notifications.metadata}->>'cause_key' like 'digital_post_%'`,
			),
		)

describe('Digital Post owner alert', () => {
	it('writes one card to the owner, not two for the same cause on the same day', async () => {
		const { ownerId, workspaceId } = await setup()
		const sender = createOwnerAlertSender(db, workspaceId)
		const alert = {
			causeKey: 'digital_post_stuck:L1:warning',
			level: 'warning' as const,
			headline: 'A Digital Post letter has not been received for a day',
			rationale: 'Letter L1 has been waiting for 25 hours and is not saved yet.',
		}
		await sender.send(alert)
		await sender.send(alert)
		const rows = await cards(workspaceId)
		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({
			targetActorId: ownerId,
			status: 'pending',
			title: alert.headline,
		})
	})

	it('the urgent level is its own card', async () => {
		const { workspaceId } = await setup()
		const sender = createOwnerAlertSender(db, workspaceId)
		await sender.send({
			causeKey: 'digital_post_down:warning',
			level: 'warning',
			headline: 'Digital Post has not been checked for a day',
			rationale: 'No contact for 25 hours.',
		})
		await sender.send({
			causeKey: 'digital_post_down:urgent',
			level: 'urgent',
			headline: 'Digital Post letters may be sent back to Virk soon',
			rationale: 'No contact for 73 hours.',
		})
		expect(await cards(workspaceId)).toHaveLength(2)
	})
})
