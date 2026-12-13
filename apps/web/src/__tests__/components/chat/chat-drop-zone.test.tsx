import { ChatDropZone } from '@/components/chat/chat-drop-zone'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-can-write', () => ({ useCanWrite: () => true }))

const zone = () => screen.getByTestId('zone')

function setup() {
	const onFiles = vi.fn()
	render(
		<ChatDropZone onFiles={onFiles}>
			<div data-testid="zone">chat</div>
		</ChatDropZone>,
	)
	return onFiles
}

describe('ChatDropZone', () => {
	it('shows an overlay while files are dragged over and hands dropped files on', () => {
		const onFiles = setup()
		const photo = new File(['png'], 'a.png', { type: 'image/png' })
		fireEvent.dragEnter(zone(), { dataTransfer: { types: ['Files'] } })
		expect(screen.getByTestId('chat-drop-overlay')).toBeTruthy()
		fireEvent.drop(zone(), { dataTransfer: { types: ['Files'], files: [photo] } })
		expect(screen.queryByTestId('chat-drop-overlay')).toBeNull()
		expect(onFiles).toHaveBeenCalledWith([photo])
	})

	it('ignores dragged text and links', () => {
		const onFiles = setup()
		fireEvent.dragEnter(zone(), { dataTransfer: { types: ['text/plain'] } })
		expect(screen.queryByTestId('chat-drop-overlay')).toBeNull()
		fireEvent.drop(zone(), { dataTransfer: { types: ['text/plain'], files: [] } })
		expect(onFiles).not.toHaveBeenCalled()
	})

	it('leaves a drop the composer already took', () => {
		const onFiles = setup()
		const child = document.createElement('div')
		zone().appendChild(child)
		child.addEventListener('drop', (e) => e.preventDefault())
		fireEvent.drop(child, {
			dataTransfer: { types: ['Files'], files: [new File(['x'], 'x.txt')] },
		})
		expect(onFiles).not.toHaveBeenCalled()
	})
})
