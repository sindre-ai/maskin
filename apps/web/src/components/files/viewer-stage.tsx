import { EmptyState } from '@/components/shared/empty-state'
import { MarkdownContent } from '@/components/shared/markdown-content'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useOmittedFileBytes } from '@/hooks/use-omitted-file-bytes'
import {
	type FileViewerZoomMode,
	trackBriefingViewed,
	trackFileViewerPageNavigated,
	trackFileViewerZoomUsed,
	trackMiniAppFileViewed,
} from '@/lib/analytics'
import { type FileDetail, api } from '@/lib/api'
import { cn } from '@/lib/cn'
import {
	DESIGN_CHANGE_MESSAGE,
	DESIGN_CLEARED_MESSAGE,
	DESIGN_CLEAR_MESSAGE,
	DESIGN_COMMENT_MESSAGE,
	DESIGN_DUPLICATE_MESSAGE,
	DESIGN_EDIT_MESSAGE,
	DESIGN_GOTO_MESSAGE,
	DESIGN_LOCATED_MESSAGE,
	DESIGN_MODE_MESSAGE,
	DESIGN_PAGE_MESSAGE,
	DESIGN_PARENT_MESSAGE,
	DESIGN_READY_MESSAGE,
	DESIGN_REMOVE_MESSAGE,
	DESIGN_REVERT_MESSAGE,
	DESIGN_SCREENS_MESSAGE,
	DESIGN_SELECT_MESSAGE,
	DESIGN_SET_MESSAGE,
	DESIGN_UNDO_MESSAGE,
	type DesignChangeKind,
	type DesignLocated,
	type DesignPage,
	type DesignSelection,
	type DesignTarget,
	readDesignChange,
	readDesignLocated,
	readDesignPage,
	readDesignScreens,
	readDesignSelection,
} from '@/lib/design-mode'
import { base64ToBytes, decodeBase64Utf8, downloadFile, formatSize } from '@/lib/file-utils'
import i18n from '@/lib/i18n'
import { handleBridgeMessage } from '@/lib/loop-view-bridge'
import {
	ISOLATION_LOAD_MESSAGE,
	VIEWER_DOC_SIZE_MESSAGE,
	VIEWER_GOTO_PAGE_MESSAGE,
	VIEWER_PAGE_MESSAGE,
	VIEWER_WHEEL_MESSAGE,
	prepareIsolatedViewHtml,
	prepareViewerHtml,
	readViewSources,
} from '@/lib/mini-app'
import type { ListSourceEntry } from '@/lib/view-lists'
import {
	FIT_TOLERANCE,
	type Size,
	ZOOM_MAX,
	ZOOM_MIN,
	clampZoom,
	computeFitWidth,
	docToStage,
	settleFit,
	settleSize,
	stageToDoc,
	zoomAt,
	zoomStep,
} from '@/lib/viewer-coord-math'
import {
	MOCKUP_VIEWPORT_PRESETS,
	type MockupViewportPreset,
	type ViewerVariantOverride,
	resolveViewerVariant,
} from '@/lib/viewer-detect'
import { useNavigate } from '@tanstack/react-router'
import {
	AlertTriangle,
	ChevronLeft,
	ChevronRight,
	Code,
	Copy,
	CornerLeftUp,
	Download,
	Maximize2,
	MessageSquarePlus,
	Minus,
	Pencil,
	Plus,
	Trash2,
} from 'lucide-react'
import {
	type MutableRefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { EditableMarkdownStage, useEditableMarkdown } from './editable-markdown-stage'
import {
	MediaPlayer,
	PdfPreview,
	isAudio,
	isHtml,
	isInlineImage,
	isMarkdown,
	isPdf,
	isPlainText,
} from './file-body'
import { ThumbnailRail } from './thumbnail-rail'
import { ViewRefreshBar, useViewRefresh } from './view-refresh'

const NO_LISTS: ReadonlyMap<string, ListSourceEntry> = new Map()

// 8 seconds is the spec's `iframe-blocked` timeout: the sandboxed frame that
// never posts a doc-size message (agent CSP that blocks the reporter, empty
// document, malformed HTML) falls back to the empty-state tile so the user
// isn't left staring at a blank grey stage forever.
const IFRAME_BLOCKED_TIMEOUT_MS = 8000

// Two-decimal rounding for the zoom-level property on `file_viewer_zoom_used`.
// The observability spec keys off zoom_level as a float, but the pinch/wheel
// path can emit dozens of events per second and 12 significant figures is
// pointless noise for the metric.
function roundZoom(k: number): number {
	return Math.round(k * 100) / 100
}

// Rendered marker for a pinned comment or draft on the stage. The route (which
// owns the review data) hands these to the stage so the stage can position them
// counter-scaled above the iframe using the same coord model pins were saved in
// — 0-1 doc fractions. See viewer-coord-math.ts §docToStage / §stageToDoc.
export interface StagePin {
	id: string
	page: number | null
	// Design mode: the mockup page the pin was made on. A pin with one shows only while that page
	// is on screen. Absent for pins made outside design mode.
	pageId?: string | null
	positionDoc: { x: number; y: number }
	kind: 'saved' | 'draft'
	label?: string
}

interface ViewerStageProps {
	file: FileDetail
	// Per-file overrides supplied by the file-detail route. `null` on the override
	// means "no manual override, use auto detection" (see viewer-detect.ts). The
	// preset applies only when the resolved variant is `mockup`.
	variantOverride?: ViewerVariantOverride
	mockupPreset?: MockupViewportPreset
	// Pin-placement surface (Slice 3). When `annotateMode` is true, the stage
	// turns clicks over the scaled document into an onPinPlace call carrying
	// the click position in normalized doc space and the currently-visible page
	// (null for unpaged docs). `pins` renders any already-placed pins on top of
	// the iframe, counter-scaled so they stay 24px regardless of zoom.
	annotateMode?: boolean
	pins?: StagePin[]
	onPinPlace?: (position: { x: number; y: number }, page: number | null) => void
	// Kept at the slide on screen (zero-based) so a host outside the stage can export it.
	pageRef?: MutableRefObject<number>
	// Design mode (plain HTML only). `designEnabled` loads the element picker
	// and page reporter into the frame; `designMode` turns picking on. A click then selects a
	// whole element and Comment hands it to onElementComment, in normalized doc space.
	designEnabled?: boolean
	designMode?: boolean
	onElementComment?: (element: ElementMark) => void
	onDesignPage?: (page: DesignPage) => void
	// A text edit, removal or duplicate made in the frame. Undo is asked for by id (the toast) or
	// for the latest change (Ctrl or Cmd Z); the host owns the list, so it answers both through
	// designApiRef.revert.
	onElementChange?: (change: ElementChange) => void
	onDesignStepBack?: () => void
	onDesignRevert?: (id: string) => void
	designApiRef?: MutableRefObject<DesignFrameApi | null>
	// A key pressed inside the frame asks for the other mode (R, B or Esc).
	onDesignMode?: (mode: 'browse' | 'review') => void
	// A pin was clicked: the viewer opens its comment.
	onPinOpen?: (id: string) => void
	// The mockup's [data-screen] ids, and the answer to a goTo request.
	onDesignScreens?: (ids: string[]) => void
	onDesignLocated?: (result: DesignLocated) => void
}

/** What the host can ask of the frame: put one change back, or show one saved item. */
export interface DesignFrameApi {
	revert: (id: string) => void
	// Switch the mockup to the page the item was made on and outline its element. The answer
	// comes back through onDesignLocated.
	goTo: (target: DesignTarget) => void
}

/** An element picked in design mode, ready to become a comment. */
export interface ElementMark {
	path: string
	text: string
	bounds: { x: number; y: number; w: number; h: number }
	positionDoc: { x: number; y: number }
	page: DesignPage
}

/** A change made in the frame, in the same normalized space as a mark. */
export interface ElementChange extends ElementMark {
	id: string
	kind: DesignChangeKind
	oldText: string
	newText: string
	tag: string
}

/**
 * The file viewer. A file above 10 MB arrives without its content, so the bytes are streamed in
 * first; until they land the stage shows a spinner, and if they cannot be read it falls back to
 * the "preview not available" state.
 */
export function ViewerStage(props: ViewerStageProps) {
	const loaded = useOmittedFileBytes(props.file)
	if (loaded.status === 'loading')
		return (
			<StageFrame>
				<div className="flex h-full w-full items-center justify-center">
					<Spinner />
				</div>
			</StageFrame>
		)
	if (loaded.status === 'unavailable') return <PreviewUnavailableStage file={props.file} />
	return <ViewerStageBody {...props} file={loaded.file} />
}

function ViewerStageBody({
	file,
	variantOverride = null,
	mockupPreset = 'desktop',
	annotateMode = false,
	pins,
	onPinPlace,
	pageRef,
	designEnabled = false,
	designMode = false,
	onElementComment,
	onDesignPage,
	onElementChange,
	onDesignStepBack,
	onDesignRevert,
	designApiRef,
	onDesignMode,
	onPinOpen,
	onDesignScreens,
	onDesignLocated,
}: ViewerStageProps) {
	const editableMarkdown = useEditableMarkdown(file)
	// Large files arrive without bytes: only media with a storage URL can be shown.
	if (file.mimeType.startsWith('video/') || file.mimeType.startsWith('audio/'))
		return <MediaViewerStage file={file} />
	if (file.contentOmitted && !(isInlineImage(file.mimeType) && file.downloadUrl))
		return <PreviewUnavailableStage file={file} />
	if (isHtml(file.mimeType))
		return (
			<HtmlViewerStage
				file={file}
				variantOverride={variantOverride}
				mockupPreset={mockupPreset}
				annotateMode={annotateMode}
				pins={pins}
				onPinPlace={onPinPlace}
				pageRef={pageRef}
				designEnabled={designEnabled}
				designMode={designMode}
				onElementComment={onElementComment}
				onDesignPage={onDesignPage}
				onElementChange={onElementChange}
				onDesignStepBack={onDesignStepBack}
				onDesignRevert={onDesignRevert}
				designApiRef={designApiRef}
				onDesignMode={onDesignMode}
				onPinOpen={onPinOpen}
				onDesignScreens={onDesignScreens}
				onDesignLocated={onDesignLocated}
			/>
		)
	if (editableMarkdown)
		return (
			<StageFrame>
				<EditableMarkdownStage file={file} />
			</StageFrame>
		)
	if (isMarkdown(file.mimeType)) return <MarkdownViewerStage file={file} />
	if (isInlineImage(file.mimeType)) return <ImageViewerStage file={file} />
	if (isPlainText(file.mimeType)) return <TextViewerStage file={file} />
	if (isPdf(file.mimeType))
		return (
			<StageFrame>
				<div className="flex h-full w-full p-4">
					<PdfPreview file={file} className="min-h-0 flex-1 rounded-md border border-border" />
				</div>
			</StageFrame>
		)
	return <PreviewUnavailableStage file={file} />
}

function PreviewUnavailableStage({ file }: { file: FileDetail }) {
	const { t } = useTranslation('fileview')
	// A file too large to inline arrives without its bytes: say what it is and offer the download.
	if (file.contentOmitted) {
		return (
			<StageFrame>
				<div className="flex h-full w-full items-center justify-center p-8">
					<div className="flex max-w-md flex-col items-center gap-3 text-center">
						<h2 className="break-all text-sm font-semibold text-foreground">{file.name}</h2>
						<p className="text-sm font-medium text-foreground">{t('stage.noPreviewTitle')}</p>
						<p className="text-xs text-muted-foreground">
							{t('stage.tooLargeToPreview', { size: formatSize(file.sizeBytes) })}
						</p>
						<Button type="button" variant="default" size="sm" onClick={() => downloadFile(file)}>
							<Download size={14} />
							{t('stage.download')}
						</Button>
					</div>
				</div>
			</StageFrame>
		)
	}
	return (
		<StageFrame>
			<div className="flex h-full w-full items-center justify-center p-8">
				<EmptyState
					title={t('stage.noPreviewTitle')}
					description={t('stage.noPreviewDescription', { type: file.mimeType })}
				/>
			</div>
		</StageFrame>
	)
}

function MediaViewerStage({ file }: { file: FileDetail }) {
	return (
		<StageFrame>
			<div className="flex h-full w-full items-center justify-center overflow-auto p-0 md:p-6">
				{/* A flex-centred media element otherwise collapses: w-full gives it a real width on
				    mobile. On desktop a video sizes itself (md:w-auto), but an audio element has no
				    intrinsic size here and shrinks to 0, so it gets a fixed readable width instead. */}
				<MediaPlayer
					file={file}
					className={
						isAudio(file.mimeType) ? 'w-full max-w-xl' : 'max-h-full w-full max-w-full md:w-auto'
					}
				/>
			</div>
		</StageFrame>
	)
}

function StageFrame({ children }: { children: React.ReactNode }) {
	// Every mode renders inside this bg-muted stage so the full-bleed shell
	// reads consistently regardless of file type — the wrapper is what makes
	// dropping `max-w-3xl mx-auto` from the route body coherent.
	return <div className="relative flex h-full w-full flex-1 bg-muted">{children}</div>
}

function fileText(file: FileDetail): string {
	return file.encoding === 'utf8' ? file.content : decodeBase64Utf8(file.content)
}

function MarkdownViewerStage({ file }: { file: FileDetail }) {
	return (
		<StageFrame>
			<div className="h-full w-full overflow-auto">
				<div className="mx-auto max-w-3xl px-6 py-8">
					<MarkdownContent content={fileText(file)} />
				</div>
			</div>
		</StageFrame>
	)
}

function TextViewerStage({ file }: { file: FileDetail }) {
	return (
		<StageFrame>
			<div className="h-full w-full overflow-auto">
				<div className="mx-auto max-w-4xl px-6 py-8">
					<pre className="rounded-md border border-border bg-card p-4 text-xs font-mono whitespace-pre-wrap break-words text-foreground">
						{fileText(file)}
					</pre>
				</div>
			</div>
		</StageFrame>
	)
}

function ImageViewerStage({ file }: { file: FileDetail }) {
	const src = useMemo(() => {
		// A large image streams from storage instead of being decoded from inline bytes.
		if (file.downloadUrl) return file.downloadUrl
		if (file.encoding === 'base64') return `data:${file.mimeType};base64,${file.content}`
		return URL.createObjectURL(
			new Blob([base64ToBytes(btoa(file.content)).buffer as ArrayBuffer], {
				type: file.mimeType,
			}),
		)
	}, [file.content, file.encoding, file.mimeType, file.downloadUrl])
	return (
		<StageFrame>
			{/* Fit to width: the image never exceeds the pane width and is never enlarged past
			    its real size; a tall image scrolls down. m-auto centres a short one. */}
			<div className="flex h-full w-full overflow-y-auto overflow-x-hidden p-6">
				<img src={src} alt={file.name} className="m-auto h-auto max-w-full" />
			</div>
		</StageFrame>
	)
}

function HtmlViewerStage({
	file,
	variantOverride,
	mockupPreset,
	annotateMode = false,
	pins,
	onPinPlace,
	pageRef,
	designEnabled = false,
	designMode = false,
	onElementComment,
	onDesignPage,
	onElementChange,
	onDesignStepBack,
	onDesignRevert,
	designApiRef,
	onDesignMode,
	onPinOpen,
	onDesignScreens,
	onDesignLocated,
}: {
	file: FileDetail
	variantOverride: ViewerVariantOverride
	mockupPreset: MockupViewportPreset
	annotateMode?: boolean
	pins?: StagePin[]
	onPinPlace?: (position: { x: number; y: number }, page: number | null) => void
	pageRef?: MutableRefObject<number>
	designEnabled?: boolean
	designMode?: boolean
	onElementComment?: (element: ElementMark) => void
	onDesignPage?: (page: DesignPage) => void
	onElementChange?: (change: ElementChange) => void
	onDesignStepBack?: () => void
	onDesignRevert?: (id: string) => void
	designApiRef?: MutableRefObject<DesignFrameApi | null>
	onDesignMode?: (mode: 'browse' | 'review') => void
	onPinOpen?: (id: string) => void
	onDesignScreens?: (ids: string[]) => void
	onDesignLocated?: (result: DesignLocated) => void
}) {
	const { t } = useTranslation('fileview')
	const navigate = useNavigate()
	const html = useMemo(() => fileText(file), [file])
	// Variant resolution (viewer-detect.ts) decides which render path applies:
	// `deck` gets a paging controller; `mockup` renders in a preset-sized frame
	// (Slice 2c); every other variant keeps the plain document path.
	const variant = useMemo(
		() => resolveViewerVariant({ filename: file.name, html, override: variantOverride }),
		[file.name, html, variantOverride],
	)
	const isPaged = variant === 'deck'
	const isMockup = variant === 'mockup'
	// Ship metrics: fire the file-view events once per open of an HTML file. The ref guard
	// keeps it exactly once per file id, so refetches and StrictMode's double effect (same
	// file id, new object) do not re-fire. A deck is a briefing too.
	const emittedViewFor = useRef<FileDetail['id'] | null>(null)
	useEffect(() => {
		if (emittedViewFor.current === file.id) return
		emittedViewFor.current = file.id
		trackMiniAppFileViewed({ entity_id: file.id, entity_type: 'file' })
		if (variant === 'deck') {
			trackBriefingViewed({ entity_id: file.id, entity_type: 'file', kind: 'deck' })
		}
	}, [file.id, variant])
	// Living views: a file that names lists in its maskin-sources
	// block is shown through the data bridge, on the isolation frame (the same document the
	// loop page builds), with a Refresh button above it. A deck keeps the paged document, so
	// it never gets the bridge.
	const viewSources = useMemo(() => readViewSources(html), [html])
	const lists = viewSources?.ok ? viewSources.lists : NO_LISTS
	const showRefreshBar = lists.size > 0
	const bridged = showRefreshBar && !isPaged
	const refresh = useViewRefresh(file.workspaceId, file.id, lists)
	// The element picker needs the plain document: a deck shows one slide at a time and a bridged
	// view runs in a second frame, so neither gets it.
	const designOn = designEnabled && !isPaged && !bridged
	const srcDoc = useMemo(
		() =>
			bridged
				? prepareIsolatedViewHtml(html, { forwardWheel: true })
				: prepareViewerHtml(html, { paged: isPaged, design: designOn }),
		[html, isPaged, bridged, designOn],
	)

	const viewportRef = useRef<HTMLDivElement>(null)
	const iframeRef = useRef<HTMLIFrameElement>(null)
	// A bridged view runs one frame inside the iframe we render, so its size and wheel
	// messages come from that inner window rather than from the iframe itself.
	const bridgedRef = useRef(bridged)
	bridgedRef.current = bridged

	// Natural document size reported by the injected doc-size reporter (see
	// prepareViewerHtml in mini-app.ts). `null` = not yet reported, so the
	// stage sits in the loading-into-fit state and can't compute k yet.
	const [docSize, setDocSize] = useState<Size | null>(null)
	// For a paged doc the doc-size reporter's numbers come from
	// documentElement — meaningless when one slide is on screen. The paging
	// controller instead reports the ACTIVE slide's box (VIEWER_PAGE_MESSAGE),
	// and that is what fit k is derived from. `null` for non-paged docs.
	const [page, setPage] = useState<{ index: number; total: number } | null>(null)
	const [pageSize, setPageSize] = useState<Size | null>(null)
	if (pageRef) pageRef.current = page?.index ?? 0
	const [viewportSize, setViewportSize] = useState<Size | null>(null)
	const [zoom, setZoom] = useState<number>(ZOOM_MIN)
	// Whether the current `zoom` was chosen automatically (fit) or by the user.
	// Auto-fits recompute when the viewport resizes; a manual zoom sticks.
	const zoomIsAutoFitRef = useRef(true)
	// The 8s iframe-blocked timeout fires when no doc-size message has arrived
	// (agent HTML blocked the reporter, empty doc, malformed markup). `blocked`
	// short-circuits to the fallback tile.
	const [blocked, setBlocked] = useState(false)

	// Design mode: the element picked in the frame, and the mockup page on screen. The frame
	// script reports both by postMessage (see lib/design-mode.ts); the viewer draws the toolbar.
	const [selection, setSelection] = useState<DesignSelection | null>(null)
	const [designPage, setDesignPage] = useState<DesignPage | null>(null)
	const selectionRef = useRef<DesignSelection | null>(null)
	selectionRef.current = selection
	const designModeRef = useRef(designMode)
	designModeRef.current = designMode
	const markSourceRef = useRef<Size | null>(null)
	markSourceRef.current = pageSize ?? docSize
	const onElementCommentRef = useRef(onElementComment)
	onElementCommentRef.current = onElementComment
	const onDesignPageRef = useRef(onDesignPage)
	onDesignPageRef.current = onDesignPage
	const onElementChangeRef = useRef(onElementChange)
	onElementChangeRef.current = onElementChange
	const onDesignStepBackRef = useRef(onDesignStepBack)
	onDesignStepBackRef.current = onDesignStepBack
	const onDesignRevertRef = useRef(onDesignRevert)
	onDesignRevertRef.current = onDesignRevert
	const onDesignScreensRef = useRef(onDesignScreens)
	onDesignScreensRef.current = onDesignScreens
	const onDesignLocatedRef = useRef(onDesignLocated)
	onDesignLocatedRef.current = onDesignLocated
	const onDesignModeRef = useRef(onDesignMode)
	onDesignModeRef.current = onDesignMode
	// The toast after a delete: Undo for 5 seconds, then it goes. `restored` swaps the words
	// for a short confirmation.
	const [toast, setToast] = useState<{ id: string; label: string; restored: boolean } | null>(null)

	const postToFrame = useCallback((message: Record<string, unknown>) => {
		iframeRef.current?.contentWindow?.postMessage(message, '*')
	}, [])

	// Turn the element picker in the frame on or off with the mode.
	useEffect(() => {
		if (!designOn) return
		postToFrame({ type: DESIGN_SET_MESSAGE, on: designMode })
		if (!designMode) setSelection(null)
	}, [designOn, designMode, postToFrame])

	// Hand the selected element to the route as a comment, in normalized doc space like a pin.
	const commentOnSelection = useCallback(() => {
		const sel = selectionRef.current
		const source = markSourceRef.current
		const done = onElementCommentRef.current
		if (!sel || !source || !done) return
		const b = sel.bounds
		const clamp = (n: number) => Math.min(1, Math.max(0, n))
		done({
			path: sel.path,
			text: sel.text,
			bounds: { x: b.x / source.w, y: b.y / source.h, w: b.w / source.w, h: b.h / source.h },
			positionDoc: { x: clamp((b.x + b.w / 2) / source.w), y: clamp((b.y + b.h / 2) / source.h) },
			page: sel.page,
		})
		setSelection(null)
		postToFrame({ type: DESIGN_CLEAR_MESSAGE })
	}, [postToFrame])
	const selectParent = useCallback(
		() => postToFrame({ type: DESIGN_PARENT_MESSAGE }),
		[postToFrame],
	)
	const editSelection = useCallback(() => postToFrame({ type: DESIGN_EDIT_MESSAGE }), [postToFrame])
	const removeSelection = useCallback(
		() => postToFrame({ type: DESIGN_REMOVE_MESSAGE }),
		[postToFrame],
	)
	const duplicateSelection = useCallback(
		() => postToFrame({ type: DESIGN_DUPLICATE_MESSAGE }),
		[postToFrame],
	)

	// The host reverts a change through the frame: Discard in the panel, Undo, Ctrl or Cmd Z.
	useEffect(() => {
		if (!designApiRef) return
		designApiRef.current = {
			revert: (id) => postToFrame({ type: DESIGN_REVERT_MESSAGE, id }),
			goTo: (target) => postToFrame({ type: DESIGN_GOTO_MESSAGE, ...target }),
		}
		return () => {
			designApiRef.current = null
		}
	}, [designApiRef, postToFrame])

	// Toast lifetime: 5 seconds to undo a delete; a short note after it was undone.
	useEffect(() => {
		if (!toast) return
		const timer = window.setTimeout(() => setToast(null), toast.restored ? 1500 : 5000)
		return () => window.clearTimeout(timer)
	}, [toast])
	const toastRef = useRef(toast)
	toastRef.current = toast
	const undoToast = useCallback(() => {
		const t = toastRef.current
		if (!t || t.restored) return
		onDesignRevertRef.current?.(t.id)
		setToast({ ...t, restored: true })
	}, [])

	// Same source-window check as the other frame listeners: only our own iframe may speak here.
	useEffect(() => {
		if (!designOn) return
		function onMessage(event: MessageEvent) {
			const iframe = iframeRef.current
			if (!iframe || event.source !== iframe.contentWindow) return
			const data = event.data as Record<string, unknown> | null
			if (!data || typeof data.type !== 'string') return
			if (data.type === DESIGN_READY_MESSAGE) {
				iframe.contentWindow?.postMessage(
					{ type: DESIGN_SET_MESSAGE, on: designModeRef.current },
					'*',
				)
			} else if (data.type === DESIGN_PAGE_MESSAGE) {
				const page = readDesignPage(data.page)
				setDesignPage(page)
				onDesignPageRef.current?.(page)
				setSelection(null)
			} else if (data.type === DESIGN_SCREENS_MESSAGE) {
				onDesignScreensRef.current?.(readDesignScreens(data))
			} else if (data.type === DESIGN_LOCATED_MESSAGE) {
				const located = readDesignLocated(data)
				if (located) onDesignLocatedRef.current?.(located)
			} else if (data.type === DESIGN_MODE_MESSAGE) {
				if (data.mode === 'browse' || data.mode === 'review') onDesignModeRef.current?.(data.mode)
			} else if (data.type === DESIGN_SELECT_MESSAGE) {
				setSelection(readDesignSelection(data))
			} else if (data.type === DESIGN_CLEARED_MESSAGE) {
				setSelection(null)
			} else if (data.type === DESIGN_COMMENT_MESSAGE) {
				commentOnSelection()
			} else if (data.type === DESIGN_UNDO_MESSAGE) {
				onDesignStepBackRef.current?.()
			} else if (data.type === DESIGN_CHANGE_MESSAGE) {
				const change = readDesignChange(data)
				const source = markSourceRef.current
				const done = onElementChangeRef.current
				if (!change || !source || !done) return
				const b = change.bounds
				const clamp = (n: number) => Math.min(1, Math.max(0, n))
				done({
					id: change.id,
					kind: change.kind,
					path: change.path,
					text: change.text,
					oldText: change.oldText,
					newText: change.newText,
					tag: change.tag,
					bounds: { x: b.x / source.w, y: b.y / source.h, w: b.w / source.w, h: b.h / source.h },
					positionDoc: {
						x: clamp((b.x + b.w / 2) / source.w),
						y: clamp((b.y + b.h / 2) / source.h),
					},
					page: change.page,
				})
				setSelection(null)
				if (change.kind === 'remove') {
					const what = change.text ? `"${change.text.slice(0, 40)}"` : `<${change.tag}>`
					setToast({
						id: change.id,
						label: i18n.t('stage.deleted', { ns: 'fileview', what }),
						restored: false,
					})
				}
			}
		}
		window.addEventListener('message', onMessage)
		return () => window.removeEventListener('message', onMessage)
	}, [designOn, commentOnSelection])

	// Ctrl or Cmd Z also has to work right after a toolbar click. Delete and Select parent remove
	// or replace the button that had focus, so focus falls to the page body, outside the stage,
	// and the stage's own key handler never hears it. Listen on the document too, but leave text
	// fields alone so Ctrl or Cmd Z still undoes typing there. The stage handler already stops
	// the event when focus is inside it, so a change is never stepped back twice.
	useEffect(() => {
		if (!designOn || !designMode) return
		const onDocKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented) return
			if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return
			if (event.key !== 'z' && event.key !== 'Z') return
			const t = event.target as HTMLElement | null
			if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return
			if (t?.isContentEditable) return
			event.preventDefault()
			onDesignStepBackRef.current?.()
		}
		document.addEventListener('keydown', onDocKeyDown)
		return () => document.removeEventListener('keydown', onDocKeyDown)
	}, [designOn, designMode])

	// Esc lets go of the picked element first, then leaves Review. Select parent and Delete remove
	// or replace the button that had focus, so focus can fall outside the stage, whose own handler
	// then never hears the key and the page would leave Review at once. Listen on the document
	// too, but leave text fields alone so Esc still means what it does there.
	useEffect(() => {
		if (!designOn || !selection) return
		const onDocKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.key !== 'Escape') return
			const t = event.target as HTMLElement | null
			if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return
			if (t?.isContentEditable) return
			event.preventDefault()
			event.stopPropagation()
			setSelection(null)
			postToFrame({ type: DESIGN_CLEAR_MESSAGE })
		}
		document.addEventListener('keydown', onDocKeyDown)
		return () => document.removeEventListener('keydown', onDocKeyDown)
	}, [designOn, selection, postToFrame])

	// Track the viewport size so computeFitWidth re-derives k on window resize / a
	// sidebar toggle that changes the stage width. ResizeObserver is the
	// invariant-preserving choice — window resize alone misses layout shifts
	// upstream of the viewport.
	useLayoutEffect(() => {
		const el = viewportRef.current
		if (!el) return
		const update = () => {
			setViewportSize((prev) => settleSize(prev, { w: el.clientWidth, h: el.clientHeight }))
		}
		update()
		const observer = new ResizeObserver(update)
		observer.observe(el)
		return () => observer.disconnect()
	}, [])

	// Listen for the sandbox reporter's posts: doc-size on load + resize, and
	// forwarded wheel events (see VIEWER_WHEEL_MESSAGE in mini-app.ts for why
	// forwarding is required at all). The frame has null origin so origin-based
	// filtering isn't possible; source-window comparison against our own iframe
	// ref is the invariant that keeps a hostile ad frame or browser extension
	// from feeding fake payloads into the zoom/scroll path.
	useEffect(() => {
		function onMessage(event: MessageEvent) {
			const iframe = iframeRef.current
			if (!iframe) return
			const viewFrame = bridgedRef.current ? iframe.contentWindow?.frames[0] : undefined
			if (event.source !== iframe.contentWindow && (!viewFrame || event.source !== viewFrame))
				return
			const data = event.data as {
				type?: string
				w?: number
				h?: number
				index?: number
				total?: number
				deltaX?: number
				deltaY?: number
				ctrlKey?: boolean
				docX?: number
				docY?: number
			} | null
			if (!data) return
			if (data.type === VIEWER_DOC_SIZE_MESSAGE) {
				const w = typeof data.w === 'number' ? data.w : 0
				const h = typeof data.h === 'number' ? data.h : 0
				if (w <= 0 || h <= 0) return
				setDocSize((prev) => settleSize(prev, { w, h }))
				return
			}
			if (data.type === VIEWER_PAGE_MESSAGE) {
				const total = typeof data.total === 'number' ? data.total : 0
				const index = typeof data.index === 'number' ? data.index : 0
				if (total <= 0) return
				setPage({ index: Math.max(0, index), total })
				const w = typeof data.w === 'number' ? data.w : 0
				const h = typeof data.h === 'number' ? data.h : 0
				if (w > 0 && h > 0) setPageSize((prev) => settleSize(prev, { w, h }))
				return
			}
			if (data.type === VIEWER_WHEEL_MESSAGE) {
				wheelFromFrameRef.current({
					deltaX: typeof data.deltaX === 'number' ? data.deltaX : 0,
					deltaY: typeof data.deltaY === 'number' ? data.deltaY : 0,
					ctrlKey: !!data.ctrlKey,
					docX: typeof data.docX === 'number' ? data.docX : 0,
					docY: typeof data.docY === 'number' ? data.docY : 0,
				})
			}
		}
		window.addEventListener('message', onMessage)
		return () => window.removeEventListener('message', onMessage)
	}, [])

	// The data bridge host for a living view (see loop-view-bridge.ts for what it will and
	// will not answer). The viewer answers count sources as the loop page does, and list
	// sources only from the rows the Refresh button fetched: it never fetches on a frame's
	// request, on open or on a timer. A view that loads a second time has navigated itself
	// away; that is a tripwire, not protection (see the header of mini-app.ts), so the stage
	// stops answering it and shows the blocked tile.
	const viewLoadsRef = useRef(0)
	const viewBlockedRef = useRef(false)
	const answerList = refresh.answer
	// A layout effect, so the count is reset before the new frame can report its first load.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new document or a replaced frame starts with no loads
	useLayoutEffect(() => {
		viewLoadsRef.current = 0
		viewBlockedRef.current = false
	}, [srcDoc, refresh.generation])
	useEffect(() => {
		if (!bridged || !viewSources?.ok) return
		const { sources, lists: declaredLists } = viewSources
		const viewWindow = () => iframeRef.current?.contentWindow?.frames[0] ?? null
		function onMessage(event: MessageEvent) {
			const iframe = iframeRef.current
			if (
				iframe &&
				event.source === iframe.contentWindow &&
				(event.data as { type?: unknown } | null)?.type === ISOLATION_LOAD_MESSAGE
			) {
				viewLoadsRef.current += 1
				if (viewLoadsRef.current > 1) {
					viewBlockedRef.current = true
					setBlocked(true)
				}
				return
			}
			void handleBridgeMessage(
				{
					frameWindow: viewWindow,
					isBlocked: () => viewBlockedRef.current,
					sources: () => sources,
					allowLists: true,
					listSources: () => declaredLists,
					run: (spec) => api.data.query(file.workspaceId, spec),
					listAnswer: (name, source) => answerList(name, source),
					onOpen: (objectId) =>
						navigate({
							to: '/$workspaceId/objects/$objectId',
							params: { workspaceId: file.workspaceId, objectId },
						}),
					post: (message) => viewWindow()?.postMessage(message, '*'),
					// The stage sizes itself from the doc-size message in its own listener above.
					onDocHeight: () => {},
					onQueryError: () => {},
				},
				event,
			)
		}
		window.addEventListener('message', onMessage)
		return () => window.removeEventListener('message', onMessage)
	}, [bridged, viewSources, file.workspaceId, answerList, navigate])

	// Iframe-blocked timeout. Starts on mount / srcDoc change; cancelled the
	// moment the first doc-size message lands (which is proof the reporter ran).
	// The timer reads `docSize` through a ref so the effect only reruns on
	// srcDoc change — otherwise every message-driven docSize update would
	// re-arm the timer. A mockup is sized from the active preset synchronously,
	// so the reporter isn't on the critical path and we don't arm the timer.
	const docSizeRef = useRef<Size | null>(null)
	useEffect(() => {
		docSizeRef.current = docSize
	}, [docSize])
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-arm the timer only on a new document — the body reads docSize through a ref, not the state
	useEffect(() => {
		setBlocked(false)
		setDocSize(null)
		setPage(null)
		setPageSize(null)
		docSizeRef.current = null
		if (isMockup) return
		const timer = window.setTimeout(() => {
			if (!docSizeRef.current) setBlocked(true)
		}, IFRAME_BLOCKED_TIMEOUT_MS)
		return () => window.clearTimeout(timer)
	}, [srcDoc, isMockup])

	// The box fit k is derived from: for a mockup that is the active preset's
	// (Dw, Dh); for a paged doc that is the visible slide's own box (a deck's
	// documentElement dimensions are meaningless when exactly one slide is on
	// screen); non-paged docs fall back to the whole document. `computeFitWidth`
	// opens every one of them at k = Vw/Dw (document width = pane width), clamped
	// to [ZOOM_MIN, ZOOM_MAX] = [0.1, 4]. A taller document scrolls down.
	const presetSize = useMemo<Size | null>(
		() => (isMockup ? { ...MOCKUP_VIEWPORT_PRESETS[mockupPreset] } : null),
		[isMockup, mockupPreset],
	)
	const fitSize = isMockup ? presetSize : isPaged ? pageSize : docSize

	// Once both the fit box and viewport size are known, do the initial fit.
	// Also re-fit on viewport resize as long as the user hasn't manually zoomed.
	useEffect(() => {
		if (!fitSize || !viewportSize) return
		if (!zoomIsAutoFitRef.current) return
		setZoom((prev) => settleFit(prev, computeFitWidth(fitSize, viewportSize)))
	}, [fitSize, viewportSize])

	const emitZoom = useCallback(
		(mode: FileViewerZoomMode, k: number) => {
			trackFileViewerZoomUsed({ file_id: file.id, mode, zoom_level: roundZoom(k) })
		},
		[file.id],
	)

	const handleFit = useCallback(() => {
		if (!fitSize || !viewportSize) return
		const next = computeFitWidth(fitSize, viewportSize)
		zoomIsAutoFitRef.current = true
		setZoom(next)
		emitZoom('fit', next)
	}, [fitSize, viewportSize, emitZoom])

	const handleStepZoom = useCallback(
		(dir: 'in' | 'out') => {
			const next = zoomStep(zoom, dir)
			zoomIsAutoFitRef.current = false
			setZoom(next)
			emitZoom(dir === 'in' ? 'plus' : 'minus', next)
		},
		[zoom, emitZoom],
	)

	// Page navigation. Commands the injected controller over postMessage and
	// emits file_viewer_page_navigated (criterion 5). Page numbers on the event
	// are 1-based (page 1 of N) while the frame protocol is 0-based — the
	// analytics consumer sees human page numbers.
	const gotoPage = useCallback(
		(nextIndex: number) => {
			if (!isPaged || !page) return
			const next = Math.max(0, Math.min(nextIndex, page.total - 1))
			const from = page.index
			if (next === from) return
			const frame = iframeRef.current
			if (frame?.contentWindow) {
				frame.contentWindow.postMessage({ type: VIEWER_GOTO_PAGE_MESSAGE, page: next }, '*')
			}
			setPage({ index: next, total: page.total })
			// A new slide gets a fresh auto-fit — its box may differ from the
			// previous slide's. Manual zoom still sticks once the user steps it.
			zoomIsAutoFitRef.current = true
			if (fitSize && viewportSize) setZoom(computeFitWidth(fitSize, viewportSize))
			trackFileViewerPageNavigated({
				file_id: file.id,
				from_page: from + 1,
				to_page: next + 1,
				total_pages: page.total,
			})
		},
		[isPaged, page, fitSize, viewportSize, file.id],
	)

	// Wheel-with-Ctrl and trackpad pinch: the browser reports pinch gestures as
	// wheel events with `ctrlKey` set even without any modifier key pressed, so
	// one handler covers both. Zoom-around-a-point via zoomAt so the doc point
	// under the cursor stays fixed under the cursor after k changes.
	//
	// This handler is bound natively (see the effect below), not through React's
	// `onWheel` prop: React 19 attaches wheel listeners at the root as passive,
	// so `preventDefault()` inside a React handler is a no-op and the browser's
	// own Ctrl+wheel page zoom wins instead of ours.
	const handleWheel = useCallback(
		(event: WheelEvent) => {
			if (!event.ctrlKey) return
			event.preventDefault()
			const viewport = viewportRef.current
			if (!viewport) return
			const rect = viewport.getBoundingClientRect()
			const cursor = { x: event.clientX - rect.left, y: event.clientY - rect.top }
			// deltaY < 0 (scroll up / pinch out) zooms in.
			const factor = Math.exp(-event.deltaY / 300)
			const result = zoomAt(zoom, zoom * factor, cursor, {
				x: viewport.scrollLeft,
				y: viewport.scrollTop,
			})
			zoomIsAutoFitRef.current = false
			setZoom(result.k)
			// The scroll offset must be applied *after* the layout resizes to
			// (Dw*k, Dh*k) — a rAF is enough because the state update paints
			// on the same frame that runs the callback.
			requestAnimationFrame(() => {
				const el = viewportRef.current
				if (!el) return
				el.scrollLeft = Math.max(0, result.scroll.x)
				el.scrollTop = Math.max(0, result.scroll.y)
			})
			// The gesture source distinction (`pinch` vs `wheel`) is what the
			// spec's observability contract asks for. `ctrlKey` alone can't tell
			// them apart, but wheel events synthesised from a trackpad pinch
			// always carry sub-pixel `deltaY` — a fractional delta is the
			// browser tell that this is a pinch, not a mouse wheel.
			const mode: FileViewerZoomMode = Number.isInteger(event.deltaY) ? 'wheel' : 'pinch'
			emitZoom(mode, result.k)
		},
		[zoom, emitZoom],
	)

	// Keep the latest handler in a ref so the native listener can be attached
	// once per viewport (not re-attached on every zoom change) while still
	// calling the current closure — the handler reads `zoom` from state.
	const wheelHandlerRef = useRef(handleWheel)
	useEffect(() => {
		wheelHandlerRef.current = handleWheel
	}, [handleWheel])
	useEffect(() => {
		if (blocked) return
		const el = viewportRef.current
		if (!el) return
		const onWheel = (event: WheelEvent) => wheelHandlerRef.current(event)
		// `passive: false` is the whole point: it lets preventDefault() suppress
		// the browser's Ctrl+wheel page zoom so our stage zoom is the only one.
		el.addEventListener('wheel', onWheel, { passive: false })
		return () => el.removeEventListener('wheel', onWheel)
	}, [blocked])

	// Wheel handler for events forwarded from *inside* the sandboxed iframe via
	// postMessage (see VIEWER_WHEEL_MESSAGE in mini-app.ts). The native listener
	// above only catches wheels that landed on bare stage area (letterbox);
	// wheels over the document itself fire in the frame's own browsing context
	// and never bubble out, so this path is what makes ctrl+wheel zoom and
	// plain-scroll pan work where a user actually points.
	//
	// The `docX/docY` coordinates arrive in the iframe's own unscaled document
	// space. Converting them to the viewport-screen coord space that `zoomAt`
	// operates in is `docX * zoom - viewport.scrollLeft`: the scaled iframe
	// occupies [0..docSize.w*zoom, 0..docSize.h*zoom] in the viewport's scroll
	// area, and the viewport-screen coord is that pre-scroll position minus
	// the current scroll offset.
	const handleFrameWheel = useCallback(
		(data: { deltaX: number; deltaY: number; ctrlKey: boolean; docX: number; docY: number }) => {
			const viewport = viewportRef.current
			if (!viewport) return
			if (data.ctrlKey) {
				const cursor = {
					x: data.docX * zoom - viewport.scrollLeft,
					y: data.docY * zoom - viewport.scrollTop,
				}
				const factor = Math.exp(-data.deltaY / 300)
				const result = zoomAt(zoom, zoom * factor, cursor, {
					x: viewport.scrollLeft,
					y: viewport.scrollTop,
				})
				zoomIsAutoFitRef.current = false
				setZoom(result.k)
				requestAnimationFrame(() => {
					const el = viewportRef.current
					if (!el) return
					el.scrollLeft = Math.max(0, result.scroll.x)
					el.scrollTop = Math.max(0, result.scroll.y)
				})
				// Same gesture-source heuristic as the native handler: an
				// integer deltaY is a mouse wheel; a fractional one is a
				// trackpad pinch synthesised as ctrlKey+wheel by the browser.
				const mode: FileViewerZoomMode = Number.isInteger(data.deltaY) ? 'wheel' : 'pinch'
				emitZoom(mode, result.k)
				return
			}
			// Plain wheel over the document pans the viewport — the iframe has
			// no scroll room of its own, so without this the gesture is dead.
			viewport.scrollLeft = Math.max(0, viewport.scrollLeft + data.deltaX)
			viewport.scrollTop = Math.max(0, viewport.scrollTop + data.deltaY)
		},
		[zoom, emitZoom],
	)
	const wheelFromFrameRef = useRef(handleFrameWheel)
	useEffect(() => {
		wheelFromFrameRef.current = handleFrameWheel
	}, [handleFrameWheel])

	// Fullscreen the *shell*, not the iframe — the iframe has no origin so its
	// fullscreen call would be blocked. We toggle the closest fullscreen-eligible
	// element up the tree (the stage frame) so overlays and controls stay reachable.
	const containerRef = useRef<HTMLDivElement>(null)
	// Focus the stage on mount so the keyboard subset (0 / + / - / F / Esc) is
	// live without a click. The stage is the primary surface for an HTML preview,
	// so gating the shortcuts behind a click leaves them inert on arrival.
	useEffect(() => {
		containerRef.current?.focus()
	}, [])
	const toggleFullscreen = useCallback(() => {
		const target = containerRef.current
		if (!target) return
		// jsdom and older browsers lack the Fullscreen API; make the shortcut
		// a no-op there rather than throwing into the shell.
		if (document.fullscreenElement) {
			if (typeof document.exitFullscreen === 'function') {
				document.exitFullscreen().catch(() => {})
			}
		} else if (typeof target.requestFullscreen === 'function') {
			target.requestFullscreen().catch(() => {})
		}
	}, [])

	// Keyboard subset: Slice 1 had `0` = fit, `+` = zoom in, `-` = zoom out,
	// `F` = fullscreen, `Esc` = clear focus (no annotate mode yet). Slice 2a
	// adds `←` / `→` / `space` / `PageUp` / `PageDown` for page nav, but only
	// when the doc is paged. Focus is contained to the stage — the handler
	// lives on this container's onKeyDown so nothing bubbles to the shell's
	// routing / global shortcut listeners.
	const handleKeyDown = useCallback(
		(event: React.KeyboardEvent<HTMLDivElement>) => {
			// Ignore modifier-carrying combos so browser shortcuts (Cmd-R, etc.)
			// still work. `+` / `-` on the numpad don't need shift; on the
			// number row, `Shift` + `=` produces `+`, which we still want to
			// accept.
			if (designOn && selection && event.altKey && event.key === 'ArrowUp') {
				event.preventDefault()
				event.stopPropagation()
				selectParent()
				return
			}
			if (
				designOn &&
				designMode &&
				(event.metaKey || event.ctrlKey) &&
				!event.shiftKey &&
				(event.key === 'z' || event.key === 'Z')
			) {
				event.preventDefault()
				event.stopPropagation()
				onDesignStepBackRef.current?.()
				return
			}
			if (event.metaKey || event.ctrlKey || event.altKey) return
			const key = event.key
			if (designOn && selection && !selection.isRoot && (key === 'Delete' || key === 'Backspace')) {
				event.preventDefault()
				event.stopPropagation()
				removeSelection()
				return
			}
			if (designOn && selection && (key === 'c' || key === 'C')) {
				// C comments on the selected element, so it must not reach the route's panel toggle.
				event.preventDefault()
				event.stopPropagation()
				commentOnSelection()
				return
			}
			if (designOn && selection && key === 'Escape') {
				event.preventDefault()
				event.stopPropagation()
				setSelection(null)
				postToFrame({ type: DESIGN_CLEAR_MESSAGE })
				return
			}
			if (key === '0') {
				event.preventDefault()
				event.stopPropagation()
				handleFit()
			} else if (key === '+' || key === '=') {
				event.preventDefault()
				event.stopPropagation()
				handleStepZoom('in')
			} else if (key === '-' || key === '_') {
				event.preventDefault()
				event.stopPropagation()
				handleStepZoom('out')
			} else if (key === 'f' || key === 'F') {
				event.preventDefault()
				event.stopPropagation()
				toggleFullscreen()
			} else if (key === 'Escape') {
				event.preventDefault()
				// In annotate mode let Esc bubble so the route can exit annotate mode.
				if (!annotateMode) event.stopPropagation()
				;(event.currentTarget as HTMLDivElement).blur()
			} else if (isPaged && (key === 'ArrowLeft' || key === 'PageUp')) {
				// Page-nav keys are claimed ONLY for a paged doc: on a plain
				// document they must keep their native scroll behaviour, so they
				// fall through here without preventDefault.
				event.preventDefault()
				event.stopPropagation()
				gotoPage((page?.index ?? 0) - 1)
			} else if (isPaged && (key === 'ArrowRight' || key === 'PageDown' || key === ' ')) {
				event.preventDefault()
				event.stopPropagation()
				gotoPage((page?.index ?? 0) + 1)
			}
		},
		[
			handleFit,
			handleStepZoom,
			toggleFullscreen,
			isPaged,
			page,
			gotoPage,
			annotateMode,
			designOn,
			designMode,
			selection,
			selectParent,
			removeSelection,
			commentOnSelection,
			postToFrame,
		],
	)

	// While the zoom sits at the fit, the scaled width is the stage width give or take
	// float noise. A sideways scrollbar for that sliver would shrink the stage height,
	// and a vertical scrollbar narrows the stage width, which lowers the fit, which
	// drops the scrollbar, which widens the stage again: the zoom flickers.
	// So a fitted stage never scrolls sideways, and the stage always reserves a
	// scrollbar gutter so showing the vertical scrollbar never changes its width
	// (or the width the document was measured at). A zoomed-in one still scrolls
	// both ways.
	const isFitted =
		!!fitSize &&
		!!viewportSize &&
		zoom <= computeFitWidth(fitSize, viewportSize) * (1 + FIT_TOLERANCE)

	const scaledSize = useMemo(() => {
		if (!fitSize) return null
		return { w: fitSize.w * zoom, h: fitSize.h * zoom }
	}, [fitSize, zoom])

	return (
		<StageFrame>
			{/* role="application" is the correct role for a keyboard-driven stage:
			    the shell owns the shortcut set (0 / + / - / F / Esc) and swallows
			    those keys before the browser or shell see them. tabIndex={0} puts
			    the stage in the natural tab order and is focused on mount, so the
			    shortcuts are live the moment the preview opens. `bg-muted` here
			    (not just on the outer StageFrame) matters for fullscreen: the
			    browser fullscreens this element, and without its own background
			    the letterbox area around the scaled document renders black. */}
			<div
				ref={containerRef}
				className="relative flex h-full w-full flex-col bg-muted outline-none focus-visible:ring-1 focus-visible:ring-ring"
				role="application"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: role="application" is a focusable keyboard-driven region — the stage owns the shortcut set and is focused on mount
				tabIndex={0}
				onKeyDown={handleKeyDown}
				aria-label={t('stage.viewerFor', { name: file.name })}
				data-viewer-state={blocked ? 'iframe-blocked' : fitSize ? 'ready' : 'loading'}
			>
				{showRefreshBar && (
					<ViewRefreshBar
						refresh={refresh}
						fileUpdatedAt={Date.parse(file.updatedAt) || null}
						canRefresh={bridged && !blocked}
					/>
				)}
				{blocked ? (
					<IframeBlockedFallback file={file} />
				) : (
					<div className="relative flex min-h-0 flex-1">
						{isPaged && page && page.total > 1 && (
							// Slice 4 responsive shape (spec §Responsive):
							// - >1200 (xl:): full thumbnail rail alongside the stage.
							// - 900-1200 (below xl): rail is hidden by default — page nav
							//   remains fully keyboard-driven (Slice 2a) and via the on-stage
							//   prev/next controls, so the rail is not load-bearing at this
							//   size. This is the "peel-out" degradation for narrow desktops.
							// - <900 (lg-and-below, tablet + mobile): rail stays hidden;
							//   the panel-as-drawer flow owns the mobile UX.
							<div className="hidden shrink-0 xl:flex" data-testid="viewer-thumbnail-rail">
								<ThumbnailRail total={page.total} activeIndex={page.index} onSelect={gotoPage} />
							</div>
						)}
						{/* biome-ignore lint/a11y/useKeyWithClickEvents: viewport is a pin-placement surface, not a button — pin placement is a mouse-first interaction, and the outer <div role="application" tabIndex={0}> owns the keyboard shortcuts (0/+/-/F/C/Esc). Keyboard equivalent of "click anywhere to place a pin at that pixel" isn't a coherent affordance; annotate mode itself is the affordance a keyboard-only user would use, and it's already exposed via the C key from the route. */}
						<div
							ref={viewportRef}
							className={cn(
								'relative flex-1 [scrollbar-gutter:stable]',
								isFitted ? 'overflow-y-auto overflow-x-hidden' : 'overflow-auto',
								annotateMode && 'cursor-crosshair',
							)}
							data-annotate-mode={annotateMode || undefined}
							onClick={(event) => {
								if (!annotateMode || !onPinPlace || !fitSize || (designOn && designMode)) return
								const source = pageSize ?? docSize
								if (!source) return
								const rect = event.currentTarget.getBoundingClientRect()
								// stage-space offset from the transform origin (top-left
								// of the scaled area). The viewport can scroll, so we add
								// the current scroll offset — the transform origin is
								// pinned at (0,0) of the (D * k) box.
								const stageX = event.clientX - rect.left + event.currentTarget.scrollLeft
								const stageY = event.clientY - rect.top + event.currentTarget.scrollTop
								const pos = stageToDoc({ x: stageX, y: stageY }, source, zoom)
								// Clicks on the gray margin around the document fall outside
								// 0-1; the server rejects those, so don't create a draft.
								if (pos.x < 0 || pos.x > 1 || pos.y < 0 || pos.y > 1) return
								onPinPlace(pos, page ? page.index : null)
							}}
						>
							{!fitSize && (
								<div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
									<Spinner className="size-6 text-muted-foreground" />
								</div>
							)}
							<div
								style={{
									width: scaledSize?.w ?? '100%',
									height: scaledSize?.h ?? '100%',
									position: 'relative',
								}}
							>
								<iframe
									// A Refresh replaces the frame so the view asks again and draws the new rows.
									key={bridged ? refresh.generation : undefined}
									ref={iframeRef}
									title={t('body.previewOf', { name: file.name })}
									srcDoc={srcDoc}
									// No `allow-same-origin`, so the frame's fetch/XHR sees a
									// null origin and same-origin checks against the app fail
									// closed. The reporter script runs inside this sandbox.
									// `allow-popups` lets a plain click on a target=_blank link
									// open a tab; `allow-popups-to-escape-sandbox` keeps the
									// opened page from inheriting this sandbox.
									sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
									style={{
										width: fitSize?.w ?? '100%',
										height: fitSize?.h ?? '100%',
										transform: fitSize ? `scale(${zoom})` : undefined,
										transformOrigin: '0 0',
										border: 0,
										display: 'block',
										// In annotate mode the iframe must not swallow clicks:
										// events inside a sandboxed frame never bubble to the
										// viewport's pin-placement handler.
										pointerEvents: annotateMode && !(designOn && designMode) ? 'none' : undefined,
									}}
								/>
								<PinOverlay
									pins={pins}
									docSize={pageSize ?? docSize}
									zoom={zoom}
									pageIndex={page?.index ?? null}
									designPageId={designOn ? (designPage?.id ?? null) : undefined}
									onOpen={onPinOpen}
								/>
								{designOn && selection && fitSize && (
									<DesignToolbar
										selection={selection}
										zoom={zoom}
										onComment={commentOnSelection}
										onParent={selectParent}
										onEdit={editSelection}
										onDuplicate={duplicateSelection}
										onDelete={removeSelection}
									/>
								)}
							</div>
						</div>
						{/* Review is on: a thin brand edge around the frame, so nobody clicks expecting the mockup to answer. */}
						{designOn && designMode && (
							<div
								aria-hidden="true"
								data-testid="design-review-edge"
								className="pointer-events-none absolute inset-0 z-20 ring-2 ring-inset ring-brand"
							/>
						)}
					</div>
				)}
				{isPaged && page && page.total > 1 && !blocked && (
					<PageControls
						index={page.index}
						total={page.total}
						onPrev={() => gotoPage(page.index - 1)}
						onNext={() => gotoPage(page.index + 1)}
					/>
				)}
				{toast && <DesignToast label={toast.label} restored={toast.restored} onUndo={undoToast} />}
				{fitSize && !blocked && (
					<ZoomControls
						zoom={zoom}
						onFit={handleFit}
						onStep={handleStepZoom}
						canFit={!!viewportSize}
					/>
				)}
			</div>
		</StageFrame>
	)
}

// On-stage prev/next pager for paged docs. The thumbnail rail only shows at xl
// and up, so below that this is the pointer/touch way to change pages. It
// calls gotoPage, so the page-navigated analytics event fires like any other
// page change.
function PageControls({
	index,
	total,
	onPrev,
	onNext,
}: {
	index: number
	total: number
	onPrev: () => void
	onNext: () => void
}) {
	const { t } = useTranslation('fileview')
	return (
		<div
			className="pointer-events-none absolute bottom-20 left-4 z-10 flex items-center gap-1 rounded-md border border-border bg-card p-1 shadow-md sm:bottom-4 xl:hidden"
			data-testid="viewer-page-controls"
		>
			<div className="pointer-events-auto flex items-center gap-1">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					onClick={onPrev}
					disabled={index <= 0}
					aria-label={t('stage.previousPage')}
				>
					<ChevronLeft size={14} />
				</Button>
				<span
					className="min-w-12 text-center text-xs font-mono tabular-nums text-muted-foreground"
					aria-live="polite"
				>
					{index + 1} / {total}
				</span>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					onClick={onNext}
					disabled={index >= total - 1}
					aria-label={t('stage.nextPage')}
				>
					<ChevronRight size={14} />
				</Button>
			</div>
		</div>
	)
}

function ZoomControls({
	zoom,
	onFit,
	onStep,
	canFit,
}: {
	zoom: number
	onFit: () => void
	onStep: (dir: 'in' | 'out') => void
	canFit: boolean
}) {
	const { t } = useTranslation('fileview')
	const percent = Math.round(zoom * 100)
	return (
		<div className="pointer-events-none absolute bottom-4 right-4 z-10 flex items-center gap-1 rounded-md border border-border bg-card p-1 shadow-md">
			<div className="pointer-events-auto flex items-center gap-1">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					onClick={() => onStep('out')}
					disabled={zoom <= ZOOM_MIN}
					aria-label={t('stage.zoomOut')}
				>
					<Minus size={14} />
				</Button>
				<span
					className="min-w-12 text-center text-xs font-mono tabular-nums text-muted-foreground"
					aria-live="polite"
				>
					{percent}%
				</span>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					onClick={() => onStep('in')}
					disabled={zoom >= ZOOM_MAX}
					aria-label={t('stage.zoomIn')}
				>
					<Plus size={14} />
				</Button>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					onClick={onFit}
					disabled={!canFit}
					aria-label={t('stage.fitToWidth')}
					title={t('stage.fitToWidthShortcut')}
				>
					<Maximize2 size={14} />
				</Button>
			</div>
		</div>
	)
}

function IframeBlockedFallback({ file }: { file: FileDetail }) {
	const { t } = useTranslation('fileview')
	// The blocked tile is the one surface a user reaches when the sandbox never
	// reported a doc size, so it has to offer a way forward that doesn't depend on
	// the frame rendering. View source opens the raw text as a text/plain blob —
	// reusing the file's own text/html mime here would render and execute the
	// document in the app origin, which is exactly what the sandbox prevents.
	// Revoke on a delay rather than immediately: the new tab reads the blob URL
	// during its own navigation, so a synchronous revoke can race the load.
	const handleViewSource = useCallback(() => {
		const blob = new Blob([fileText(file)], { type: 'text/plain' })
		const url = URL.createObjectURL(blob)
		window.open(url, '_blank', 'noopener,noreferrer')
		window.setTimeout(() => URL.revokeObjectURL(url), 1000)
	}, [file])
	return (
		<div className="flex h-full w-full items-center justify-center p-8">
			<div className="max-w-md rounded-md border border-border bg-card p-6 text-center shadow-sm">
				<div className="mx-auto mb-3 flex h-8 w-8 items-center justify-center rounded-full bg-warning/10 text-warning">
					<AlertTriangle size={16} />
				</div>
				<h2 className="text-sm font-semibold text-foreground">{t('stage.blockedTitle')}</h2>
				<p className="mt-1 text-xs text-muted-foreground">
					<Trans
						t={t}
						i18nKey="stage.blockedBody"
						values={{ name: file.name }}
						components={{ name: <span className="font-medium text-foreground" /> }}
					/>
				</p>
				<div className="mt-4 flex items-center justify-center gap-2">
					<Button type="button" variant="outline" size="sm" onClick={handleViewSource}>
						<Code size={14} />
						{t('stage.viewSource')}
					</Button>
					<Button type="button" variant="default" size="sm" onClick={() => downloadFile(file)}>
						<Download size={14} />
						{t('stage.download')}
					</Button>
				</div>
			</div>
		</div>
	)
}

// Pin overlay — renders one node per pin above the scaled iframe, positioned
// at `posDoc.x * Dw * k` / `posDoc.y * Dh * k` and counter-scaled with
// `scale(1 / k)` so the 24px hit target stays 24px regardless of zoom.
// Only pins belonging to the currently-visible page render (paged docs); for
// unpaged docs, every pin renders.
function PinOverlay({
	pins,
	docSize,
	zoom,
	pageIndex,
	designPageId,
	onOpen,
}: {
	pins: StagePin[] | undefined
	docSize: Size | null
	zoom: number
	pageIndex: number | null
	// Design mode: the mockup page on screen (null when it shows no page marker). Undefined when
	// the page is not being tracked, so every pin shows as before.
	designPageId?: string | null
	// Clicking a pin opens its comment, in both modes.
	onOpen?: (id: string) => void
}) {
	if (!pins || pins.length === 0 || !docSize || zoom <= 0) return null
	// A pin made on a mockup page shows only while that page is on screen.
	const visible = pins.filter((p) =>
		p.pageId && designPageId !== undefined
			? p.pageId === designPageId
			: p.page === null
				? true
				: p.page === pageIndex,
	)
	return (
		<div
			className="pointer-events-none absolute inset-0"
			style={{ position: 'absolute', inset: 0 }}
			data-testid="viewer-pin-overlay"
		>
			{visible.map((pin) => {
				const stage = docToStage(pin.positionDoc, docSize, zoom)
				return (
					<button
						type="button"
						key={pin.id}
						data-pin-id={pin.id}
						data-pin-kind={pin.kind}
						onClick={
							onOpen
								? (event) => {
										event.stopPropagation()
										onOpen(pin.id)
									}
								: undefined
						}
						className={cn(
							'pointer-events-auto absolute flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[10px] font-medium shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
							pin.kind === 'draft'
								? 'bg-warning text-warning-foreground'
								: 'bg-primary text-primary-foreground',
						)}
						style={{
							left: stage.x,
							top: stage.y,
							transform: `translate(-50%, -50%) scale(${1 / zoom})`,
							transformOrigin: 'center center',
						}}
						title={pin.label}
					>
						{pin.label ?? ''}
					</button>
				)
			})}
		</div>
	)
}

// Toolbar over the selected element: Comment, and Select parent to walk up to the card or
// section around it. Placed in stage space (doc pixels times zoom) so it stays full size at
// any zoom; above the element, or below it when there is no room. 44px tap targets on mobile.
function DesignToolbar({
	selection,
	zoom,
	onComment,
	onParent,
	onEdit,
	onDuplicate,
	onDelete,
}: {
	selection: DesignSelection
	zoom: number
	onComment: () => void
	onParent: () => void
	onEdit: () => void
	onDuplicate: () => void
	onDelete: () => void
}) {
	const { t } = useTranslation('fileview')
	const { x, y, h } = selection.bounds
	const above = y * zoom - 40
	const top = above >= 0 ? above : (y + h) * zoom + 4
	return (
		<div
			role="toolbar"
			aria-label={t('toolbar.elementActions')}
			data-testid="design-toolbar"
			className="absolute z-10 flex items-center gap-1 rounded-md border border-border bg-popover p-1 shadow-lg"
			style={{ left: Math.max(0, x * zoom), top }}
		>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="gap-1 focus-visible:ring-ring max-md:h-11 max-md:min-w-11"
				onClick={onComment}
				aria-label={t('toolbar.comment')}
			>
				<MessageSquarePlus size={14} />
				<span className="hidden sm:inline">{t('toolbar.comment')}</span>
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="gap-1 focus-visible:ring-ring max-md:h-11 max-md:min-w-11"
				onClick={onParent}
				aria-label={t('toolbar.selectParent')}
			>
				<CornerLeftUp size={14} />
				<span className="hidden sm:inline">{t('toolbar.selectParent')}</span>
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="gap-1 focus-visible:ring-ring max-md:h-11 max-md:min-w-11"
				onClick={onEdit}
				disabled={!selection.editable}
				aria-label={t('toolbar.editText')}
				title={selection.editable ? undefined : t('toolbar.editTextHint')}
			>
				<Pencil size={14} />
				<span className="hidden sm:inline">{t('toolbar.editText')}</span>
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="gap-1 focus-visible:ring-ring max-md:h-11 max-md:min-w-11"
				onClick={onDuplicate}
				disabled={selection.isRoot}
				aria-label={t('toolbar.duplicate')}
			>
				<Copy size={14} />
				<span className="hidden sm:inline">{t('toolbar.duplicate')}</span>
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="gap-1 focus-visible:ring-ring max-md:h-11 max-md:min-w-11"
				onClick={onDelete}
				disabled={selection.isRoot}
				aria-label={t('toolbar.delete')}
			>
				<Trash2 size={14} />
				<span className="hidden sm:inline">{t('toolbar.delete')}</span>
			</Button>
		</div>
	)
}

// After a delete: the words and an Undo for 5 seconds. A polite live region, and no motion for
// people who ask for less of it.
function DesignToast({
	label,
	restored,
	onUndo,
}: {
	label: string
	restored: boolean
	onUndo: () => void
}) {
	const { t } = useTranslation('fileview')
	return (
		<output
			aria-live="polite"
			data-testid="design-toast"
			className="absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-3 rounded-md border border-border bg-popover px-3 py-2 text-sm shadow-lg motion-safe:animate-in motion-safe:fade-in motion-reduce:animate-none"
		>
			<span className="max-w-[60vw] truncate">{restored ? t('toolbar.restored') : label}</span>
			{!restored && (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="h-7 px-2 max-md:h-11"
					onClick={onUndo}
				>
					{t('toolbar.undo')}
				</Button>
			)}
		</output>
	)
}

// Re-export the clamp helpers so shell tests can assert boundary state without
// pulling from viewer-coord-math directly.
export { clampZoom, ZOOM_MIN, ZOOM_MAX }
