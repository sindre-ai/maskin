import { useCanWrite } from '@/hooks/use-can-write'
import { type DragEvent, type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const carriesFiles = (e: DragEvent<HTMLElement>) => e.dataTransfer.types.includes('Files')

/**
 * Makes the whole chat column a drop target for files. A drop the composer already took
 * (it calls preventDefault) is left alone, so nothing attaches twice. Dragging text or a
 * link is ignored. While files are over the column an overlay says where they will go.
 */
export function ChatDropZone({
	onFiles,
	className,
	children,
}: {
	onFiles: (files: File[]) => void
	className?: string
	children: ReactNode
}) {
	const { t } = useTranslation('chats')
	const canWrite = useCanWrite()
	// dragenter/dragleave fire for every child crossed, so count them instead of toggling.
	const depth = useRef(0)
	const [over, setOver] = useState(false)

	const reset = () => {
		depth.current = 0
		setOver(false)
	}
	const handleDragEnter = (e: DragEvent<HTMLElement>) => {
		if (!canWrite || !carriesFiles(e)) return
		depth.current += 1
		setOver(true)
	}
	const handleDragOver = (e: DragEvent<HTMLElement>) => {
		if (!canWrite || !carriesFiles(e)) return
		e.preventDefault()
		e.dataTransfer.dropEffect = 'copy'
	}
	const handleDragLeave = (e: DragEvent<HTMLElement>) => {
		if (!canWrite || !carriesFiles(e)) return
		depth.current = Math.max(0, depth.current - 1)
		if (depth.current === 0) setOver(false)
	}
	const handleDrop = (e: DragEvent<HTMLElement>) => {
		reset()
		if (!canWrite || !carriesFiles(e) || e.defaultPrevented) return
		e.preventDefault()
		const files = Array.from(e.dataTransfer.files)
		if (files.length > 0) onFiles(files)
	}

	return (
		<div
			className={className}
			onDragEnter={handleDragEnter}
			onDragOver={handleDragOver}
			onDragLeave={handleDragLeave}
			onDrop={handleDrop}
		>
			{children}
			{over ? (
				<div
					data-testid="chat-drop-overlay"
					className="pointer-events-none absolute inset-2 z-50 flex items-center justify-center rounded-3xl bg-background/80 outline-2 outline-dashed outline-ring"
				>
					<p className="font-medium text-foreground text-sm">
						{t('chatDropZone.dropFilesToAttach')}
					</p>
				</div>
			) : null}
		</div>
	)
}
