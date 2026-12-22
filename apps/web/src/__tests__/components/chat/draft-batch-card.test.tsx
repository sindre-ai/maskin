import { DraftBatchCard } from '@/components/chat/draft-batch-card'
import { ApiError } from '@/lib/api'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

const get = vi.fn()
const approve = vi.fn()
const sendMutate = vi.fn()

vi.mock('@/lib/api', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/api')>()),
	api: {
		objects: {
			get: (...args: unknown[]) => get(...args),
			approve: (...args: unknown[]) => approve(...args),
		},
	},
}))
vi.mock('@/hooks/use-conversation', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-conversation')>()),
	useSendMessage: () => ({ mutate: sendMutate, isPending: false }),
}))

const WORKSPACE = 'ws-1'

const draftObject = (n: number, body = `Hello ${n}`) => ({
	id: `object-${n}`,
	type: 'task',
	title: `Draft ${n}`,
	workspaceId: WORKSPACE,
	content: body,
	preview: {
		kind: 'email',
		label: 'Email',
		provider: 'gmail',
		recipients: [{ role: 'to', name: `Person ${n}`, address: `p${n}@example.com` }],
		subject: `Subject ${n}`,
		details: [],
		body,
		maxLength: null,
		missing: [],
		warnings: [],
		content_hash: `hash-${n}`,
	},
})

let objects: Record<string, ReturnType<typeof draftObject>>

const renderCard = (ids: string[]) =>
	render(
		<DraftBatchCard
			workspaceId={WORKSPACE}
			conversationId="chat-1"
			agentId="agent-1"
			objectIds={ids}
		/>,
		{ wrapper: TestWrapper },
	)

beforeEach(() => {
	objects = { 'object-1': draftObject(1), 'object-2': draftObject(2), 'object-3': draftObject(3) }
	get.mockImplementation(async (id: string) => objects[id])
	approve.mockResolvedValue({ approval_id: 1 })
	sendMutate.mockReset()
	approve.mockClear()
})

afterEach(() => vi.restoreAllMocks())

describe('DraftBatchCard', () => {
	it('shows each draft with its recipient, subject and text', async () => {
		renderCard(['object-1', 'object-2'])
		expect(await screen.findByText('Subject 1')).toBeInTheDocument()
		expect(screen.getByText('Subject 2')).toBeInTheDocument()
		expect(screen.getByText('Hello 2')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: /Approve all 2 drafts/ })).toBeInTheDocument()
	})

	it('approves every draft in one tap and tells the agent once', async () => {
		const user = userEvent.setup()
		renderCard(['object-1', 'object-2', 'object-3'])
		await user.click(await screen.findByRole('button', { name: /Approve all 3 drafts/ }))
		await waitFor(() => expect(approve).toHaveBeenCalledTimes(3))
		expect(approve.mock.calls).toEqual([
			['object-1', 'hash-1'],
			['object-2', 'hash-2'],
			['object-3', 'hash-3'],
		])
		await waitFor(() => expect(sendMutate).toHaveBeenCalledTimes(1))
		const sent = sendMutate.mock.calls[0]?.[0]
		expect(sent.metadata.hidden_from_chat).toBe(true)
		// The mention is what wakes the agent.
		expect(sent.metadata.mentions).toEqual(['agent-1'])
		expect(sent.content).toContain('Approved 3 drafts')
	})

	it('names a draft that changed after the card was drawn and approves the others', async () => {
		approve.mockImplementation(async (id: string) => {
			if (id === 'object-2') throw new ApiError(409, 'changed')
			return { approval_id: 1 }
		})
		const user = userEvent.setup()
		renderCard(['object-1', 'object-2', 'object-3'])
		await user.click(await screen.findByRole('button', { name: /Approve all 3 drafts/ }))
		expect(await screen.findByText(/Changed after this card was shown/)).toBeInTheDocument()
		const sent = sendMutate.mock.calls[0]?.[0]
		expect(sent.content).toContain('Approved 2 drafts')
		expect(sent.content).toContain('"Draft 2" (object_id object-2)')
		expect(sent.content).toContain('changed after the card showed them')
	})

	it('opens every cut draft on the first tap and approves on the next', async () => {
		const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500)
		vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100)
		const user = userEvent.setup()
		renderCard(['object-1', 'object-2'])
		const read = await screen.findByRole('button', { name: 'Read all drafts to approve' })
		await user.click(read)
		expect(approve).not.toHaveBeenCalled()
		// A tap right after the reveal is the same double tap, not a yes.
		const now = Date.now()
		vi.spyOn(Date, 'now').mockReturnValue(now + 1000)
		scrollHeight.mockReturnValue(50)
		await user.click(await screen.findByRole('button', { name: /Approve all 2 drafts/ }))
		await waitFor(() => expect(approve).toHaveBeenCalledTimes(2))
	})

	it('shows an approved draft as done and keeps its text out of the way', async () => {
		objects['object-1'] = {
			...draftObject(1),
			preview: { ...draftObject(1).preview, delivery: { state: 'approved', at: null } },
		} as never
		renderCard(['object-1', 'object-2'])
		expect(await screen.findByText('Approved, waiting for send')).toBeInTheDocument()
		expect(screen.queryByText('Hello 1')).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: /Approve 1 draft/ })).toBeInTheDocument()
	})
})
