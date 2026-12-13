import { describe, expect, it, vi } from 'vitest'

const instances = vi.hoisted(() => new Map<string, unknown>())

vi.mock('../../lib/comments', () => ({ postComment: vi.fn() }))
vi.mock('../../lib/object-update', () => ({ applyObjectUpdate: vi.fn() }))
vi.mock('../../lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../../lib/send-gate', () => ({ decideSend: vi.fn() }))
vi.mock('../../lib/integrations/providers/linkedin-unipile/operations', () => ({
	publishLinkedInPost: vi.fn(),
}))
vi.mock('../../lib/integrations/providers/linkedin-unipile/action-log', () => ({
	LinkedInActionRefusal: class extends Error {},
	withActionLog: vi.fn(),
}))
vi.mock('@maskin/mcp/linkedin', () => ({ listLinkedInMcpInstances: () => instances }))

const { findLinkedInIdentity } = await import('../../handlers/publish-due-posts')

const WORKSPACE = '11111111-1111-4111-8111-111111111111'
const OTHER_WORKSPACE = '99999999-9999-4999-8999-999999999999'

function connect(name: string, identitySlug: string, workspaceId = WORKSPACE) {
	instances.set(name, { workspaceId, identitySlug, integrationId: name })
}

describe('findLinkedInIdentity', () => {
	it('finds one identity by its full instance name even when two profiles are both personal', () => {
		instances.clear()
		connect('linkedin-anna-personal', 'personal')
		connect('linkedin-ben-personal', 'personal')

		const found = findLinkedInIdentity(WORKSPACE, 'linkedin-ben-personal')

		expect(found).toMatchObject({ ok: true, config: { integrationId: 'linkedin-ben-personal' } })
	})

	it('refuses a bare "personal" when two profiles have it, so it never guesses the person', () => {
		instances.clear()
		connect('linkedin-anna-personal', 'personal')
		connect('linkedin-ben-personal', 'personal')

		const found = findLinkedInIdentity(WORKSPACE, 'personal')

		expect(found.ok).toBe(false)
		expect(found.ok === false && found.message).toContain('linkedin-anna-personal')
		expect(found.ok === false && found.message).toContain('linkedin-ben-personal')
	})

	it('accepts a bare slug that only one identity in the workspace has', () => {
		instances.clear()
		connect('linkedin-anna-acme', 'acme')
		connect('linkedin-anna-personal', 'personal')

		expect(findLinkedInIdentity(WORKSPACE, 'acme')).toMatchObject({ ok: true })
	})

	it('ignores identities connected in another workspace', () => {
		instances.clear()
		connect('linkedin-ben-personal', 'personal', OTHER_WORKSPACE)

		expect(findLinkedInIdentity(WORKSPACE, 'linkedin-ben-personal').ok).toBe(false)
		expect(findLinkedInIdentity(WORKSPACE, 'personal').ok).toBe(false)
	})

	it('says so when no identity is set', () => {
		instances.clear()
		expect(findLinkedInIdentity(WORKSPACE, undefined).ok).toBe(false)
	})
})
