import {
	ATTACHMENT_CAP_MESSAGE,
	Composer,
	canSendMessage,
	fitAttachments,
	nameClipboardImage,
} from '@/components/chat/chat'
import { EMPTY_CHAT_SELECTION } from '@/lib/chat-selection'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkspaceWrapper } from '../../setup'

const uploadFileMock = vi.fn()
const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }))

vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }))

vi.mock('@/hooks/use-files', () => ({
	useUploadFile: () => uploadFileMock,
}))

vi.mock('@/lib/file-utils', () => ({
	readFileAsBase64: async () => 'AAAA',
}))

vi.mock('@/lib/analytics', () => ({
	deriveEntryAgentRole: () => 'coach',
	trackSpecialistSummonedManually: () => {},
	trackChatMentionInserted: () => {},
}))

// The composer's `@`-picker walks the workspace actors list + the conversations
// cache to build sections; neither is under test here, so shortcut both.
// CreatePicker (mounted inside the composer) still uses `useCreateActor` from
// the same module, so preserve every export except the `useActors` we stub.
vi.mock('@/hooks/use-actors', async () => {
	const actual = await vi.importActual<typeof import('@/hooks/use-actors')>('@/hooks/use-actors')
	return { ...actual, useActors: () => ({ data: [] }) }
})
vi.mock('@/hooks/use-conversations', async () => {
	const actual = await vi.importActual<typeof import('@/hooks/use-conversations')>(
		'@/hooks/use-conversations',
	)
	return { ...actual, useConversationsInfinite: () => ({ data: { pages: [] } }) }
})

function renderComposer(overrides: Partial<Parameters<typeof Composer>[0]> = {}) {
	const props = {
		workspaceId: 'ws-test',
		onSend: vi.fn().mockResolvedValue(undefined),
		disabled: false,
		pending: false,
		surface: 'sheet' as const,
		placeholder: 'Message',
		selection: EMPTY_CHAT_SELECTION,
		onDispatchSelection: vi.fn(),
		onRemoveAgent: vi.fn(),
		onRemoveObject: vi.fn(),
		onRemoveNotification: vi.fn(),
		onRemoveFile: vi.fn(),
		...overrides,
	}
	return {
		...render(<Composer {...props} />, { wrapper: createWorkspaceWrapper() }),
		props,
	}
}

function getFileInput(container: HTMLElement): HTMLInputElement {
	const input = container.querySelector<HTMLInputElement>('input[type="file"]')
	if (!input) throw new Error('composer file input not found')
	return input
}

describe('Composer file-attach input', () => {
	it('does not restrict the OS file picker to images (PDFs must be selectable)', () => {
		const { container } = renderComposer()
		const input = getFileInput(container)
		expect(screen.getByRole('button', { name: 'Attach file' })).toBeInTheDocument()
		// The hidden input is the OS file-picker allowlist. Any non-empty `accept`
		// blocks PDF selection at the picker — the composer must leave it unset
		// so file types are validated by the backend, not the client.
		expect(input.getAttribute('accept')).toBeNull()
		expect(input.multiple).toBe(true)
	})

	it('offers one + menu with Photo, File and Person or agent', async () => {
		const user = userEvent.setup()
		renderComposer()
		await user.click(screen.getByRole('button', { name: 'Attach file' }))
		for (const name of ['Photo', 'File', 'Person or agent']) {
			expect(await screen.findByRole('menuitem', { name })).toBeInTheDocument()
		}
		expect(screen.queryByRole('menuitem', { name: 'Item' })).not.toBeInTheDocument()
	})

	it('treats / as plain text and sends it', async () => {
		const user = userEvent.setup()
		const { props } = renderComposer()
		await user.type(screen.getByRole('textbox'), 'a/b /')
		expect(screen.getByRole('textbox')).toHaveValue('a/b /')
		expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'Send message' }))
		await waitFor(() => expect(props.onSend).toHaveBeenCalledWith('a/b /'))
	})

	it('starts a mention from the Person or agent row', async () => {
		const user = userEvent.setup()
		renderComposer()
		await user.click(screen.getByRole('button', { name: 'Attach file' }))
		await user.click(await screen.findByRole('menuitem', { name: 'Person or agent' }))
		expect(screen.getByRole('textbox')).toHaveValue('@')
	})

	it('shows one send button once there is text', async () => {
		const user = userEvent.setup()
		renderComposer()
		await user.type(screen.getByRole('textbox'), 'hello')
		expect(screen.getAllByRole('button', { name: 'Send message' })).toHaveLength(1)
		expect(screen.queryByRole('button', { name: 'Dictate a message' })).not.toBeInTheDocument()
	})

	it('uploads a picked PDF via useUploadFile and dispatches add_file on success', async () => {
		uploadFileMock.mockResolvedValueOnce({ id: 'file-pdf-1' })
		const onDispatchSelection = vi.fn()
		const { container } = renderComposer({ onDispatchSelection })

		const input = getFileInput(container)
		const pdf = new File(['%PDF-1.4 hello'], 'report.pdf', { type: 'application/pdf' })
		fireEvent.change(input, { target: { files: [pdf] } })

		await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1))
		expect(uploadFileMock).toHaveBeenCalledWith(
			expect.objectContaining({
				name: 'report.pdf',
				mime_type: 'application/pdf',
				encoding: 'base64',
			}),
			expect.any(Object),
		)
		await waitFor(() =>
			expect(onDispatchSelection).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'add_file',
					file: expect.objectContaining({
						fileId: 'file-pdf-1',
						name: 'report.pdf',
						mimeType: 'application/pdf',
					}),
				}),
			),
		)
	})
})

function clipboard({ text = '', files = [] }: { text?: string; files?: File[] }) {
	return {
		getData: (type: string) => (type === 'text' || type === 'text/plain' ? text : ''),
		files,
		types: [...(text ? ['text/plain'] : []), ...(files.length ? ['Files'] : [])],
	}
}

describe('Composer clipboard paste', () => {
	it('attaches a pasted screenshot: uploading chip, then the attachment, under a readable name', async () => {
		uploadFileMock.mockReset()
		let finish: (v: { id: string }) => void = () => {}
		uploadFileMock.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve
			}),
		)
		const onDispatchSelection = vi.fn()
		renderComposer({ onDispatchSelection })

		const shot = new File(['png-bytes'], 'image.png', { type: 'image/png' })
		const notPrevented = fireEvent.paste(screen.getByRole('textbox'), {
			clipboardData: clipboard({ files: [shot] }),
		})

		expect(notPrevented).toBe(false)
		const chip = await screen.findByLabelText(/^Cancel upload pasted-image-/)
		expect(chip).toBeInTheDocument()
		finish({ id: 'file-shot-1' })
		await waitFor(() =>
			expect(onDispatchSelection).toHaveBeenCalledWith({
				type: 'add_file',
				file: expect.objectContaining({
					fileId: 'file-shot-1',
					name: expect.stringMatching(/^pasted-image-\d{8}-\d{6}\.png$/),
					mimeType: 'image/png',
				}),
			}),
		)
		expect(uploadFileMock).toHaveBeenCalledWith(
			expect.objectContaining({
				name: expect.stringMatching(/^pasted-image-\d{8}-\d{6}\.png$/),
				mime_type: 'image/png',
			}),
			expect.any(Object),
		)
		expect(screen.getByRole('textbox')).toHaveValue('')
	})

	it('attaches every file in a multi-file paste and keeps a real file name', async () => {
		uploadFileMock.mockReset()
		uploadFileMock.mockResolvedValueOnce({ id: 'f1' }).mockResolvedValueOnce({ id: 'f2' })
		const onDispatchSelection = vi.fn()
		renderComposer({ onDispatchSelection })

		const pdf = new File(['%PDF'], 'report.pdf', { type: 'application/pdf' })
		const jpg = new File(['jpg'], 'image.jpg', { type: 'image/jpeg' })
		fireEvent.paste(screen.getByRole('textbox'), {
			clipboardData: clipboard({ files: [pdf, jpg] }),
		})

		await waitFor(() => expect(onDispatchSelection).toHaveBeenCalledTimes(2))
		const names = uploadFileMock.mock.calls.map((c) => c[0].name)
		expect(names[0]).toBe('report.pdf')
		expect(names[1]).toMatch(/^pasted-image-\d{8}-\d{6}\.jpg$/)
	})

	it('pastes plain text as before and attaches nothing', () => {
		uploadFileMock.mockReset()
		renderComposer()
		const notPrevented = fireEvent.paste(screen.getByRole('textbox'), {
			clipboardData: clipboard({ text: 'just words' }),
		})
		expect(notPrevented).toBe(true)
		expect(uploadFileMock).not.toHaveBeenCalled()
	})

	it('keeps only the text when the clipboard holds text and an image', () => {
		uploadFileMock.mockReset()
		renderComposer()
		const rendered = new File(['png'], 'image.png', { type: 'image/png' })
		const notPrevented = fireEvent.paste(screen.getByRole('textbox'), {
			clipboardData: clipboard({ text: 'cell A1', files: [rendered] }),
		})
		expect(notPrevented).toBe(true)
		expect(uploadFileMock).not.toHaveBeenCalled()
		expect(screen.queryByLabelText(/Cancel upload/)).not.toBeInTheDocument()
	})
})

describe('Composer file drop', () => {
	const dropZone = () =>
		screen.getByRole('textbox').closest('form')?.firstElementChild as HTMLElement

	it('attaches dropped files through the same path as the picker', async () => {
		uploadFileMock.mockReset()
		uploadFileMock.mockResolvedValueOnce({ id: 'dropped-1' })
		const onDispatchSelection = vi.fn()
		renderComposer({ onDispatchSelection })

		const photo = new File(['png'], 'holiday.png', { type: 'image/png' })
		const notPrevented = fireEvent.drop(dropZone(), {
			dataTransfer: { types: ['Files'], files: [photo] },
		})

		expect(notPrevented).toBe(false)
		await waitFor(() =>
			expect(onDispatchSelection).toHaveBeenCalledWith({
				type: 'add_file',
				file: expect.objectContaining({ fileId: 'dropped-1', name: 'holiday.png' }),
			}),
		)
	})

	it('marks the composer while files are dragged over it and clears when they leave', () => {
		renderComposer()
		fireEvent.dragOver(dropZone(), { dataTransfer: { types: ['Files'] } })
		expect(dropZone().className).toContain('outline-dashed')
		fireEvent.dragLeave(dropZone(), { relatedTarget: document.body })
		expect(dropZone().className).not.toContain('outline-dashed')
	})

	it('ignores a drag that carries no files', () => {
		uploadFileMock.mockReset()
		renderComposer()
		fireEvent.dragOver(dropZone(), { dataTransfer: { types: ['text/plain'] } })
		expect(dropZone().className).not.toContain('outline-dashed')
		const notPrevented = fireEvent.drop(dropZone(), {
			dataTransfer: { types: ['text/plain'], files: [] },
		})
		expect(notPrevented).toBe(true)
		expect(uploadFileMock).not.toHaveBeenCalled()
	})
})

describe('nameClipboardImage', () => {
	const at = new Date(2026, 9, 22, 8, 5, 9)

	it.each([
		['image.png', 'image/png', 'pasted-image-20261022-080509.png'],
		['', 'image/jpeg', 'pasted-image-20261022-080509.jpg'],
		['image.webp', 'image/webp', 'pasted-image-20261022-080509.webp'],
		['image.svg', 'image/svg+xml', 'pasted-image-20261022-080509.svg'],
	])('renames %j (%s) to %s', (name, type, expected) => {
		expect(nameClipboardImage(new File(['x'], name, { type }), at).name).toBe(expected)
	})

	it.each([
		['photo.png', 'image/png'],
		['report.pdf', 'application/pdf'],
	])('leaves %s alone', (name, type) => {
		const file = new File(['x'], name, { type })
		expect(nameClipboardImage(file, at)).toBe(file)
	})
})

describe('Composer text over the message cap', () => {
	const longText = `${'long message '.repeat(800)}the end`

	beforeEach(() => uploadFileMock.mockReset())

	function typeAndSend(container: HTMLElement, text: string) {
		const textarea = container.querySelector('textarea') as HTMLTextAreaElement
		fireEvent.change(textarea, { target: { value: text } })
		fireEvent.submit(textarea.closest('form') as HTMLFormElement)
	}

	it('uploads the full text as a .txt file and sends a short body with it', async () => {
		uploadFileMock.mockResolvedValueOnce({ id: 'file-long-1' })
		const { container, props } = renderComposer({ longTextAsFile: true })
		typeAndSend(container, longText)

		await waitFor(() => expect(props.onSend).toHaveBeenCalledTimes(1))
		expect(uploadFileMock).toHaveBeenCalledWith(
			expect.objectContaining({ mime_type: 'text/plain', content: longText, encoding: 'utf8' }),
		)
		const [body, extras] = vi.mocked(props.onSend).mock.calls[0]
		expect(body.length).toBeLessThan(8000)
		expect(extras?.files).toEqual([
			expect.objectContaining({ fileId: 'file-long-1', mimeType: 'text/plain' }),
		])
	})

	it('keeps the typed text and shows the error when the upload fails', async () => {
		uploadFileMock.mockRejectedValueOnce(new Error('Upload failed'))
		const { container, props } = renderComposer({ longTextAsFile: true })
		typeAndSend(container, longText)

		expect(await screen.findByText(/Upload failed/)).toBeInTheDocument()
		expect(props.onSend).not.toHaveBeenCalled()
		expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe(longText)
	})

	it('sends the text as typed when the caller did not opt in', async () => {
		const { container, props } = renderComposer()
		typeAndSend(container, longText)

		await waitFor(() => expect(props.onSend).toHaveBeenCalledWith(longText.trim()))
		expect(uploadFileMock).not.toHaveBeenCalled()
	})
})

describe('Composer upload state', () => {
	function pickFile(container: HTMLElement) {
		const file = new File(['%PDF-1.4 hello'], 'report.pdf', { type: 'application/pdf' })
		fireEvent.change(getFileInput(container), { target: { files: [file] } })
	}

	it('shows Preparing, then a percentage after a progress event, and says why Send is off', async () => {
		uploadFileMock.mockReset()
		let report: (p: number) => void = () => {}
		uploadFileMock.mockImplementationOnce(
			(_input: unknown, opts: { onProgress: (p: number) => void }) => {
				report = opts.onProgress
				return new Promise(() => {})
			},
		)
		const { container } = renderComposer()
		fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } })
		pickFile(container)

		expect(await screen.findByText('Preparing…')).toBeInTheDocument()
		expect(screen.getByText('Waiting for 1 upload to finish')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()

		await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1))
		act(() => report(0.42))
		expect(await screen.findByText('42%')).toBeInTheDocument()
		expect(screen.queryByText('Preparing…')).not.toBeInTheDocument()
		expect(screen.getByText('Waiting for 1 upload to finish')).toBeInTheDocument()
	})

	it('says a failed upload must be removed, and clears the reason once it is', async () => {
		uploadFileMock.mockReset()
		uploadFileMock.mockRejectedValueOnce(new Error('Storage is down'))
		const { container } = renderComposer()
		fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } })
		pickFile(container)

		expect(await screen.findByText('Storage is down')).toBeInTheDocument()
		expect(screen.getByText('Remove the failed upload to send')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()

		fireEvent.click(screen.getByRole('button', { name: 'Remove failed upload report.pdf' }))
		expect(screen.queryByText('Remove the failed upload to send')).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled()
	})
})

describe('Composer attachment-only send', () => {
	const uploaded = {
		...EMPTY_CHAT_SELECTION,
		files: [{ fileId: 'file-1', name: 'report.pdf', sizeBytes: 10, mimeType: 'application/pdf' }],
	}

	it('turns Send on with an uploaded attachment and no text, and sends empty text', async () => {
		const { props } = renderComposer({ selection: uploaded, allowAttachmentOnly: true })
		const send = screen.getByRole('button', { name: 'Send message' })
		expect(send).toBeEnabled()
		fireEvent.click(send)
		await waitFor(() => expect(props.onSend).toHaveBeenCalledWith(''))
	})

	it('keeps Send off with no text and no attachment', () => {
		renderComposer({ allowAttachmentOnly: true })
		expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
	})

	it('keeps Send off for an attachment alone unless the caller opts in', () => {
		renderComposer({ selection: uploaded })
		expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
	})

	it('keeps Send off while another upload is still running', async () => {
		uploadFileMock.mockReset()
		uploadFileMock.mockImplementation(() => new Promise(() => {}))
		const { container } = renderComposer({ selection: uploaded, allowAttachmentOnly: true })
		const file = new File(['%PDF-1.4 hello'], 'second.pdf', { type: 'application/pdf' })
		fireEvent.change(getFileInput(container), { target: { files: [file] } })
		expect(await screen.findByText('Waiting for 1 upload to finish')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
	})
})

describe('canSendMessage', () => {
	it('needs text or an attachment, and no upload in flight', () => {
		expect(canSendMessage({ text: '  ', attachmentCount: 0, uploadsInFlight: 0 })).toBe(false)
		expect(canSendMessage({ text: 'hi', attachmentCount: 0, uploadsInFlight: 0 })).toBe(true)
		expect(canSendMessage({ text: '', attachmentCount: 1, uploadsInFlight: 0 })).toBe(true)
		expect(canSendMessage({ text: '', attachmentCount: 1, uploadsInFlight: 1 })).toBe(false)
		expect(canSendMessage({ text: 'hi', attachmentCount: 0, uploadsInFlight: 1 })).toBe(false)
	})
})

describe('fitAttachments', () => {
	it('keeps the first files that fit and flags the rest', () => {
		expect(fitAttachments(['a', 'b', 'c'], 28)).toEqual({ accepted: ['a', 'b'], overCap: true })
	})

	it('accepts everything that fits exactly', () => {
		expect(fitAttachments(['a', 'b'], 28)).toEqual({ accepted: ['a', 'b'], overCap: false })
	})

	it('accepts nothing when the box is already full', () => {
		expect(fitAttachments(['a'], 30)).toEqual({ accepted: [], overCap: true })
	})
})

describe('Composer attachment cap', () => {
	const files = (n: number) =>
		Array.from({ length: n }, (_, i) => new File(['x'], `shot-${i}.png`, { type: 'image/png' }))
	const attached = (n: number) => ({
		...EMPTY_CHAT_SELECTION,
		files: Array.from({ length: n }, (_, i) => ({
			fileId: `f${i}`,
			name: `old-${i}.png`,
			sizeBytes: 1,
		})),
	})

	beforeEach(() => {
		uploadFileMock.mockReset()
		uploadFileMock.mockImplementation(async () => ({ id: 'new' }))
		toastError.mockClear()
	})

	it('adds the first 30 of 32 dropped or pasted files and says why the rest were left out', async () => {
		const onDispatchSelection = vi.fn()
		renderComposer({ onDispatchSelection })

		fireEvent.paste(screen.getByRole('textbox'), { clipboardData: clipboard({ files: files(32) }) })

		await waitFor(() => expect(onDispatchSelection).toHaveBeenCalledTimes(30))
		expect(uploadFileMock).toHaveBeenCalledTimes(30)
		expect(toastError).toHaveBeenCalledWith(ATTACHMENT_CAP_MESSAGE)
		expect(ATTACHMENT_CAP_MESSAGE).toBe('You can attach up to 30 files.')
	})

	it('counts files already attached against the cap', async () => {
		const onDispatchSelection = vi.fn()
		renderComposer({ selection: attached(29), onDispatchSelection })

		fireEvent.paste(screen.getByRole('textbox'), { clipboardData: clipboard({ files: files(3) }) })

		await waitFor(() => expect(onDispatchSelection).toHaveBeenCalledTimes(1))
		expect(uploadFileMock).toHaveBeenCalledTimes(1)
		expect(toastError).toHaveBeenCalledWith(ATTACHMENT_CAP_MESSAGE)
	})

	it('uploads nothing and shows the notice when the box already holds 30', () => {
		renderComposer({ selection: attached(30) })

		fireEvent.paste(screen.getByRole('textbox'), { clipboardData: clipboard({ files: files(1) }) })

		expect(uploadFileMock).not.toHaveBeenCalled()
		expect(toastError).toHaveBeenCalledWith(ATTACHMENT_CAP_MESSAGE)
	})

	it('stays quiet when the files fit', async () => {
		const onDispatchSelection = vi.fn()
		renderComposer({ onDispatchSelection })

		fireEvent.paste(screen.getByRole('textbox'), { clipboardData: clipboard({ files: files(30) }) })

		await waitFor(() => expect(onDispatchSelection).toHaveBeenCalledTimes(30))
		expect(toastError).not.toHaveBeenCalled()
	})

	it('does not upload a file again when a failed send is retried', async () => {
		const user = userEvent.setup()
		const onSend = vi
			.fn()
			.mockRejectedValueOnce(new Error('Too many files'))
			.mockResolvedValue(undefined)
		renderComposer({ onSend, selection: attached(2) })

		await user.type(screen.getByRole('textbox'), 'hi')
		await user.click(screen.getByRole('button', { name: 'Send message' }))
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
		// A failed send keeps the draft, so the same button sends it again.
		await user.click(await screen.findByRole('button', { name: 'Send message' }))
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2))

		// The files were uploaded when attached. A send, failed or not, never uploads them again.
		expect(uploadFileMock).not.toHaveBeenCalled()
	})
})
