import { LastOutputBox } from '@/components/shared/last-output-box'
import { render, screen } from '@testing-library/react'

const useSessionLogsMock = vi.fn()
vi.mock('@/hooks/use-sessions', () => ({
	useSessionLogs: (...args: unknown[]) => useSessionLogsMock(...args),
}))

const stdout = (text: string) => ({
	id: 1,
	sessionId: 's1',
	stream: 'stdout',
	content: JSON.stringify({
		type: 'assistant',
		message: { content: [{ type: 'text', text }] },
	}),
	createdAt: '2026-12-01T10:00:00Z',
})

describe('LastOutputBox', () => {
	beforeEach(() => useSessionLogsMock.mockReset())

	it('shows the last line when the log is kept', () => {
		useSessionLogsMock.mockReturnValue({ data: [stdout('Opened the pull request')] })
		render(<LastOutputBox sessionId="s1" workspaceId="w1" logsKept />)
		expect(screen.getByText('Last output')).toBeInTheDocument()
		expect(screen.getByText(/Opened the pull request/)).toBeInTheDocument()
	})

	it('draws nothing and does not read the log once it is past the cleanup', () => {
		useSessionLogsMock.mockReturnValue({ data: [stdout('Old line')] })
		const { container } = render(<LastOutputBox sessionId="s1" workspaceId="w1" logsKept={false} />)
		expect(container).toBeEmptyDOMElement()
		expect(useSessionLogsMock).toHaveBeenCalledWith('s1', 'w1', false, { live: false })
	})

	it('draws nothing, never an empty box, when the log has no output', () => {
		useSessionLogsMock.mockReturnValue({ data: [] })
		const { container } = render(<LastOutputBox sessionId="s1" workspaceId="w1" logsKept />)
		expect(container).toBeEmptyDOMElement()
	})
})
