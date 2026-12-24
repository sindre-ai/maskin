import { PossibleDuplicateBanner } from '@/components/objects/possible-duplicate-banner'
import { isPendingDuplicate, pendingDuplicateRows } from '@/components/objects/related-tab-utils'
import { useCanWrite } from '@/hooks/use-can-write'
import { useConfirmRelationship, useDeleteRelationship } from '@/hooks/use-relationships'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { buildObjectResponse, buildRelationshipResponse } from '../../factories'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

vi.mock('@/hooks/use-can-write', () => ({ useCanWrite: vi.fn() }))
vi.mock('@/hooks/use-relationships', () => ({
	useConfirmRelationship: vi.fn(),
	useDeleteRelationship: vi.fn(),
}))

const confirmMutate = vi.fn()
const removeMutate = vi.fn()

beforeEach(() => {
	confirmMutate.mockReset()
	removeMutate.mockReset()
	vi.mocked(useCanWrite).mockReturnValue(true)
	vi.mocked(useConfirmRelationship).mockReturnValue({
		mutate: confirmMutate,
		isPending: false,
	} as never)
	vi.mocked(useDeleteRelationship).mockReturnValue({
		mutate: removeMutate,
		isPending: false,
	} as never)
})

const pendingRel = buildRelationshipResponse({
	id: 'r1',
	type: 'duplicates',
	sourceId: 'obj-1',
	targetId: 'obj-2',
	metadata: { pending: true },
})
const other = buildObjectResponse({ id: 'obj-2', title: 'Original post' })

describe('pendingDuplicateRows', () => {
	it('is true only for a duplicates link with the pending flag', () => {
		expect(isPendingDuplicate(pendingRel)).toBe(true)
		expect(isPendingDuplicate({ ...pendingRel, metadata: null })).toBe(false)
		expect(isPendingDuplicate({ ...pendingRel, metadata: { pending: false } })).toBe(false)
		expect(isPendingDuplicate({ ...pendingRel, type: 'informs' })).toBe(false)
	})

	it('pairs each pending link with the item at the other end, from either side', () => {
		const graph = { relationships: [pendingRel], connected_objects: [other] }
		expect(pendingDuplicateRows(graph, [], 'obj-1')[0]?.other.id).toBe('obj-2')
		const mine = buildObjectResponse({ id: 'obj-1', title: 'Mine' })
		const asTarget = { relationships: [pendingRel], connected_objects: [mine] }
		expect(pendingDuplicateRows(asTarget, [], 'obj-2')[0]?.other.id).toBe('obj-1')
	})

	it('leaves out confirmed links', () => {
		const confirmed = { ...pendingRel, metadata: null }
		const graph = { relationships: [confirmed], connected_objects: [other] }
		expect(pendingDuplicateRows(graph, [], 'obj-1')).toEqual([])
	})
})

describe('PossibleDuplicateBanner', () => {
	it('draws nothing without a pending duplicate', () => {
		const { container } = render(
			<PossibleDuplicateBanner workspaceId="ws" objectId="obj-1" rows={[]} />,
		)
		expect(container).toBeEmptyDOMElement()
	})

	it('names the other item and confirms the link', async () => {
		render(
			<PossibleDuplicateBanner
				workspaceId="ws"
				objectId="obj-1"
				rows={[{ rel: pendingRel, other }]}
			/>,
		)
		expect(screen.getByText('Possible duplicate of')).toBeInTheDocument()
		expect(screen.getByText('Original post')).toBeInTheDocument()
		await userEvent.click(
			screen.getByRole('button', { name: /Confirm duplicate of Original post/ }),
		)
		expect(confirmMutate).toHaveBeenCalledWith('r1')
		expect(removeMutate).not.toHaveBeenCalled()
	})

	it('removes the link', async () => {
		render(
			<PossibleDuplicateBanner
				workspaceId="ws"
				objectId="obj-1"
				rows={[{ rel: pendingRel, other }]}
			/>,
		)
		await userEvent.click(screen.getByRole('button', { name: /Remove duplicate mark/ }))
		expect(removeMutate).toHaveBeenCalledWith('r1')
		expect(confirmMutate).not.toHaveBeenCalled()
	})

	it('disables both buttons for a reader who cannot write', () => {
		vi.mocked(useCanWrite).mockReturnValue(false)
		render(
			<PossibleDuplicateBanner
				workspaceId="ws"
				objectId="obj-1"
				rows={[{ rel: pendingRel, other }]}
			/>,
		)
		expect(screen.getByRole('button', { name: /Confirm duplicate/ })).toBeDisabled()
		expect(screen.getByRole('button', { name: /Remove duplicate mark/ })).toBeDisabled()
	})
})
