import { TranscriptRedactedRow } from '@/components/chat/transcript-redacted-row'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@tanstack/react-router', () => ({
	Link: ({
		children,
		to,
		params,
	}: { children: React.ReactNode; to: string; params: Record<string, string> }) => (
		<a href={to.replace(/\$(\w+)/g, (_, key: string) => params[key] ?? '')}>{children}</a>
	),
}))

describe('TranscriptRedactedRow', () => {
	it('says a key was saved and hidden, with a link to the Keychain and no strikethrough', () => {
		render(<TranscriptRedactedRow workspaceId="ws-1" />)
		expect(
			screen.getByText(
				'You said a key here. It was saved to your Keychain and hidden from this transcript.',
			),
		).toBeInTheDocument()
		expect(screen.getByRole('link', { name: 'View key' })).toHaveAttribute(
			'href',
			'/ws-1/settings/keychain',
		)
		expect(document.querySelector('.line-through')).toBeNull()
	})

	it('says the key was removed after an undo, and drops the link', () => {
		render(<TranscriptRedactedRow workspaceId="ws-1" removed />)
		expect(screen.getByText('The key was removed from your Keychain.')).toBeInTheDocument()
		expect(screen.queryByRole('link')).toBeNull()
	})
})
