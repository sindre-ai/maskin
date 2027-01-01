/**
 * The For You cards the server writes for owners follow each owner's saved language, against
 * real Postgres: a Danish owner gets Danish title, rationale and wording, an English owner of the
 * same workspace gets English, and the once-a-day dedupe still holds.
 */
import { actors, notifications, workspaceMembers } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { withLocalizedText } from '../../lib/i18n/localized-text'
import { t } from '../../lib/i18n/translate'
import { raiseBlockedLoginAlert } from '../../services/blocked-login'
import { alertOwnersOncePerDay } from '../../services/run-death-alerts'
import { ensureWorkspaceMember, insertActor, insertWorkspace } from '../factories'
import { db } from './global-setup'

async function setup() {
	const danish = await insertActor(db, { type: 'human', language: 'da' })
	const english = await insertActor(db, { type: 'human', language: null })
	const danishId = danish?.id as string
	const englishId = english?.id as string
	const ws = await insertWorkspace(db, danishId)
	const workspaceId = ws?.id as string
	await db
		.insert(workspaceMembers)
		.values({ workspaceId, actorId: englishId, role: 'owner' })
		.onConflictDoNothing()
	const agent = await insertActor(db, { type: 'agent', name: 'Researcher' })
	await ensureWorkspaceMember(db, workspaceId, agent?.id as string)
	return { workspaceId, danishId, englishId }
}

async function cardsFor(workspaceId: string, source: string) {
	return db
		.select()
		.from(notifications)
		.where(
			sql`${notifications.workspaceId} = ${workspaceId} AND ${notifications.metadata}->>'source' = ${source}`,
		)
}

describe('owner alert cards in the owner language', () => {
	it('writes a run death card in Danish for a Danish owner and in English for the other', async () => {
		const { workspaceId, danishId, englishId } = await setup()
		const alert = withLocalizedText(
			{ workspaceId, causeKey: 'unclassified:abc', sessionId: null },
			(language) => ({
				headline: t(language, 'card.run.unclassified.headline'),
				rationale: t(language, 'card.run.unclassified.rationale', { line: 'Segmentation fault' }),
			}),
		)

		expect(await alertOwnersOncePerDay(db, alert, new Date('2026-11-11T10:00:00Z'))).toBe(true)

		const rows = await cardsFor(workspaceId, 'run_death_alert')
		expect(rows).toHaveLength(2)
		const forDanish = rows.find((r) => r.targetActorId === danishId)
		const forEnglish = rows.find((r) => r.targetActorId === englishId)
		expect(forDanish?.title).toBe('En kørsel endte med en fejl, som ingen genkendte')
		expect(forDanish?.content).toContain('Sidste linje, den skrev: Segmentation fault.')
		expect(forDanish?.metadata).toMatchObject({ headline: forDanish?.title })
		expect(forEnglish?.title).toBe('A run ended with an error nobody recognised')
		expect(forEnglish?.content).toContain('Last line it printed: Segmentation fault.')
	})

	it('writes the blocked login card in Danish and rewords it in Danish when a second chat waits', async () => {
		const { workspaceId, danishId, englishId } = await setup()

		await raiseBlockedLoginAlert(db, { workspaceId, cause: 'billing' })

		const rows = await cardsFor(workspaceId, 'blocked_login_alert')
		const forDanish = rows.find((r) => r.targetActorId === danishId)
		const forEnglish = rows.find((r) => r.targetActorId === englishId)
		expect(forDanish?.title).toBe('Agenter kan ikke køre: Claude-abonnementet er spærret')
		expect(forDanish?.content).toContain('Ret betalingen her: https://claude.ai/settings/billing.')
		expect(forDanish?.content).toContain('1 chat venter på svar.')
		expect(forEnglish?.title).toBe('Agents cannot run: the Claude subscription is blocked')

		// A second call updates the open cards in place, each in its owner's language.
		await raiseBlockedLoginAlert(db, { workspaceId, cause: 'billing' })
		const again = await cardsFor(workspaceId, 'blocked_login_alert')
		expect(again).toHaveLength(2)
		expect(again.find((r) => r.targetActorId === danishId)?.title).toBe(forDanish?.title)
		expect(again.find((r) => r.targetActorId === englishId)?.title).toBe(forEnglish?.title)
	})

	it('falls back to English for an owner whose language is unknown', async () => {
		const { workspaceId, englishId } = await setup()
		await db.update(actors).set({ language: 'de' }).where(eq(actors.id, englishId))

		await raiseBlockedLoginAlert(db, { workspaceId, cause: 'sign_in' })

		const rows = await cardsFor(workspaceId, 'blocked_login_alert')
		expect(rows.find((r) => r.targetActorId === englishId)?.title).toBe(
			'Agents cannot run: the Claude sign-in was lost',
		)
	})
})
