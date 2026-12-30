import type { IntegrationResponse, ProviderInfo } from '@/lib/api'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { createWorkspaceWrapper } from '../../setup'

vi.mock('@/hooks/use-integrations', () => ({
	useConnectIntegration: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
	useDisconnectIntegration: () => ({ mutate: vi.fn(), isPending: false }),
	useLinkableGithubInstallations: () => ({ data: [], isLoading: false }),
	useOAuthApp: () => ({ data: { configured: false, callbackUrl: '' } }),
	useDeleteOAuthApp: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, isError: false }),
	useSaveOAuthApp: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, isError: false }),
	// The readme and owner rows are always shown now; they only have to render.
	useIntegrationReadme: () => ({ data: undefined, isLoading: false, isError: false }),
	useSetIntegrationOwner: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock('@/hooks/use-identity-addon-pricing', () => ({
	useIdentityAddonPricing: () => ({ isFree: false, isPaid: false }),
}))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ actor: { id: 'actor-1' } }) }))
vi.mock('@/hooks/use-actors', () => ({ useActors: () => ({ data: [] }) }))
// The access panel needs a workspace provider and is not what these tests are about.
vi.mock('@/components/integrations/agent-access', () => ({
	AgentAccess: () => null,
	accessChipLabel: () => 'Read',
}))

import { ProviderConnectRow } from '@/components/integrations/provider-connect-row'

// Slack is a single-install provider (one card, no install list); Linear is grouped (a collapsed
// header over an install list). The badge has to show on both.
const slack: ProviderInfo = {
	name: 'slack',
	displayName: 'Slack',
	authType: 'oauth2',
	events: [],
}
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

function renderRow(provider: ProviderInfo, installations: IntegrationResponse[]) {
	return render(
		<ProviderConnectRow provider={provider} installations={installations} workspaceId="ws-1" />,
		{ wrapper: createWorkspaceWrapper() },
	)
}

describe('a tool server a session could not start', () => {
	const toolServerHealth = {
		state: 'absent' as const,
		reason: 'The tool server did not start. It was configured but never listed.',
		at: '2026-12-02T10:00:00.000Z',
	}

	it('shows a Failed badge with the reason on a single-install connected card', async () => {
		renderRow(slack, [install({ provider: 'slack', toolServerHealth })])
		// The card is collapsed: the badge is in the header, the note opens with the chevron.
		const header = screen.getByRole('button', { name: /Slack/ })
		expect(header).toHaveAttribute('aria-expanded', 'false')
		expect(within(header).getByText('Failed')).toBeInTheDocument()
		expect(within(header).getByTitle(/did not start/)).toHaveTextContent('Failed')
		await userEvent.click(header)
		expect(screen.getByTestId('tool-server-failed-note')).toHaveTextContent(toolServerHealth.reason)
		expect(screen.getByTestId('tool-server-failed-note')).toHaveTextContent('Last seen')
	})

	it('shows it beside the Reconnect state on a single-install card, not instead of it', async () => {
		renderRow(slack, [
			install({
				provider: 'slack',
				toolServerHealth,
				needsReconnect: true,
				missingScopes: ['channels:history'],
			}),
		])
		expect(screen.getByText('Failed')).toBeInTheDocument()
		await userEvent.click(screen.getByRole('button', { name: /Slack/ }))
		expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument()
	})

	it('shows it on the collapsed header of a grouped provider', () => {
		renderRow(linear, [install({ toolServerHealth })])
		const header = screen.getByRole('button', { name: /Linear/ })
		expect(header).toHaveAttribute('aria-expanded', 'false')
		expect(within(header).getByText('Failed')).toBeInTheDocument()
		expect(within(header).getByTitle(/did not start/)).toBeInTheDocument()
	})

	it('keeps the badge on the install row once the grouped header is opened', async () => {
		renderRow(linear, [install({ toolServerHealth })])
		await userEvent.click(screen.getByRole('button', { name: /Linear/ }))
		expect(screen.getAllByText('Failed')).toHaveLength(2)
	})

	it('shows only the installs that failed once a grouped header is opened', async () => {
		renderRow(linear, [
			install({ id: 'int-1', externalId: 'acme', toolServerHealth }),
			install({ id: 'int-2', externalId: 'other' }),
		])
		await userEvent.click(screen.getByRole('button', { name: /Linear/ }))
		// One on the header, one on the install that failed. The healthy install has none.
		expect(screen.getAllByText('Failed')).toHaveLength(2)
	})

	it('shows nothing on a connected card when the last session found it connected', async () => {
		// Same connected single-install card as the badge test, only the health differs.
		renderRow(slack, [install({ provider: 'slack', toolServerHealth: null })])
		await userEvent.click(screen.getByRole('button', { name: /Slack/ }))
		expect(screen.getByRole('button', { name: /Disconnect/ })).toBeInTheDocument()
		expect(screen.queryByText('Failed')).not.toBeInTheDocument()
		expect(screen.queryByTestId('tool-server-failed-note')).not.toBeInTheDocument()
	})

	it('shows nothing on a grouped header when no install has failed', () => {
		renderRow(linear, [install({ toolServerHealth: null })])
		expect(screen.getByRole('button', { name: /Linear/ })).toBeInTheDocument()
		expect(screen.queryByText('Failed')).not.toBeInTheDocument()
	})

	it('shows nothing once the provider is no longer connected', () => {
		const { unmount } = renderRow(slack, [install({ provider: 'slack', toolServerHealth })])
		expect(screen.getByText('Failed')).toBeInTheDocument()
		unmount()
		renderRow(slack, [])
		expect(screen.queryByText('Failed')).not.toBeInTheDocument()
		expect(screen.queryByTestId('tool-server-failed-note')).not.toBeInTheDocument()
	})
})
