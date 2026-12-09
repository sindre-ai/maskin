import { ReviewPanel } from '@/components/files/review-panel'
import { RoundCommentBox, RoundToRow } from '@/components/files/round-receiver'
import { resolveProvenance } from '@/lib/viewer-provenance'
import { QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { createTestQueryClient } from '../../setup'

vi.mock('@/lib/auth', async () => ({
	getStoredActor: () => ({ id: 'me', name: 'Me', type: 'human' }),
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-conversations', () => ({
	useConversationsInfinite: () => ({
		data: {
			pages: [
				{
					conversations: [
						{
							id: 'chat-1',
							lastMessageAt: '2026-12-01T10:00:00.000Z',
							participants: [{ actorId: 'me' }, { actorId: 'agent-2' }],
						},
					],
				},
			],
		},
	}),
}))
const agent = (id: string, name: string, type = 'agent') => ({
	id,
	name,
	type,
	email: null,
	description: `${name} agent`,
	isSystem: false,
	agentState: 'idle',
})
vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({
		data: [
			agent('agent-1', 'Product Designer'),
			agent('agent-2', 'Strategist'),
			agent('agent-3', 'Code Reviewer'),
			agent('person-1', 'Alice', 'human'),
		],
	}),
}))

function renderWithClient(ui: React.ReactElement) {
	return render(<QueryClientProvider client={createTestQueryClient()}>{ui}</QueryClientProvider>)
}

describe('RoundToRow', () => {
	it('shows the default receiver as a chip with a Change action', () => {
		renderWithClient(
			<RoundToRow
				workspaceId="ws-1"
				defaultReceiver={{ id: 'agent-1', name: 'Product Designer', type: 'agent' }}
				defaultReceiverName="Product Designer"
				chatId={null}
				picked={null}
				onPick={() => {}}
			/>,
		)
		expect(screen.getByTestId('panel-to-chip')).toHaveTextContent('Product Designer')
		expect(screen.getByTestId('panel-to-change')).toHaveTextContent('Change')
	})

	it('asks who to send to when there is no default receiver', () => {
		renderWithClient(
			<RoundToRow
				workspaceId="ws-1"
				defaultReceiver={null}
				defaultReceiverName={null}
				chatId={null}
				picked={null}
				onPick={() => {}}
			/>,
		)
		expect(screen.getByTestId('panel-to-empty')).toHaveTextContent('Choose who to send to')
		expect(screen.queryByTestId('panel-to-chip')).toBeNull()
	})

	it('shows the picked agent in place of the default', () => {
		renderWithClient(
			<RoundToRow
				workspaceId="ws-1"
				defaultReceiver={{ id: 'agent-1', name: 'Product Designer', type: 'agent' }}
				defaultReceiverName="Product Designer"
				chatId={null}
				picked={{ id: 'agent-3', name: 'Code Reviewer', type: 'agent' }}
				onPick={() => {}}
			/>,
		)
		expect(screen.getByTestId('panel-to-chip')).toHaveTextContent('Code Reviewer')
	})

	it('searches agents by name and picks the highlighted one with Enter', () => {
		const onPick = vi.fn()
		renderWithClient(
			<RoundToRow
				workspaceId="ws-1"
				defaultReceiver={null}
				defaultReceiverName={null}
				chatId="chat-1"
				picked={null}
				onPick={onPick}
			/>,
		)
		fireEvent.click(screen.getByTestId('panel-to-change'))
		const search = screen.getByLabelText('Search agents')
		// People are not receivers: only agents are listed, the file's chat first.
		expect(screen.queryByText('Alice')).toBeNull()
		expect(screen.getByText('In this conversation')).toBeInTheDocument()
		fireEvent.change(search, { target: { value: 'code' } })
		expect(screen.queryByText('Strategist')).toBeNull()
		fireEvent.keyDown(search, { key: 'Enter' })
		expect(onPick).toHaveBeenCalledWith({ id: 'agent-3', name: 'Code Reviewer', type: 'agent' })
	})

	it('says so when no agent matches', () => {
		renderWithClient(
			<RoundToRow
				workspaceId="ws-1"
				defaultReceiver={null}
				defaultReceiverName={null}
				chatId={null}
				picked={null}
				onPick={() => {}}
			/>,
		)
		fireEvent.click(screen.getByTestId('panel-to-change'))
		fireEvent.change(screen.getByLabelText('Search agents'), { target: { value: 'zzz' } })
		expect(screen.getByText('No agent by that name')).toBeInTheDocument()
	})
})

describe('RoundCommentBox', () => {
	function Harness({ onPickAgent }: { onPickAgent: (a: unknown) => void }) {
		const [value, setValue] = useState('')
		return (
			<RoundCommentBox
				workspaceId="ws-1"
				chatId={null}
				value={value}
				onChange={setValue}
				onPickAgent={onPickAgent}
				placeholder="What should the driver see?"
			/>
		)
	}

	it('opens the agent picker on @, and a pick writes the name and sets the receiver', () => {
		const onPickAgent = vi.fn()
		renderWithClient(<Harness onPickAgent={onPickAgent} />)
		const box = screen.getByPlaceholderText('What should the driver see?') as HTMLTextAreaElement
		fireEvent.change(box, { target: { value: 'Please fix @Str', selectionStart: 15 } })
		expect(screen.getByText('Strategist')).toBeInTheDocument()
		fireEvent.keyDown(box, { key: 'Enter' })
		expect(onPickAgent).toHaveBeenCalledWith({ id: 'agent-2', name: 'Strategist', type: 'agent' })
		expect(box.value).toBe('Please fix @Strategist ')
	})

	it('does not open the picker for a plain comment', () => {
		renderWithClient(<Harness onPickAgent={() => {}} />)
		const box = screen.getByPlaceholderText('What should the driver see?')
		fireEvent.change(box, { target: { value: 'No mention here', selectionStart: 15 } })
		expect(screen.queryByText('Strategist')).toBeNull()
	})
})

describe('ReviewPanel foot with a picked agent', () => {
	const noReceiverComment = {
		id: 'c1',
		fileId: 'file-1',
		page: null,
		positionDoc: { x: 0.2, y: 0.2 },
		selector: null,
		authorId: 'me',
		body: 'Make the button bigger',
		parentId: null,
		roundId: null,
		resolvedAt: null,
		resolvedBy: null,
		createdAt: '2026-12-01T09:00:00.000Z',
		updatedAt: '2026-12-01T09:00:00.000Z',
	}

	function renderFoot(receiver: { id: string; name: string; type: string } | null) {
		const onSendRound = vi.fn()
		renderWithClient(
			<ReviewPanel
				fileId="file-1"
				workspaceId="ws-1"
				comments={[noReceiverComment]}
				drafts={[]}
				filter="all"
				onFilterChange={() => {}}
				provenance={resolveProvenance([])}
				sendState={{ phase: 'idle', lockedDriverName: null, lockedDriverType: null }}
				onSendRound={onSendRound}
				receiver={receiver}
				onReceiverChange={() => {}}
				onUpdateDraftBody={() => {}}
				onRemoveDraft={() => {}}
				onPostDraft={() => {}}
				onResolveComment={() => {}}
				onReopenComment={() => {}}
				roundFilter={null}
				onClearRoundFilter={() => {}}
			/>,
		)
		return onSendRound
	}

	it('keeps Send off for a file with no receiver until someone is picked', () => {
		renderFoot(null)
		expect(screen.getByTestId('panel-send-round')).toBeDisabled()
		expect(screen.getByTestId('panel-to-empty')).toBeInTheDocument()
	})

	it('sends to the picked agent when the file has no bet, task, flow or chat', () => {
		const onSendRound = renderFoot({ id: 'agent-2', name: 'Strategist', type: 'agent' })
		const send = screen.getByTestId('panel-send-round')
		expect(send).toBeEnabled()
		expect(send).toHaveAccessibleName('Send round to Strategist')
		fireEvent.click(send)
		expect(onSendRound).toHaveBeenCalledWith('agent-2')
	})
})
