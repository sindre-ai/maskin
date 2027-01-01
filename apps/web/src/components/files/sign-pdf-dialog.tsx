import { FormError } from '@/components/shared/form-error'
import { Button } from '@/components/ui/button'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { ApiError, type FileDetail, type SignedFile, api } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import i18n from '@/lib/i18n'
import { queryKeys } from '@/lib/query-keys'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Check, Eraser } from 'lucide-react'
import { type PointerEvent, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

// The drawing is always sent at this size, whatever size it is shown at, so the PNG stays small
// (well under the 300 KB the server accepts) and a signature looks the same from a phone or a laptop.
const CANVAS_WIDTH = 600
const CANVAS_HEIGHT = 200
const LINE_WIDTH = 3

/** The drawing as base64 PNG text on a transparent background. */
async function canvasToBase64(canvas: HTMLCanvasElement): Promise<string> {
	const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
	if (!blob) throw new Error(i18n.t('files:sign.drawingUnreadable'))
	const bytes = new Uint8Array(await blob.arrayBuffer())
	let binary = ''
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
	}
	return btoa(binary)
}

/**
 * Sign a PDF with a finger or a mouse. The person sees their own name (from their profile, never
 * typed), draws, and confirms; the server adds a signature page and saves "<name>-signed.pdf" next to
 * the original. The original is never changed. The drawing sits on white paper in light and dark
 * mode alike, because it is saved as dark ink on a white page.
 */
export function SignPdfDialog({
	file,
	workspaceId,
	open,
	onOpenChange,
}: {
	file: FileDetail
	workspaceId: string
	open: boolean
	onOpenChange: (open: boolean) => void
}) {
	const { t } = useTranslation('files')
	const canvasRef = useRef<HTMLCanvasElement>(null)
	const drawing = useRef<{ x: number; y: number } | null>(null)
	const [hasInk, setHasInk] = useState(false)
	const [saving, setSaving] = useState(false)
	const [error, setError] = useState<string>()
	const [signed, setSigned] = useState<SignedFile>()
	const navigate = useNavigate()
	const queryClient = useQueryClient()
	const signerName = getStoredActor()?.name ?? ''

	function point(event: PointerEvent<HTMLCanvasElement>) {
		const canvas = event.currentTarget
		const rect = canvas.getBoundingClientRect()
		return {
			x: ((event.clientX - rect.left) / rect.width) * CANVAS_WIDTH,
			y: ((event.clientY - rect.top) / rect.height) * CANVAS_HEIGHT,
		}
	}

	function start(event: PointerEvent<HTMLCanvasElement>) {
		if (saving) return
		event.currentTarget.setPointerCapture(event.pointerId)
		const at = point(event)
		drawing.current = at
		const ctx = event.currentTarget.getContext('2d')
		if (!ctx) return
		ctx.lineWidth = LINE_WIDTH
		ctx.lineCap = 'round'
		ctx.lineJoin = 'round'
		ctx.strokeStyle = 'black'
		// A tap leaves a dot, so a single touch is a mark and not a gap in the line.
		ctx.beginPath()
		ctx.moveTo(at.x, at.y)
		ctx.lineTo(at.x + 0.01, at.y)
		ctx.stroke()
		setHasInk(true)
		setError(undefined)
	}

	function move(event: PointerEvent<HTMLCanvasElement>) {
		const from = drawing.current
		if (!from) return
		const ctx = event.currentTarget.getContext('2d')
		if (!ctx) return
		const to = point(event)
		ctx.beginPath()
		ctx.moveTo(from.x, from.y)
		ctx.lineTo(to.x, to.y)
		ctx.stroke()
		drawing.current = to
	}

	function end() {
		drawing.current = null
	}

	function clear() {
		const canvas = canvasRef.current
		canvas?.getContext('2d')?.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)
		setHasInk(false)
		setError(undefined)
	}

	async function confirm() {
		const canvas = canvasRef.current
		if (!canvas || !hasInk || saving) return
		setSaving(true)
		setError(undefined)
		try {
			const result = await api.files.sign(workspaceId, file.id, await canvasToBase64(canvas))
			setSigned(result)
			// The signed copy is on the same records as the original, so their file lists change too.
			queryClient.invalidateQueries({ queryKey: queryKeys.files.all(workspaceId) })
			queryClient.invalidateQueries({ queryKey: ['objects'] })
		} catch (err) {
			setError(err instanceof ApiError ? err.message : t('sign.saveFailed'))
		} finally {
			setSaving(false)
		}
	}

	function handleOpenChange(next: boolean) {
		if (!next) {
			setSigned(undefined)
			setError(undefined)
			setHasInk(false)
			drawing.current = null
		}
		onOpenChange(next)
	}

	return (
		<ResponsiveDialog open={open} onOpenChange={handleOpenChange}>
			<ResponsiveDialogContent className="sm:max-w-xl">
				{signed ? (
					<>
						<ResponsiveDialogHeader>
							<ResponsiveDialogTitle>{t('sign.savedTitle')}</ResponsiveDialogTitle>
							<ResponsiveDialogDescription>
								{t('sign.savedDescription', { name: signed.name })}
							</ResponsiveDialogDescription>
						</ResponsiveDialogHeader>
						<ResponsiveDialogFooter>
							<Button
								variant="ghost"
								className="max-md:h-11"
								onClick={() => handleOpenChange(false)}
							>
								{t('sign.done')}
							</Button>
							<Button
								className="max-md:h-11"
								onClick={() => {
									handleOpenChange(false)
									navigate({
										to: '/$workspaceId/files/$fileId',
										params: { workspaceId, fileId: signed.id },
									})
								}}
							>
								{t('sign.openSigned')}
							</Button>
						</ResponsiveDialogFooter>
					</>
				) : (
					<>
						<ResponsiveDialogHeader>
							<ResponsiveDialogTitle>{t('sign.title', { name: file.name })}</ResponsiveDialogTitle>
							<ResponsiveDialogDescription>
								{t('sign.description', { name: signerName || t('sign.you') })}
							</ResponsiveDialogDescription>
						</ResponsiveDialogHeader>
						<div className="rounded-md border border-border bg-white">
							<canvas
								ref={canvasRef}
								width={CANVAS_WIDTH}
								height={CANVAS_HEIGHT}
								aria-label={t('sign.canvasAria')}
								className="aspect-[3/1] w-full touch-none rounded-md"
								onPointerDown={start}
								onPointerMove={move}
								onPointerUp={end}
								onPointerCancel={end}
								onPointerLeave={end}
							/>
						</div>
						<FormError error={error} />
						<ResponsiveDialogFooter>
							<Button
								variant="ghost"
								className="max-md:h-11"
								onClick={clear}
								disabled={!hasInk || saving}
							>
								<Eraser size={14} />
								{t('sign.clear')}
							</Button>
							<Button className="max-md:h-11" onClick={confirm} disabled={!hasInk || saving}>
								<Check size={14} />
								{saving ? t('sign.saving') : t('sign.confirm')}
							</Button>
						</ResponsiveDialogFooter>
					</>
				)}
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}
