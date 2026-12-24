import { AgentAccess } from '@/components/integrations/agent-access'
import { ToolServerAccess } from '@/components/integrations/tool-server-access'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildIntegrationResponse } from '../../factories'

const flagOn = vi.fn(() => true)
vi.mock('@/hooks/use-feature-flag', () => ({ useFeatureFlag: () => flagOn() }))

vi.mock('@tanstack/react-router', () => ({
	Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
		<a href={to}>{children}</a>
	),
}))

vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({ workspace: { role: 'owner' }, workspaceId: 'ws-1' }),
}))
vi.mock('@/hooks/use-actors', () => ({ useActors: () => ({ data: [] }) }))
vi.mock('@/hooks/use-integrations', () => ({
	useSetAgentGrant: () => ({ mutate: vi.fn(), isPending: false }),
	useRemoveAgentGrant: () => ({ mutate: vi.fn(), isPending: false }),
	useSetDefaultAgentAccess: () => ({ mutate: vi.fn(), isPending: false }),
	useRemoveChatGrant: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock('@/lib/auth', () => ({ getStoredActor: () => ({ id: 'human-1', type: 'human' }) }))

beforeEach(() => flagOn.mockReturnValue(true))

describe('old access panels with the access page on', () => {
	it('replaces the per-integration panel with a link to the one page', () => {
		render(
			<AgentAccess integration={buildIntegrationResponse({ id: 'int-1' })} workspaceId="ws-1" />,
		)
		expect(screen.getByRole('link', { name: 'Open Access' }).getAttribute('href')).toBe(
			'/$workspaceId/settings/access',
		)
		expect(screen.queryByText(/All other agents/i)).toBeNull()
	})

	it('replaces the tool server switches too', () => {
		render(
			<ToolServerAccess
				integration={buildIntegrationResponse({ id: 'int-2' })}
				workspaceId="ws-1"
			/>,
		)
		expect(screen.getByRole('link', { name: 'Open Access' })).toBeTruthy()
	})

	it('keeps the panel when the flag is off', () => {
		flagOn.mockReturnValue(false)
		render(
			<AgentAccess integration={buildIntegrationResponse({ id: 'int-1' })} workspaceId="ws-1" />,
		)
		expect(screen.queryByRole('link', { name: 'Open Access' })).toBeNull()
	})
})
