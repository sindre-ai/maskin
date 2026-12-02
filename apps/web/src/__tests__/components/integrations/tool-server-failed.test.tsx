import type { IntegrationResponse, ProviderInfo } from '@/lib/api'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

vi.mock('@/hooks/use-integrations', () => ({
	useConnectIntegration: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
	useDisconnectIntegration: () => ({ mutate: vi.fn(), isPending: false }),
	useLinkableGithubInstallations: () => ({ data: [], isLoading: false }),
	useOAuthApp: () => ({ data: { configured: false, callbackUrl: '' } }),
	useDeleteOAuthApp: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, isError: false }),
	useSaveOAuthApp: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, isError: false }),
}))
vi.mock('@/hooks/use-identity-addon-pricing', () => ({
	useIdentityAddonPricing: () => ({ isFree: false, isPaid: false }),
}))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ actor: { id: 'actor-1' } }) }))
vi.mock('@/hooks/use-actors', () => ({ useActors: () => ({ data: [] }) }))

import { ProviderConnectRow } from '@/components/integrations/provider-connect-row'

const linear: ProviderInfo = {
	name: 'linear',
	displayName: 'Linear',
	authType: 'oauth2',
	events: [],
}

function install(extra: Partial<IntegrationResponse> = {}): IntegrationResponse {
	return {
		id: 'int-1',
		workspaceId: 'ws-1',
		provider: 'linear',
		status: 'active',
		externalId: null,
		config: {},
		actorId: null,
		createdBy: 'actor-1',
		createdAt: null,
		updatedAt: null,
		...extra,
	}
}

function renderRow(installations: IntegrationResponse[]) {
	return render(
		<ProviderConnectRow provider={linear} installations={installations} workspaceId="ws-1" />,
		{ wrapper: TestWrapper },
	)
}

describe('a tool server a session could not start', () => {
	const toolServerHealth = {
		state: 'absent' as const,
		reason: 'The tool server did not start. It was configured but never listed.',
		at: '2026-12-02T10:00:00.000Z',
	}

	it('shows a Failed badge with the reason on a connected card', () => {
		renderRow([install({ toolServerHealth })])
		expect(screen.getByLabelText('Failed')).toBeInTheDocument()
		expect(screen.getByTestId('tool-server-failed-note')).toHaveTextContent(toolServerHealth.reason)
		expect(screen.getByTestId('tool-server-failed-note')).toHaveTextContent('Last seen')
	})

	it('shows it beside the Reconnect state, not instead of it', () => {
		renderRow([
			install({ toolServerHealth, needsReconnect: true, missingScopes: ['issues:write'] }),
		])
		expect(screen.getByLabelText('Failed')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument()
	})

	it('shows nothing when the last session found it connected', () => {
		renderRow([install({ toolServerHealth: null })])
		expect(screen.queryByLabelText('Failed')).not.toBeInTheDocument()
		expect(screen.queryByTestId('tool-server-failed-note')).not.toBeInTheDocument()
	})

	it('shows nothing on a provider that is not connected', () => {
		renderRow([])
		expect(screen.queryByLabelText('Failed')).not.toBeInTheDocument()
	})
})
