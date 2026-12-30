import { Button } from '@/components/ui/button'
import { Dialog, DialogOverlay, DialogPortal } from '@/components/ui/dialog'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useFile } from '@/hooks/use-files'
import { api } from '@/lib/api'
import type { FileDetail } from '@/lib/api'
import { cn } from '@/lib/cn'
import { downloadFile } from '@/lib/file-utils'
import { uiLocale } from '@/lib/ui-language'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import i18n from 'i18next'
import {
	ChevronLeft,
	ChevronRight,
	Download,
	ImageOff,
	Link2,
	Minus,
	Plus,
	Scan,
	X,
} from 'lucide-react'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

export interface ViewerImage {
	id: string
	name: string
	/** Who sent it, shown under the file name. */
	sender?: string
	/** When it was sent (ISO), shown next to the sender. */
	sentAt?: string | null
}

/** The bytes of an image file as something an <img> can show: a data URI, or the storage URL for a large file. */
export function imageSrc(detail: FileDetail): string {
	if (detail.contentOmitted) return detail.downloadUrl ?? ''
	const b64 = detail.encoding === 'base64' ? detail.content : btoa(detail.content)
	return `data:${detail.mimeType};base64,${b64}`
}

/** Saves a file under its own name. Fetches the bytes first, since a chat tile only holds the preview. */
export function downloadFileById(workspaceId: string, fileId: string): void {
	api.files
		.get(workspaceId, fileId)
		.then(downloadFile, () => toast.error(i18n.t('imageViewer.downloadFailed', { ns: 'chats' })))
}

const ICON_BUTTON_CLASS =
	'inline-flex size-11 items-center justify-center rounded-full text-neutral-300 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 md:size-10'
const NAV_BUTTON_CLASS =
	'absolute z-10 inline-flex size-11 items-center justify-center rounded-full bg-neutral-800 text-white shadow-md transition-colors hover:bg-neutral-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-30 md:size-10'

const MIN_SCALE = 1
const MAX_SCALE = 8
const ZOOM_STEP = 1.5

interface View {
	scale: number
	x: number
	y: number
}
const FIT: View = { scale: 1, x: 0, y: 0 }

const clampScale = (scale: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale))

/** "Ana · 14:03" or "Ana · 22 Nov, 14:03": who sent it and when, under the file name. */
function senderLine(image?: ViewerImage): string | null {
	if (!image) return null
	const at = image.sentAt ? new Date(image.sentAt) : null
	const when =
		at && !Number.isNaN(at.getTime())
			? at.toLocaleString(uiLocale(), {
					...(at.toDateString() === new Date().toDateString()
						? {}
						: { day: 'numeric', month: 'short' }),
					hour: '2-digit',
					minute: '2-digit',
					hour12: false,
				})
			: null
	return [image.sender, when].filter(Boolean).join(' · ') || null
}

/** An icon button with its name, and its key where it has one, in a tooltip. */
function ToolButton({
	label,
	hint,
	onClick,
	disabled,
	className,
	children,
}: {
	label: string
	hint?: string
	onClick: () => void
	disabled?: boolean
	className?: string
	children: React.ReactNode
}) {
	const { t } = useTranslation('chats')
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<button
					type="button"
					aria-label={label}
					disabled={disabled}
					onClick={onClick}
					className={cn(ICON_BUTTON_CLASS, className)}
				>
					{children}
				</button>
			</TooltipTrigger>
			<TooltipContent>
				{hint ? t('imageViewer.labelWithKey', { label, key: hint }) : label}
			</TooltipContent>
		</Tooltip>
	)
}

/** A small thumbnail in the filmstrip. It reads the same cached file the tile did. */
function FilmstripThumb({
	workspaceId,
	image,
	active,
	onSelect,
}: {
	workspaceId: string
	image: ViewerImage
	active: boolean
	onSelect: () => void
}) {
	const { t } = useTranslation('chats')
	const { data } = useFile(workspaceId, image.id)
	return (
		<button
			type="button"
			aria-label={t('imageViewer.showImage', { name: image.name })}
			aria-current={active ? 'true' : undefined}
			onClick={onSelect}
			className={cn(
				'size-12 shrink-0 overflow-hidden rounded-md bg-neutral-800 ring-2 ring-transparent focus-visible:outline-none focus-visible:ring-ring',
				active && 'ring-white',
			)}
		>
			{data ? <img src={imageSrc(data)} alt="" className="size-full object-cover" /> : null}
		</button>
	)
}

/**
 * Full-screen viewer for the images of one message, on a dark scrim. Opens on `index`, walks the
 * rest with the arrow buttons or keys (and stops at the ends), zooms and pans, names who sent
 * the picture, and hands focus back to the tile that opened it when it closes.
 */
export function ImageViewer({
	workspaceId,
	images,
	index,
	returnFocusRef,
	onIndexChange,
	onClose,
}: {
	workspaceId: string
	images: ViewerImage[]
	/** The image shown; null keeps the viewer closed. */
	index: number | null
	/** The element to focus when the viewer closes. The viewer has no trigger of its own to hand focus back to. */
	returnFocusRef?: RefObject<HTMLElement | null>
	onIndexChange: (index: number) => void
	onClose: () => void
}) {
	const { t } = useTranslation('chats')
	const open = index !== null && images.length > 0
	const current = open ? images[Math.min(index, images.length - 1)] : undefined
	const { data: detail, isError, refetch } = useFile(workspaceId, current?.id ?? null)
	const many = images.length > 1
	const at = index ?? 0

	const [view, setView] = useState<View>(FIT)
	const [broken, setBroken] = useState(false)
	const stageRef = useRef<HTMLDivElement>(null)
	const imgRef = useRef<HTMLImageElement>(null)
	const pointers = useRef(new Map<number, { x: number; y: number }>())
	const gesture = useRef<{ dist: number; scale: number } | { x: number; y: number } | null>(null)

	// A new picture starts fitted, and a failed one starts clean.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset whenever the picture changes
	useEffect(() => {
		setView(FIT)
		setBroken(false)
	}, [current?.id])

	const zoomBy = useCallback((factor: number) => {
		setView((v) => {
			const scale = clampScale(v.scale * factor)
			return scale === MIN_SCALE ? FIT : { ...v, scale }
		})
	}, [])
	const fit = useCallback(() => setView(FIT), [])

	const goTo = (next: number) => {
		if (next >= 0 && next < images.length) onIndexChange(next)
	}

	// The wheel zooms (a trackpad pinch arrives as a wheel with ctrl held); it must be a
	// non-passive listener to stop the page behind from scrolling.
	// biome-ignore lint/correctness/useExhaustiveDependencies: attach once the stage is mounted
	useEffect(() => {
		const el = stageRef.current
		if (!el) return
		const onWheel = (e: WheelEvent) => {
			e.preventDefault()
			zoomBy(e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP)
		}
		el.addEventListener('wheel', onWheel, { passive: false })
		return () => el.removeEventListener('wheel', onWheel)
	}, [zoomBy, open, detail])

	const onPointerDown = (e: React.PointerEvent) => {
		e.currentTarget.setPointerCapture?.(e.pointerId)
		pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
		if (pointers.current.size === 2) {
			const [a, b] = [...pointers.current.values()]
			gesture.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), scale: view.scale }
		} else {
			gesture.current = { x: e.clientX - view.x, y: e.clientY - view.y }
		}
	}
	const onPointerMove = (e: React.PointerEvent) => {
		if (!pointers.current.has(e.pointerId) || !gesture.current) return
		pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
		if (pointers.current.size === 2 && 'dist' in gesture.current) {
			const [a, b] = [...pointers.current.values()]
			const ratio = Math.hypot(a.x - b.x, a.y - b.y) / gesture.current.dist
			const scale = clampScale(gesture.current.scale * ratio)
			setView((v) => (scale === MIN_SCALE ? FIT : { ...v, scale }))
		} else if (view.scale > MIN_SCALE && 'x' in gesture.current) {
			const start = gesture.current
			setView((v) => ({ ...v, x: e.clientX - start.x, y: e.clientY - start.y }))
		}
	}
	const onPointerUp = (e: React.PointerEvent) => {
		pointers.current.delete(e.pointerId)
		gesture.current = null
	}
	// Double-click: fitted goes to the picture's own size, anything else goes back to fitted.
	const onDoubleClick = () => {
		if (view.scale !== MIN_SCALE) return fit()
		const img = imgRef.current
		const actual = img && img.clientWidth > 0 ? img.naturalWidth / img.clientWidth : 2
		setView({ scale: clampScale(Math.max(actual, 1.5)), x: 0, y: 0 })
	}

	const copyLink = async () => {
		if (!current) return
		try {
			await navigator.clipboard.writeText(
				`${window.location.origin}/${workspaceId}/files/${current.id}`,
			)
			toast.success(t('imageViewer.linkCopied'))
		} catch {
			toast.error(t('imageViewer.couldntCopyTheLink'))
		}
	}

	const byline = senderLine(current)
	const showImage = detail && !broken

	return (
		<Dialog open={open} onOpenChange={(next) => !next && onClose()}>
			<DialogPortal>
				<DialogOverlay className="bg-neutral-950" />
				<DialogPrimitive.Content
					aria-describedby={undefined}
					// Focus the viewer itself, not its first button: that would open the button's tooltip.
					onOpenAutoFocus={(e) => {
						e.preventDefault()
						;(e.currentTarget as HTMLElement | null)?.focus()
					}}
					onCloseAutoFocus={(e) => {
						if (!returnFocusRef?.current) return
						e.preventDefault()
						returnFocusRef.current.focus()
					}}
					onKeyDown={(e) => {
						if (e.key === 'ArrowLeft' && many) {
							e.preventDefault()
							goTo(at - 1)
						} else if (e.key === 'ArrowRight' && many) {
							e.preventDefault()
							goTo(at + 1)
						} else if (e.key === '+' || e.key === '=') {
							e.preventDefault()
							zoomBy(ZOOM_STEP)
						} else if (e.key === '-') {
							e.preventDefault()
							zoomBy(1 / ZOOM_STEP)
						} else if (e.key === '0') {
							e.preventDefault()
							fit()
						}
					}}
					className="fixed inset-0 z-50 flex flex-col text-white focus:outline-none"
				>
					<TooltipProvider delayDuration={300}>
						<div className="flex items-center gap-1 px-4 py-3">
							<div className="min-w-0 flex-1">
								<DialogPrimitive.Title className="truncate text-[13px] font-semibold">
									{current?.name}
								</DialogPrimitive.Title>
								{byline ? <p className="truncate text-[12px] text-neutral-400">{byline}</p> : null}
							</div>
							{many ? (
								<span className="mr-2 text-[12px] text-neutral-400">
									{t('imageViewer.positionOf', { position: at + 1, total: images.length })}
								</span>
							) : null}
							<ToolButton
								label={t('imageViewer.zoomOut')}
								hint="-"
								className="max-md:hidden"
								onClick={() => zoomBy(1 / ZOOM_STEP)}
							>
								<Minus size={16} aria-hidden />
							</ToolButton>
							<ToolButton
								label={t('imageViewer.zoomIn')}
								hint="+"
								className="max-md:hidden"
								onClick={() => zoomBy(ZOOM_STEP)}
							>
								<Plus size={16} aria-hidden />
							</ToolButton>
							<ToolButton
								label={t('imageViewer.fit')}
								hint="0"
								className="max-md:hidden"
								onClick={fit}
							>
								<Scan size={16} aria-hidden />
							</ToolButton>
							<ToolButton label={t('imageViewer.copyLink')} onClick={copyLink}>
								<Link2 size={16} aria-hidden />
							</ToolButton>
							<ToolButton
								label={t('imageViewer.download')}
								disabled={!detail}
								onClick={() => detail && downloadFile(detail)}
							>
								<Download size={16} aria-hidden />
							</ToolButton>
							<Tooltip>
								<TooltipTrigger asChild>
									<DialogPrimitive.Close
										aria-label={t('imageViewer.closeViewer')}
										className={ICON_BUTTON_CLASS}
									>
										<X size={16} aria-hidden />
									</DialogPrimitive.Close>
								</TooltipTrigger>
								<TooltipContent>{t('imageViewer.closeEsc')}</TooltipContent>
							</Tooltip>
						</div>
						<div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
							{many ? (
								<button
									type="button"
									aria-label={t('imageViewer.previousImage')}
									disabled={at === 0}
									onClick={() => goTo(at - 1)}
									className={cn(NAV_BUTTON_CLASS, 'left-3')}
								>
									<ChevronLeft size={16} aria-hidden />
								</button>
							) : null}
							{showImage ? (
								<div
									ref={stageRef}
									className="flex size-full touch-none items-center justify-center"
									onPointerDown={onPointerDown}
									onPointerMove={onPointerMove}
									onPointerUp={onPointerUp}
									onPointerCancel={onPointerUp}
									onDoubleClick={onDoubleClick}
								>
									<img
										ref={imgRef}
										src={imageSrc(detail)}
										alt={current?.name ?? ''}
										draggable={false}
										onError={() => setBroken(true)}
										style={{
											transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
										}}
										className={cn(
											'max-h-full max-w-full select-none rounded-lg object-contain',
											view.scale > MIN_SCALE
												? 'cursor-grab active:cursor-grabbing'
												: 'cursor-zoom-in',
										)}
									/>
								</div>
							) : isError || broken ? (
								<div className="flex flex-col items-center gap-3 text-neutral-300">
									<ImageOff size={20} aria-hidden />
									<span className="text-[13px]">{t('imageViewer.cantLoadThisImage')}</span>
									<div className="flex gap-2">
										<Button
											type="button"
											variant="outline"
											size="sm"
											className="border-neutral-600 bg-transparent text-white hover:bg-white/10"
											onClick={() => {
												setBroken(false)
												refetch()
											}}
										>
											{t('imageViewer.retry')}
										</Button>
										<Button
											type="button"
											variant="outline"
											size="sm"
											className="border-neutral-600 bg-transparent text-white hover:bg-white/10"
											onClick={() => current && downloadFileById(workspaceId, current.id)}
										>
											{t('imageViewer.download')}
										</Button>
									</div>
								</div>
							) : (
								<div className="aspect-[4/3] w-80 max-w-full animate-pulse rounded-lg bg-neutral-800" />
							)}
							{many ? (
								<button
									type="button"
									aria-label={t('imageViewer.nextImage')}
									disabled={at === images.length - 1}
									onClick={() => goTo(at + 1)}
									className={cn(NAV_BUTTON_CLASS, 'right-3')}
								>
									<ChevronRight size={16} aria-hidden />
								</button>
							) : null}
						</div>
						{images.length > 2 ? (
							<div className="flex justify-center gap-2 overflow-x-auto px-4 pb-4">
								{images.map((image, i) => (
									<FilmstripThumb
										key={image.id}
										workspaceId={workspaceId}
										image={image}
										active={i === at}
										onSelect={() => goTo(i)}
									/>
								))}
							</div>
						) : null}
					</TooltipProvider>
				</DialogPrimitive.Content>
			</DialogPortal>
		</Dialog>
	)
}
