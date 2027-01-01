import { sessions } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import { SessionManager } from '../../services/session-manager'
import { insertActor, insertSession, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * Every agent session carries the language rule, and a session started by a person also carries a
 * line with the language that person uses: the one they saved, else the one their device sends.
 * Real Postgres because the line comes from the saved choice on the person row.
 */
function stubStorage(): StorageProvider {
	return {
		put: async () => {},
		get: async () => Buffer.from(''),
		list: async () => [],
		listWithMetadata: async () => [],
		delete: async () => {},
		exists: async () => false,
		ensureBucket: async () => {},
	}
}

describe('SessionManager.buildLaunchSpec: language (Integration)', () => {
	let workspaceId: string
	let agentId: string

	const savedEnv: Record<string, string | undefined> = {}
	const trackedEnvKeys = [
		'MASKIN_FALLBACK_OPENROUTER_KEY',
		'MASKIN_FALLBACK_BASE_URL',
		'MASKIN_FALLBACK_MODEL',
	] as const

	beforeEach(async () => {
		for (const key of trackedEnvKeys) savedEnv[key] = process.env[key]
		process.env.MASKIN_FALLBACK_OPENROUTER_KEY = 'sk-or-integration-test'
		process.env.MASKIN_FALLBACK_BASE_URL = 'https://openrouter.ai/api'
		process.env.MASKIN_FALLBACK_MODEL = 'deepseek/deepseek-v4-flash'

		const agent = await insertActor(db, { type: 'agent', systemPrompt: 'You are Workspace Coach.' })
		agentId = agent.id
		const ws = await insertWorkspace(db, getTestActorId(), {
			enterpriseGranted: false,
			settings: { billing: { plan: 'pro', hard_cap_usd_cents: 100_000, period_start: 0 } },
		})
		workspaceId = ws.id
	})

	afterEach(() => {
		for (const key of trackedEnvKeys) {
			if (savedEnv[key] === undefined) delete process.env[key]
			else process.env[key] = savedEnv[key]
		}
	})

	async function promptFor(createdBy: string, config: Record<string, unknown> = {}) {
		const pending = await insertSession(db, workspaceId, agentId, createdBy, {
			status: 'pending',
			containerId: null,
			config,
		})
		const manager = new SessionManager(db, stubStorage())
		try {
			const [session] = await db.select().from(sessions).where(eq(sessions.id, pending.id))
			const spec = await manager.buildLaunchSpec(session)
			return spec.env.SYSTEM_PROMPT
		} finally {
			await manager.stop()
		}
	}

	it('tells a session started by a person who chose Danish to answer in Danish', async () => {
		const person = await insertActor(db, { type: 'human', language: 'da' })
		const prompt = await promptFor(person.id)

		expect(prompt).toContain('Reply and comment to a person in their language')
		expect(prompt).toContain('has chosen Danish as their language')
	})

	it('lets the saved choice win over the device language', async () => {
		const person = await insertActor(db, { type: 'human', language: 'en' })
		const prompt = await promptFor(person.id, { person_device_languages: ['da'] })

		expect(prompt).toContain('has chosen English as their language')
		expect(prompt).not.toContain('device set to Danish')
	})

	it('follows the device language of a person on Device', async () => {
		const person = await insertActor(db, { type: 'human' })
		const prompt = await promptFor(person.id, { person_device_languages: ['da', 'en'] })

		expect(prompt).toContain('device set to Danish')
	})

	it('carries the rule but no language line when nothing is known about the person', async () => {
		const prompt = await promptFor(getTestActorId())

		expect(prompt).toContain('Reply and comment to a person in their language')
		expect(prompt).not.toContain('The person you work for has')
	})
})
