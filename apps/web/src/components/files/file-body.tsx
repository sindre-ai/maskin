import { EmptyState } from '@/components/shared/empty-state'
import { MarkdownContent } from '@/components/shared/markdown-content'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import { useAutoSave } from '@/hooks/use-auto-save'
import { useCanWrite } from '@/hooks/use-can-write'
import { useUpdateFile } from '@/hooks/use-files'
import { trackBriefingViewed, trackMiniAppFileViewed } from '@/lib/analytics'
import { compileAnnotations, hydrateAnnotations } from '@/lib/annotations'
import type { AnnotationJson } from '@/lib/annotations'
import type { FileAnnotation, FileDetail } from '@/lib/api'
import { base64ToBytes, decodeBase64Utf8 } from '@/lib/file-utils'
import { prepareMiniAppHtml } from '@/lib/mini-app'
import { resolveViewerVariant } from '@/lib/viewer-detect'
import { Bot, Check, Clipboard, ExternalLink, Pin } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { type Annotation, AnnotationOverlay } from './annotation-overlay'

// MIME types whose bytes the browser would happily execute (or interpret as HTML)
// if we let them anywhere near `dangerouslySetInnerHTML` or an `<img src>`. HTML
// is handled via a sandboxed iframe below; the rest are rendered as text only.
export const UNSAFE_INLINE_MIME = new Set([
	'text/html',
	'application/xhtml+xml',
	'image/svg+xml',
	'application/javascript',
	'text/javascript',
	'application/ecmascript',
	'text/ecmascript',
])

export function isMarkdown(mimeType: string): boolean {
	return mimeType === 'text/markdown' || mimeType === 'text/x-markdown'
}

export function isHtml(mimeType: string): boolean {
	return mimeType === 'text/html' || mimeType === 'application/xhtml+xml'
}

export function isPdf(mimeType: string): boolean {
	return mimeType === 'application/pdf'
}

export function isInlineImage(mimeType: string): boolean {
	return mimeType.startsWith('image/') && !UNSAFE_INLINE_MIME.has(mimeType)
}

export function isAudio(mimeType: string): boolean {
	return mimeType.startsWith('audio/')
}

export function isVideo(mimeType: string): boolean {
	return mimeType.startsWith('video/')
}

/**
 * Player for an audio or video file. `<audio>`/`<video>` requests do not carry our bearer
 * token, so a large file streams from its short-lived storage URL (seekable, nothing buffered)
 * and a small one is rebuilt from its inline bytes as a Blob URL.
 */
export function MediaPlayer({ file, className }: { file: FileDetail; className?: string }) {
	// The Blob URL is made and revoked inside one effect, so StrictMode's mount → cleanup → mount
	// gets a fresh URL instead of reusing one the cleanup already revoked.
	const [blobUrl, setBlobUrl] = useState<string>()
	useEffect(() => {
		if (file.downloadUrl) return
		const b64 = file.encoding === 'base64' ? file.content : btoa(file.content)
		const url = URL.createObjectURL(
			new Blob([base64ToBytes(b64).buffer as ArrayBuffer], { type: file.mimeType }),
		)
		setBlobUrl(url)
		return () => {
			URL.revokeObjectURL(url)
			setBlobUrl(undefined)
		}
	}, [file.downloadUrl, file.content, file.encoding, file.mimeType])
	const src = file.downloadUrl || blobUrl
	const Tag = isAudio(file.mimeType) ? 'audio' : 'video'
	return (
		// playsInline stops iOS forcing native fullscreen for video.
		<Tag src={src} controls playsInline preload="metadata" className={className}>
			<track kind="captions" />
		</Tag>
	)
}

export function isPlainText(mimeType: string): boolean {
	if (UNSAFE_INLINE_MIME.has(mimeType)) return true // shown as preformatted text, never rendered
	return (
		mimeType.startsWith('text/') ||
		mimeType === 'application/json' ||
		mimeType === 'application/yaml' ||
		mimeType === 'application/xml' ||
		mimeType === 'application/x-yaml'
	)
}

export type ViewMode = 'rendered' | 'source'

export function SourceView({ text }: { text: string }) {
	return (
		<pre className="rounded-md border border-border bg-muted p-4 text-xs font-mono whitespace-pre-wrap break-words overflow-x-auto text-foreground">
			{text}
		</pre>
	)
}

export function ViewToggle({
	mode,
	onChange,
}: { mode: ViewMode; onChange: (mode: ViewMode) => void }) {
	const { t } = useTranslation('fileview')
	const options: { value: ViewMode; label: string }[] = [
		{ value: 'rendered', label: t('body.rendered') },
		{ value: 'source', label: t('body.source') },
	]
	return (
		<ButtonGroup>
			{options.map((opt) => (
				<Button
					key={opt.value}
					type="button"
					variant={mode === opt.value ? 'secondary' : 'ghost'}
					size="sm"
					onClick={() => onChange(opt.value)}
				>
					{opt.label}
				</Button>
			))}
		</ButtonGroup>
	)
}

function HtmlPreview({ html, name }: { html: string; name: string }) {
	const { t } = useTranslation('fileview')
	// `srcdoc` + `sandbox` isolate the page: scripts may run inside the iframe
	// but cannot reach our origin's cookies, storage, or DOM. We deliberately
	// omit `allow-same-origin`, so fetch/XHR from the page sees a null origin
	// and same-origin checks against our app fail closed.
	//
	// `prepareMiniAppHtml` injects the platform CSP meta (agents' own CSP metas
	// are stripped first so only the platform policy holds, with `connect-src
	// 'none'` closing off fetch-class network egress from the frame) plus the
	// data-slot bootstrap that exposes window.__MASKIN_APP_DATA__ to the app.
	// Scripted self-navigation is a documented v1 residual; refresh metas are
	// stripped to remove the one silent, code-free navigation channel.
	//
	// The wrapper carries `resize` so the user gets a native CSS drag-handle
	// in the bottom-right corner that grows it both vertically and horizontally;
	// the iframe fills it. `overflow-hidden` is required for `resize` to take
	// effect on a block element. The `max-w` lets the user pull the preview
	// past the page's narrower container, up to roughly the viewport width.
	const srcDoc = useMemo(() => prepareMiniAppHtml(html), [html])
	return (
		<div className="resize overflow-hidden rounded-md border border-border bg-white [color-scheme:light] w-full h-[60vh] min-h-[20vh] max-h-[200vh] max-w-[calc(100vw-4rem)]">
			<iframe
				title={t('body.previewOf', { name })}
				srcDoc={srcDoc}
				sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
				className="w-full h-full block"
			/>
		</div>
	)
}

// Renders a PDF with the browser's own viewer. Browsers don't send our Bearer
// token on a plain URL, so the bytes come from the base64 content via a Blob URL
// rather than the API. The frame is deliberately unsandboxed (Chrome's PDF viewer
// won't load inside a sandboxed iframe), which is only safe because the Blob is
// built here with the exact type application/pdf and never carries HTML. The type
// is asserted again before the Blob is created so this path can't be reused for
// text/html or svg.
export function PdfPreview({
	file,
	className = 'h-[70vh] min-h-[20vh] rounded-md border border-border',
}: { file: FileDetail; className?: string }) {
	const { t } = useTranslation('fileview')
	const [url, setUrl] = useState<string | null>(null)
	useEffect(() => {
		if (!isPdf(file.mimeType)) return
		const b64 = file.encoding === 'base64' ? file.content : btoa(file.content)
		const blob = new Blob([base64ToBytes(b64).buffer as ArrayBuffer], { type: 'application/pdf' })
		const objectUrl = URL.createObjectURL(blob)
		setUrl(objectUrl)
		return () => {
			URL.revokeObjectURL(objectUrl)
			setUrl(null)
		}
	}, [file.content, file.encoding, file.mimeType])
	return (
		<div className="flex h-full w-full flex-col gap-3">
			<div className="flex justify-end">
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={!url}
					onClick={() => url && window.open(url, '_blank', 'noopener,noreferrer')}
				>
					<ExternalLink size={14} />
					{t('body.openInNewTab')}
				</Button>
			</div>
			{url && (
				<iframe
					title={t('body.previewOf', { name: file.name })}
					src={url}
					className={`w-full bg-card ${className}`}
				/>
			)}
		</div>
	)
}

function fileText(file: FileDetail): string {
	return file.encoding === 'utf8' ? file.content : decodeBase64Utf8(file.content)
}

export interface FileBodyProps {
	file: FileDetail
	onReviseWithAnnotations?: (json: AnnotationJson) => void
	isRevising?: boolean
}

export function FileBody({ file, onReviseWithAnnotations, isRevising = false }: FileBodyProps) {
	const { t } = useTranslation('fileview')
	const canWrite = useCanWrite()
	const [mode, setMode] = useState<ViewMode>('rendered')
	// Open straight into pin-visible mode when the file already has annotations,
	// so other humans see existing review comments without hunting for the toggle.
	// Viewers cannot place pins, so the overlay (which captures clicks) stays closed for them.
	const [annotateMode, setAnnotateMode] = useState(canWrite && (file.annotations?.length ?? 0) > 0)
	const [annotations, setAnnotations] = useState<Annotation[]>(() =>
		hydrateAnnotations(file.annotations),
	)

	// Mini-apps ship metric: fire a scoped file-view event once per open of a
	// hosted .html file. HTML-only (mini-apps are html), and the ref guard makes
	// it exactly-once per file id — window-focus refetches and StrictMode double
	// effects re-render with the same file object but must not re-fire.
	const emittedViewFor = useRef<FileDetail['id'] | null>(null)
	useEffect(() => {
		if (!isHtml(file.mimeType)) return
		if (emittedViewFor.current === file.id) return
		emittedViewFor.current = file.id
		trackMiniAppFileViewed({
			entity_id: file.id,
			entity_type: 'file',
		})
		// A deck is a briefing too. Same once-per-open guard as above.
		const variant = resolveViewerVariant({
			filename: file.name,
			html: fileText(file),
			override: null,
		})
		if (variant === 'deck') {
			trackBriefingViewed({ entity_id: file.id, entity_type: 'file', kind: 'deck' })
		}
	}, [file])

	// Persist annotations to the file so other humans and agents see them. The
	// overlay only exists for HTML files, so auto-save is gated to that case.
	// Debounced + dedup'd by useAutoSave, including the async selector/bounds
	// resolution that lands after a pin is placed.
	const updateFile = useUpdateFile(file.workspaceId)
	const { showSaved } = useAutoSave<FileAnnotation[]>({
		isActive: isHtml(file.mimeType) && canWrite,
		isValid: true,
		buildPayload: useCallback(() => annotations, [annotations]),
		onSave: useCallback(
			(payload: FileAnnotation[]) =>
				updateFile.mutate({ id: file.id, data: { annotations: payload } }),
			[updateFile, file.id],
		),
	})

	const handleCopyAnnotations = useCallback(() => {
		navigator.clipboard.writeText(JSON.stringify(compileAnnotations(annotations), null, 2))
	}, [annotations])

	const handleReviseWithAnnotations = useCallback(() => {
		onReviseWithAnnotations?.(compileAnnotations(annotations))
	}, [annotations, onReviseWithAnnotations])

	if (isMarkdown(file.mimeType)) {
		const text = fileText(file)
		return (
			<div className="space-y-3">
				<div className="flex justify-end">
					<ViewToggle mode={mode} onChange={setMode} />
				</div>
				{mode === 'rendered' ? <MarkdownContent content={text} /> : <SourceView text={text} />}
			</div>
		)
	}

	if (isHtml(file.mimeType)) {
		const text = fileText(file)
		return (
			<div className="space-y-3">
				<div className="flex items-center justify-end gap-2">
					{showSaved && (
						<span className="flex items-center gap-1 text-xs text-muted-foreground mr-auto">
							<Check size={14} /> {t('body.saved')}
						</span>
					)}
					{annotations.length > 0 && (
						<>
							{onReviseWithAnnotations && (
								<ViewerTooltip>
									<Button
										type="button"
										variant="ghost"
										size="sm"
										onClick={handleReviseWithAnnotations}
										disabled={isRevising || !canWrite}
									>
										<Bot size={14} />
										{isRevising ? t('body.starting') : t('body.reviseWithAnnotations')}
									</Button>
								</ViewerTooltip>
							)}
							<Button type="button" variant="ghost" size="sm" onClick={handleCopyAnnotations}>
								<Clipboard size={14} />
								{t('body.copyAnnotationJson')}
							</Button>
						</>
					)}
					{mode === 'rendered' && (
						<ViewerTooltip>
							<Button
								type="button"
								variant={annotateMode ? 'secondary' : 'ghost'}
								size="sm"
								onClick={() => setAnnotateMode((v) => !v)}
								disabled={!canWrite}
							>
								<Pin size={14} />
								{annotateMode
									? t('body.exitAnnotate')
									: annotations.length > 0
										? t('body.annotateCount', { count: annotations.length })
										: t('body.annotate')}
							</Button>
						</ViewerTooltip>
					)}
					<ViewToggle
						mode={mode}
						onChange={(m) => {
							setMode(m)
							setAnnotateMode(false)
						}}
					/>
				</div>
				{mode === 'rendered' ? (
					annotateMode ? (
						<AnnotationOverlay
							html={text}
							name={file.name}
							annotations={annotations}
							onAnnotationsChange={setAnnotations}
						/>
					) : (
						<HtmlPreview html={text} name={file.name} />
					)
				) : (
					<SourceView text={text} />
				)}
			</div>
		)
	}

	if (isInlineImage(file.mimeType)) {
		// Browsers don't send our Bearer token on <img src>, so use a data URI
		// from the base64 content. Images always come back with encoding='base64'
		// since they aren't text-MIME types — but guard anyway in case the
		// server ever returns utf8 for a binary type.
		const b64 = file.encoding === 'base64' ? file.content : btoa(file.content)
		const src = `data:${file.mimeType};base64,${b64}`
		return (
			<div className="rounded-md border border-border bg-muted p-4">
				<img src={src} alt={file.name} className="max-w-full h-auto rounded" />
			</div>
		)
	}

	if (isPlainText(file.mimeType)) {
		// Preformatted text only — JS/SVG bytes are visible to the reader but
		// cannot execute in our origin because we never set innerHTML.
		return <SourceView text={fileText(file)} />
	}

	if (isPdf(file.mimeType)) return <PdfPreview file={file} />

	return (
		<EmptyState
			title={t('body.noPreviewTitle')}
			description={t('body.noPreviewDescription', { type: file.mimeType })}
		/>
	)
}
