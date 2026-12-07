import { InstalledFlowStatus } from '@/components/loops/installed-flow-controls'
import type { InstalledLoopRow } from '@/lib/api'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

function row(overrides: Partial<InstalledLoopRow> = {}): InstalledLoopRow {
	return {
		id: 'inst-1',
		workspaceId: 'ws-1',
		sourceLoopId: 'src-1',
		objectId: 'obj-1',
		loopName: 'Meeting Flow',
		installedVersion: '1.0.0',
		isLocked: true,
		forkedAt: null,
		installedAt: null,
		updatedAt: null,
		availableVersion: '1.0.0',
		hasUpdate: false,
		...overrides,
	}
}

describe('InstalledFlowStatus', () => {
	it('names a managed flow and its version', () => {
		render(<InstalledFlowStatus install={row()} />)
		expect(screen.getByText(/Managed · v1\.0\.0/)).toBeTruthy()
		expect(screen.queryByText(/available/)).toBeNull()
	})

	it('says a newer version will update a managed flow on its own', () => {
		render(<InstalledFlowStatus install={row({ hasUpdate: true, availableVersion: '1.1.0' })} />)
		expect(screen.getByText(/v1\.1\.0 is available and will update this flow/)).toBeTruthy()
	})

	it('tells a fork that its source has a newer version and it stays put', () => {
		render(
			<InstalledFlowStatus
				install={row({ isLocked: false, hasUpdate: true, availableVersion: '1.2.0' })}
			/>,
		)
		expect(screen.getByText(/Forked from v1\.0\.0/)).toBeTruthy()
		expect(
			screen.getByText(/v1\.2\.0 of the source is available\. Your fork stays at v1\.0\.0/),
		).toBeTruthy()
	})
})
