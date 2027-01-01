import { useEditableMarkdown } from '@/components/files/editable-markdown-stage'
import { FileActionsMenu } from '@/components/files/file-actions-menu'
import { isHtml, isPdf } from '@/components/files/file-body'
import { FileLoadError, FileReadSkeleton, FileReadView } from '@/components/files/file-read-view'
import { FileTagChips } from '@/components/files/file-tags'
import { ModeHint } from '@/components/files/mode-hint'
import { ProvenanceStrip } from '@/components/files/provenance-strip'
import { type ReviewFilter, ReviewPanel } from '@/components/files/review-panel'
import type { ReceiverAgent } from '@/components/files/round-receiver'
import { SignPdfDialog } from '@/components/files/sign-pdf-dialog'
import {
	type DesignFrameApi,
	type ElementChange,
	type ElementMark,
	type StagePin,
	ViewerStage,
} from '@/components/files/viewer-stage'
import { PageHeader } from '@/components/layout/page-header'
import { LinkedObjectsForFile } from '@/components/objects/linked-objects'
import { FilePropertiesSidebar } from '@/components/objects/object-properties-sidebar'
import {
	PropertiesSidebarProvider,
	SIDEBAR_WIDTH,
} from '@/components/objects/properties-sidebar-provider'
import { RouteError } from '@/components/shared/route-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useActors } from '@/hooks/use-actors'
import { useAttachingObjects } from '@/hooks/use-attaching-objects'
import { useCanWrite } from '@/hooks/use-can-write'
import { useDocumentTitle } from '@/hooks/use-document-title'
import {
	useCreateFileComment,
	useFileComments,
	useFileRoundReceivers,
	useSendFileCommentsRound,
	useUpdateFileComment,
} from '@/hooks/use-file-comments'
import { useFile, useUpdateFile } from '@/hooks/use-files'
import { useIsDesktopViewport, useIsMobile } from '@/hooks/use-mobile'
import { useViewerPreferences } from '@/hooks/use-viewer-preferences'
import { trackFileViewerPinPlaced } from '@/lib/analytics'
import { ApiError, type FileDetail } from '@/lib/api'
import { cn } from '@/lib/cn'
import { applyDesignChanges } from '@/lib/design-apply'
import type { DesignLocated } from '@/lib/design-mode'
import {
	type FileCommentDraft,
	FileCommentsProvider,
	useFileCommentsContext,
} from '@/lib/file-comments-context'
import { decodeBase64Utf8 } from '@/lib/file-utils'
import i18n from '@/lib/i18n'
import {
	type TextCommentScrollRequest,
	type TextCommentsContextValue,
	TextCommentsProvider,
	textCommentCardId,
} from '@/lib/text-comments-context'
import {
	type MockupViewportPreset,
	type ViewerVariantOverride,
	resolveViewerVariant,
} from '@/lib/viewer-detect'
import { pickTarget, resolveProvenance, withReceivers } from '@/lib/viewer-provenance'
import { useWorkspace } from '@/lib/workspace-context'
import type { TextCommentHighlight } from '@maskin/markdown/react/editor'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { Crosshair, MapPin, MoreHorizontal, MousePointer2, PenLine } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

// URL search params for the deep-link contract (spec §Solution sketch):
//   /files/$fileId?round=<uuid>&panel=open
// `round` filters the panel to a single round; `panel=open` forces the panel
// visible on first paint so a driver clicking the rollup notification lands
// directly in the round they were pinged about.
interface FileViewerSearch {
	round?: string
	panel?: 'open' | 'closed'
	// `edit` opens a markdown file in the editor instead of the text-first view.
	view?: 'edit'
}

export const Route = createFileRoute('/_authed/$workspaceId/files/$fileId')({
	component: FileViewerRoute,
	errorComponent: ({ error }) => <RouteError error={error} />,
	validateSearch: (search: Record<string, unknown>): FileViewerSearch => ({
		round: typeof search.round === 'string' ? search.round : undefined,
		panel: search.panel === 'open' || search.panel === 'closed' ? search.panel : undefined,
		view: search.view === 'edit' ? 'edit' : undefined,
	}),
})

function FileViewerRoute() {
	// The provider MUST wrap the page component so any drafts a user places
	// live for the lifetime of the file route. Mounting it inside
	// FileViewerPage would reset the store on every remount (e.g. auth-check
	// re-run), losing an in-progress draft the user just typed.
	return (
		<FileCommentsProvider>
			<FileViewerPage />
		</FileCommentsProvider>
	)
}

function FileViewerPage() {
	const { t } = useTranslation('fileview')
	const { fileId } = Route.useParams()
	const search = Route.useSearch()
	const navigate = useNavigate({ from: Route.fullPath })
	const { workspaceId } = useWorkspace()

	const { data: file, isLoading, error, refetch } = useFile(workspaceId, fileId)
	useDocumentTitle(file?.name)
	const { data: attachers = [] } = useAttachingObjects(workspaceId, fileId)
	const { data: extraReceivers = [] } = useFileRoundReceivers(workspaceId, fileId)
	const { data: comments = [] } = useFileComments(workspaceId, fileId)
	const createComment = useCreateFileComment(workspaceId, fileId)
	const updateComment = useUpdateFileComment(workspaceId, fileId)
	const sendRound = useSendFileCommentsRound(workspaceId, fileId)
	const updateFile = useUpdateFile(workspaceId)
	const { data: actors } = useActors(workspaceId, { enabled: true })
	const driverNames = useMemo(
		() => new Map((actors ?? []).map((actor) => [actor.id, actor.name])),
		[actors],
	)

	const { variantOverride, mockupPreset, setVariantOverride, setMockupPreset } =
		useViewerPreferences(fileId)

	const {
		drafts,
		roundId,
		annotateMode,
		setAnnotateMode,
		exitAnnotateMode,
		addDraft,
		updateDraftBody,
		removeDraft,
		completeRound,
	} = useFileCommentsContext()

	// Deep-link → initial panel state. The route's search params own the
	// truth: `panel=open` opens the panel; `round=<id>` filters + opens.
	const [panelOpen, setPanelOpen] = useState<boolean>(
		search.panel === 'open' || Boolean(search.round),
	)
	const [linkedOpen, setLinkedOpen] = useState(false)
	const [filter, setFilter] = useState<ReviewFilter>('open')
	const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null)
	// The agent picked in the To row or with @ in a comment. Null leaves the default receiver.
	const [receiver, setReceiver] = useState<ReceiverAgent | null>(null)
	// biome-ignore lint/correctness/useExhaustiveDependencies: a different file starts with its own default receiver.
	useEffect(() => setReceiver(null), [fileId])

	// Comments on selected text. The document editor draws the highlights; this
	// page owns which card is open, which quotes no longer match, and the
	// request for the editor to scroll to a highlight.
	const textMode = useEditableMarkdown(file)
	// A markdown file opens text-first; the editor and review panel are one tap
	// away, and a deep link to a round or the panel goes straight to them.
	const [editing, setEditing] = useState<boolean>(
		search.view === 'edit' || search.panel === 'open' || Boolean(search.round),
	)
	const readMode = textMode && !editing && !panelOpen
	const [activeCommentId, setActiveCommentId] = useState<string | null>(null)
	const [orphanedIds, setOrphanedIds] = useState<ReadonlySet<string>>(() => new Set())
	const [scrollRequest, setScrollRequest] = useState<TextCommentScrollRequest | null>(null)

	// Slice 4 responsive layout (spec §Responsive, 4 breakpoints):
	// - lg+ (≥1024): panel is an inline right rail; thumbnail rail visible on xl+.
	// - md–lg (768–1023): panel becomes a right-side drawer (Sheet side="right").
	// - <md (≤767): panel becomes a bottom sheet (Sheet side="bottom").
	// The breakpoints are Tailwind defaults per apps/web/CLAUDE.md ("Do not
	// introduce custom breakpoints"). The task's descriptive boundaries
	// (1200/900/600) map to the closest Tailwind tokens (xl/lg/md); the
	// acceptance-criteria test viewports (1440/1024/800/400) align cleanly.
	const isDesktop = useIsDesktopViewport()
	const isMobile = useIsMobile()
	const panelLayout: 'inline' | 'sheet' = isDesktop ? 'inline' : 'sheet'
	const sheetSide: 'right' | 'bottom' = isMobile ? 'bottom' : 'right'

	// Post-send lock (spec §Solution sketch, §No-gos: send is final).
	const [sendPhase, setSendPhase] = useState<'idle' | 'sending' | 'sent'>('idle')
	const [sendError, setSendError] = useState<string | null>(null)
	const [lockedDriverName, setLockedDriverName] = useState<string | null>(null)
	const [lockedDriverType, setLockedDriverType] = useState<'human' | 'agent' | null>(null)

	const resolvedProvenance = useMemo(() => {
		const base = resolveProvenance(attachers)
		const picked = selectedTargetId ? pickTarget(base, selectedTargetId) : base
		return withReceivers(picked, extraReceivers, selectedTargetId)
	}, [attachers, extraReceivers, selectedTargetId])

	// Panel toggle: `C` when focus isn't in a text input. `Esc` exits
	// annotate mode. Both keys check for editable focus so we don't hijack
	// typing in the panel's Textarea. This lives on the route (not the stage)
	// so it works even when the stage doesn't have focus.
	useEffect(() => {
		function onKeyDown(event: KeyboardEvent) {
			const target = event.target as HTMLElement | null
			const isEditable =
				target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable
			if (event.key === 'Escape') {
				if (annotateMode) {
					event.preventDefault()
					exitAnnotateMode()
				} else if (
					panelOpen &&
					panelLayout === 'inline' &&
					!event.defaultPrevented &&
					!isEditable
				) {
					// Not in Review: Esc closes the side panel and the preview takes the width back. The
					// sheet closes itself on Esc. A key a popover or the stage already used is left alone.
					event.preventDefault()
					setPanelOpen(false)
				}
				return
			}
			if (isEditable) return
			// Leave Cmd/Ctrl+C (copy) and other shortcuts to the browser, and don't
			// toggle the panel while the user has text selected.
			if (event.metaKey || event.ctrlKey || event.altKey) return
			if (window.getSelection()?.toString()) return
			if (event.key === 'c' || event.key === 'C') {
				event.preventDefault()
				setPanelOpen((prev) => !prev)
			}
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [annotateMode, exitAnnotateMode, panelOpen, panelLayout])

	// The properties drawer. Closed on every visit and local to this page: the item page keeps its
	// own saved open state and this one must not follow it. A phone opens it as a sheet.
	const [propertiesOpen, setPropertiesOpen] = useState(false)
	const [propertiesOpenMobile, setPropertiesOpenMobile] = useState(false)
	const propertiesExpanded = isMobile ? propertiesOpenMobile : propertiesOpen
	const menuButtonRef = useRef<HTMLButtonElement>(null)
	const toggleProperties = useCallback(() => {
		if (isMobile) setPropertiesOpenMobile((open) => !open)
		else setPropertiesOpen((open) => !open)
	}, [isMobile])
	const closeProperties = useCallback(() => {
		setPropertiesOpen(false)
		setPropertiesOpenMobile(false)
	}, [])
	// Closing the drawer (Escape, its close button, the phone backdrop) hands focus back to the
	// File actions button that opened it.
	const wasPropertiesExpanded = useRef(false)
	useEffect(() => {
		if (wasPropertiesExpanded.current && !propertiesExpanded) menuButtonRef.current?.focus()
		wasPropertiesExpanded.current = propertiesExpanded
	}, [propertiesExpanded])
	// Cmd/Ctrl+Shift+\ toggles the drawer, the same chord as on the item page. Shift makes the
	// backslash a pipe on most layouts, so both count.
	useEffect(() => {
		function onKeyDown(event: KeyboardEvent) {
			if (
				!(
					(event.metaKey || event.ctrlKey) &&
					event.shiftKey &&
					!event.altKey &&
					(event.key === '\\' || event.key === '|')
				)
			)
				return
			const target = event.target as HTMLElement | null
			if (
				target &&
				(target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
			)
				return
			event.preventDefault()
			toggleProperties()
		}
		document.addEventListener('keydown', onKeyDown)
		return () => document.removeEventListener('keydown', onKeyDown)
	}, [toggleProperties])

	const handlePinPlace = useCallback(
		(position: { x: number; y: number }, page: number | null) => {
			if (!file) return
			const draft = addDraft({
				fileId,
				page,
				positionDoc: position,
				body: '',
			})
			// Set panel visible so the user can see + edit the just-placed draft.
			setPanelOpen(true)
			// Emit the observability event with the resolved viewer variant so the
			// success metric can split by deck / mockup / single (spec
			// §Observability). Use the same detector the stage runs against.
			const html = file.encoding === 'utf8' ? file.content : decodeBase64Utf8(file.content)
			const variant = resolveViewerVariant({
				filename: file.name,
				html,
				override: variantOverride,
			})
			trackFileViewerPinPlaced({
				file_id: fileId,
				page: draft.page,
				variant: variant === 'deck' ? 'deck' : variant === 'mockup' ? 'mockup' : 'single',
			})
		},
		[addDraft, file, fileId, variantOverride],
	)

	const handlePostDraft = useCallback(
		(draft: FileCommentDraft) => {
			if (draft.body.trim().length === 0) return
			createComment.mutate(
				{
					body: draft.body,
					page: draft.page,
					positionDoc: draft.positionDoc,
					selector: draft.selector,
					textAnchor: draft.textAnchor,
					designMark: draft.designMark,
					attachments: draft.attachments ?? null,
					parentId: draft.parentId,
				},
				{
					onSuccess: () => {
						removeDraft(draft.tempId)
						// Below lg the panel is a modal sheet: left open, it covers the mockup and
						// takes the next tap. Closing it hands the mockup back for the next mark.
						if (panelLayout === 'sheet' && draft.designMark) setPanelOpen(false)
					},
				},
			)
		},
		[createComment, removeDraft, panelLayout],
	)

	// Design mode: a whole-element comment on an HTML mockup. Picking an element
	// and pressing Comment adds a draft that carries the element path, its text, where it sits and
	// the mockup page it was made on. The existing panel lists it and the existing Send posts it.
	const canWrite = useCanWrite()
	const designEnabled = !!file && isHtml(file.mimeType)
	const [designPageId, setDesignPageId] = useState<string | null>(null)
	// A file opens in Browse: the mockup works as built. Review is entered with the control or R,
	// and left with B or Esc. The mode is kept while the viewer stays on a file, never carried to
	// the next one.
	const designReview = designEnabled && annotateMode
	const setReview = useCallback(
		(on: boolean) => {
			setAnnotateMode(on)
			// Below lg the panel is a sheet over the mockup: opening it here would take the first tap.
			if (on && panelLayout === 'inline') setPanelOpen(true)
		},
		[setAnnotateMode, panelLayout],
	)
	const modeFileId = useRef<string | null>(null)
	useEffect(() => {
		if (modeFileId.current !== null && modeFileId.current !== fileId) setAnnotateMode(false)
		modeFileId.current = fileId
	}, [fileId, setAnnotateMode])
	// R toggles Review, B returns to Browse. Keys pressed inside the mockup frame come in as a
	// message instead (see onDesignMode below).
	useEffect(() => {
		if (!designEnabled || !canWrite) return
		function onKeyDown(event: KeyboardEvent) {
			if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return
			const target = event.target as HTMLElement | null
			if (
				target?.tagName === 'INPUT' ||
				target?.tagName === 'TEXTAREA' ||
				target?.isContentEditable
			)
				return
			if (event.key === 'r' || event.key === 'R') setReview(!annotateMode)
			else if (event.key === 'b' || event.key === 'B') setReview(false)
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [designEnabled, canWrite, annotateMode, setReview])
	const handleElementComment = useCallback(
		(mark: ElementMark) => {
			addDraft({
				fileId,
				page: null,
				positionDoc: mark.positionDoc,
				selector: mark.path,
				designMark: {
					kind: 'comment',
					pageId: mark.page.id,
					pageSource: mark.page.source,
					pageName: mark.page.name,
					elementText: mark.text,
					bounds: mark.bounds,
				},
				body: '',
			})
			setPanelOpen(true)
		},
		[addDraft, fileId],
	)

	// Edits, deletes and duplicates made in the mockup. The frame shows each one at once and names
	// it by an id; the draft carries it into the panel. Both maps tie the two together so Discard,
	// the toast and Ctrl or Cmd Z can put a change back in the frame as well as drop it from the list.
	const designApiRef = useRef<DesignFrameApi | null>(null)
	const draftByChange = useRef(new Map<string, string>())
	const changeByDraft = useRef(new Map<string, string>())
	const draftsRef = useRef(drafts)
	draftsRef.current = drafts
	const commentsRef = useRef(comments)
	commentsRef.current = comments

	// Items on a page of the mockup that is no longer there, and items whose element is gone from
	// their page. The frame reports the screens it has (data-screen) and answers every request to
	// show an item, so both are learned from it: a screen missing from the list is known at once,
	// any other page when an item is pressed and nothing leads to it.
	const [screenIds, setScreenIds] = useState<string[] | null>(null)
	const [failedPageIds, setFailedPageIds] = useState<ReadonlySet<string>>(() => new Set())
	const [missingElementIds, setMissingElementIds] = useState<ReadonlySet<string>>(() => new Set())
	const missingPageIds = useMemo(() => {
		const ids = new Set(failedPageIds)
		// A mockup that reports no screens is not one that marks them: leave those pages alone.
		if (screenIds && screenIds.length > 0) {
			const marks = [...comments.map((c) => c.designMark), ...drafts.map((d) => d.designMark)]
			for (const mark of marks) {
				if (mark?.pageId && mark.pageSource === 'data-screen' && !screenIds.includes(mark.pageId))
					ids.add(mark.pageId)
			}
		}
		return ids
	}, [failedPageIds, screenIds, comments, drafts])
	const handleDesignLocated = useCallback((result: DesignLocated) => {
		const item =
			commentsRef.current.find((c) => c.id === result.key) ??
			draftsRef.current.find((d) => d.tempId === result.key)
		const pageId = item?.designMark?.pageId
		const toggle = (prev: ReadonlySet<string>, id: string, on: boolean) => {
			if (prev.has(id) === on) return prev
			const next = new Set(prev)
			if (on) next.add(id)
			else next.delete(id)
			return next
		}
		if (pageId) setFailedPageIds((prev) => toggle(prev, pageId, !result.pageFound))
		setMissingElementIds((prev) =>
			toggle(prev, result.key, result.pageFound && !result.elementFound),
		)
	}, [])
	// The file hash from the moment the first change in the list was made. Send checks against it,
	// so a file revised in the meantime gives the "file changed" message and not a write onto the
	// wrong element.
	const fileRef = useRef(file)
	fileRef.current = file
	const baseHashRef = useRef<string | null>(null)
	const handleElementChange = useCallback(
		(change: ElementChange) => {
			const hasChanges = draftsRef.current.some((d) => changeByDraft.current.has(d.tempId))
			if (!hasChanges) baseHashRef.current = fileRef.current?.contentHash ?? null
			const clip = (text: string, n: number) =>
				text.length > n ? `${text.slice(0, n - 1)}…` : text
			const body =
				change.kind === 'edit'
					? i18n.t('route.changeText', {
							ns: 'fileview',
							oldText: clip(change.oldText, 200),
							newText: clip(change.newText, 200),
						})
					: change.kind === 'remove'
						? i18n.t('route.changeRemoved', { ns: 'fileview' })
						: i18n.t('route.changeDuplicated', { ns: 'fileview' })
			const draft = addDraft({
				fileId,
				page: null,
				positionDoc: change.positionDoc,
				selector: change.path,
				designMark: {
					kind: change.kind,
					pageId: change.page.id,
					pageSource: change.page.source,
					pageName: change.page.name,
					elementText: change.text,
					...(change.kind === 'edit' ? { oldText: change.oldText, newText: change.newText } : {}),
					bounds: change.bounds,
				},
				body,
			})
			draftByChange.current.set(change.id, draft.tempId)
			changeByDraft.current.set(draft.tempId, change.id)
			setPanelOpen(true)
		},
		[addDraft, fileId],
	)
	// Put one change back: in the frame, and out of the list.
	const handleRevertChange = useCallback(
		(changeId: string) => {
			designApiRef.current?.revert(changeId)
			const tempId = draftByChange.current.get(changeId)
			draftByChange.current.delete(changeId)
			if (tempId) {
				changeByDraft.current.delete(tempId)
				removeDraft(tempId)
			}
		},
		[removeDraft],
	)
	// Ctrl or Cmd Z: the latest change that is still in the list.
	const handleStepBackLastChange = useCallback(() => {
		const last = [...draftsRef.current].reverse().find((d) => changeByDraft.current.has(d.tempId))
		const changeId = last ? changeByDraft.current.get(last.tempId) : undefined
		if (changeId) handleRevertChange(changeId)
	}, [handleRevertChange])
	// Discard in the panel: a design change also goes back in the frame.
	const handleDiscardDraft = useCallback(
		(tempId: string) => {
			const changeId = changeByDraft.current.get(tempId)
			if (changeId) handleRevertChange(changeId)
			else removeDraft(tempId)
		},
		[handleRevertChange, removeDraft],
	)

	// Saves the round's edits, deletes and duplicates as one new version of the file. Returns an
	// error line, or null when it saved (or there was nothing to save). The round id marks a save
	// that already happened, so a retry after a failed round does not apply the changes twice.
	// `selectors` is where each design draft's element sits in the saved file (null: it was removed).
	// Paths are picked in the live frame before the changes, so a delete or a copy earlier on the
	// page would leave every later comment pointing one element off; send reads these instead.
	const savedForRound = useRef<string | null>(null)
	const savedSelectors = useRef(new Map<string, string | null>())
	const saveDesignChanges = useCallback(async (): Promise<{
		error: string | null
		selectors: Map<string, string | null>
	}> => {
		const none = new Map<string, string | null>()
		const changes = draftsRef.current.flatMap((d) =>
			d.designMark && d.designMark.kind !== 'comment' && d.selector
				? [{ draft: d, kind: d.designMark.kind, path: d.selector, newText: d.designMark.newText }]
				: [],
		)
		if (changes.length === 0) return { error: null, selectors: none }
		if (savedForRound.current === roundId) return { error: null, selectors: savedSelectors.current }
		if (!file || file.contentOmitted)
			return {
				error: i18n.t('route.cannotChange', { ns: 'fileview' }),
				selectors: none,
			}
		const source = file.encoding === 'utf8' ? file.content : decodeBase64Utf8(file.content)
		// Unsent drafts, and comments already saved with Save draft but not yet in a round.
		const marked = [
			...draftsRef.current.flatMap((d) =>
				d.designMark && d.selector ? [{ key: d.tempId, selector: d.selector }] : [],
			),
			...commentsRef.current.flatMap((c) =>
				c.designMark && c.selector && c.roundId === null && !c.textAnchor
					? [{ key: c.id, selector: c.selector }]
					: [],
			),
		]
		const applied = applyDesignChanges(
			source,
			changes.map(({ kind, path, newText }) => ({ kind, path, newText })),
			marked.map((m) => m.selector),
		)
		if (!applied.ok) {
			return {
				error: i18n.t('route.changesNotFound', { ns: 'fileview', count: applied.missing.length }),
				selectors: none,
			}
		}
		try {
			await updateFile.mutateAsync({
				id: fileId,
				data: {
					content: applied.html,
					encoding: 'utf8',
					if_match: baseHashRef.current ?? file.contentHash ?? undefined,
				},
			})
		} catch (err) {
			return {
				error:
					err instanceof ApiError && err.status === 409
						? i18n.t('route.fileChanged', { ns: 'fileview' })
						: i18n.t('route.saveFailed', { ns: 'fileview' }),
				selectors: none,
			}
		}
		const selectors = new Map<string, string | null>()
		marked.forEach((m, i) => selectors.set(m.key, applied.paths[i] ?? null))
		savedForRound.current = roundId
		savedSelectors.current = selectors
		baseHashRef.current = null
		return { error: null, selectors }
	}, [file, fileId, roundId, updateFile])

	const handleSendRound = useCallback(
		(targetObjectId: string) => {
			// Send-round is the ONLY point where the client-generated `roundId`
			// crosses the wire. All drafts on this file get stamped with this
			// same id transactionally on the server. Retries are safe: the
			// server upserts on `roundId` so a wobbly client can retry.
			//
			// Pre-flight: post any unsent local drafts as server rows and grab
			// their ids. The server's transactional round-send stamps every
			// commentId under the same roundId. If a draft is empty we skip it.
			const workflow = async () => {
				setSendPhase('sending')
				setSendError(null)
				const saved = await saveDesignChanges()
				if (saved.error) {
					setSendError(saved.error)
					setSendPhase('idle')
					return
				}
				// Comments saved earlier with Save draft still hold the path from before the edits.
				for (const row of comments) {
					if (row.roundId !== null || !saved.selectors.has(row.id)) continue
					const next = saved.selectors.get(row.id) ?? null
					if (next === row.selector) continue
					try {
						await updateComment.mutateAsync({ commentId: row.id, data: { selector: next } })
					} catch {
						setSendError(i18n.t('route.commentUpdateFailed', { ns: 'fileview' }))
						setSendPhase('idle')
						return
					}
				}
				const commentIds: string[] = []
				const postedTempIds: string[] = []
				for (const draft of drafts) {
					if (draft.body.trim().length === 0) continue
					// Text comments never go into a round: nothing hands the quote to an agent.
					if (draft.textAnchor) continue
					try {
						const posted = await createComment.mutateAsync({
							body: draft.body,
							page: draft.page,
							positionDoc: draft.positionDoc,
							selector: saved.selectors.has(draft.tempId)
								? saved.selectors.get(draft.tempId)
								: draft.selector,
							textAnchor: draft.textAnchor,
							designMark: draft.designMark,
							parentId: draft.parentId,
						})
						commentIds.push(posted.id)
						postedTempIds.push(draft.tempId)
						// Drop the local draft as soon as it is a server row, so a
						// failed send (or a later failed draft) can be retried without
						// posting this one twice.
						removeDraft(draft.tempId)
					} catch {
						setSendPhase('idle')
						return
					}
				}
				for (const row of comments) {
					if (row.roundId === null && !row.textAnchor) commentIds.push(row.id)
				}
				if (commentIds.length === 0) {
					setSendPhase('idle')
					return
				}
				const target = [...attachers, ...extraReceivers].find((a) => a.id === targetObjectId)
				// A picked agent that is already who the item or chat would wake changes nothing.
				const picked = receiver && receiver.id !== target?.driverId ? receiver : null
				// With nothing to land on (or a chat, which only its own agent can hear) the round goes
				// to the sender's direct chat with the picked agent.
				const viaDirectChat = picked !== null && (!target || target.kind === 'chat')
				try {
					await sendRound.mutateAsync({
						roundId,
						targetObjectId: viaDirectChat ? picked.id : targetObjectId,
						targetKind: viaDirectChat ? 'agent' : (target?.kind ?? 'object'),
						...(picked && !viaDirectChat ? { mentionAgentId: picked.id } : {}),
						commentIds,
						driverId: picked?.id ?? target?.driverId ?? null,
					})
					const driverId = picked?.id ?? target?.driverId
					const driver = driverId && actors ? actors.find((a) => a.id === driverId) : null
					setLockedDriverName(driver?.name ?? i18n.t('route.driverFallback', { ns: 'fileview' }))
					setLockedDriverType(
						picked
							? 'agent'
							: target?.driverType === 'agent'
								? 'agent'
								: target?.driverType === 'human'
									? 'human'
									: null,
					)
					setSendPhase('sent')
					completeRound(postedTempIds)
				} catch {
					setSendPhase('idle')
				}
			}
			void workflow()
		},
		[
			drafts,
			comments,
			createComment,
			updateComment,
			saveDesignChanges,
			sendRound,
			roundId,
			attachers,
			extraReceivers,
			receiver,
			actors,
			completeRound,
			removeDraft,
		],
	)

	// Highlights for the document editor: saved comments and unsent drafts that
	// carry a text anchor. Resolved ones stay clickable but lose their background.
	const textHighlights = useMemo<TextCommentHighlight[]>(() => {
		const saved: TextCommentHighlight[] = comments.flatMap((c) =>
			c.textAnchor && !c.parentId
				? [{ id: c.id, anchor: c.textAnchor, resolved: Boolean(c.resolvedAt) }]
				: [],
		)
		const unsent: TextCommentHighlight[] = drafts.flatMap((d) =>
			d.textAnchor && d.fileId === fileId ? [{ id: d.tempId, anchor: d.textAnchor }] : [],
		)
		return [...saved, ...unsent]
	}, [comments, drafts, fileId])

	const scrollNonce = useRef(0)
	// A card was clicked (or its quote): mark it and ask the editor for its highlight.
	const handleActivateComment = useCallback(
		(id: string, options?: { focus?: boolean }) => {
			setActiveCommentId(id)
			// An item made in design mode: show its page in the mockup and outline its element.
			const item =
				commentsRef.current.find((c) => c.id === id) ??
				draftsRef.current.find((d) => d.tempId === id)
			const mark = item?.designMark
			if (designEnabled && mark && item?.selector) {
				designApiRef.current?.goTo({
					key: id,
					pageId: mark.pageId,
					pageSource: mark.pageSource,
					path: item.selector,
				})
				// Below lg the panel is a sheet over the mockup; close it so the page can be seen.
				if (panelLayout === 'sheet') setPanelOpen(false)
				return
			}
			scrollNonce.current += 1
			setScrollRequest({ id, focus: options?.focus ?? false, nonce: scrollNonce.current })
		},
		[designEnabled, panelLayout],
	)
	// A highlight was clicked: mark its card, open the panel and bring the card into view.
	const handleHighlightClick = useCallback((id: string | null) => {
		setActiveCommentId(id)
		if (id) setPanelOpen(true)
	}, [])
	useEffect(() => {
		if (!activeCommentId || !panelOpen) return
		const frame = requestAnimationFrame(() => {
			document
				.getElementById(textCommentCardId(activeCommentId))
				?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
		})
		return () => cancelAnimationFrame(frame)
	}, [activeCommentId, panelOpen])

	const handleTextCompose = useCallback<TextCommentsContextValue['onCompose']>(
		({ anchor, position, body }) => {
			const draft = addDraft({
				fileId,
				page: null,
				positionDoc: position,
				textAnchor: anchor,
				body,
			})
			// Below lg the panel is a sheet that would cover the document right after
			// saving; the Comments count in the header already shows the new draft.
			if (panelLayout === 'inline') setPanelOpen(true)
			setActiveCommentId(draft.tempId)
		},
		[addDraft, fileId, panelLayout],
	)
	const handleOrphansChange = useCallback((ids: string[]) => setOrphanedIds(new Set(ids)), [])

	const textCommentsValue = useMemo<TextCommentsContextValue>(
		() => ({
			highlights: textHighlights,
			activeId: activeCommentId,
			onCompose: handleTextCompose,
			onHighlightClick: handleHighlightClick,
			onOrphansChange: handleOrphansChange,
			scrollRequest,
		}),
		[
			textHighlights,
			activeCommentId,
			handleTextCompose,
			handleHighlightClick,
			handleOrphansChange,
			scrollRequest,
		],
	)

	// Pins overlaid on the stage — every posted comment shows as a saved pin,
	// every unsent draft as a draft pin. Pins render only for the file
	// currently on screen; filtering by page happens inside the overlay.
	const stagePins = useMemo<StagePin[]>(() => {
		// A text edit, delete or duplicate is already visible in the mockup, so it gets no pin.
		const isChange = (mark: { kind: string } | null | undefined) =>
			!!mark && mark.kind !== 'comment'
		const fromComments: StagePin[] = comments
			.map((c, idx) => ({
				id: c.id,
				page: c.page,
				pageId: c.designMark?.pageId,
				positionDoc: c.positionDoc,
				kind: 'saved' as const,
				label: String(idx + 1),
				change: isChange(c.designMark),
			}))
			.filter((p) => !p.change)
			.map(({ change: _change, ...pin }) => pin)
		const fromDrafts: StagePin[] = drafts
			.filter((d) => d.fileId === fileId && !isChange(d.designMark))
			.map((d) => ({
				id: d.tempId,
				page: d.page,
				pageId: d.designMark?.pageId,
				positionDoc: d.positionDoc,
				kind: 'draft',
			}))
		return [...fromComments, ...fromDrafts]
	}, [comments, drafts, fileId])

	if (isLoading || error || !file) {
		const failed = !isLoading
		const is404 = error instanceof ApiError && error.status === 404
		return (
			<>
				<PageHeader
					scrollLocked
					crumb={{
						parentLabel: t('route.files'),
						parentTo: '/$workspaceId/files',
						parentParams: { workspaceId },
						label: failed
							? is404
								? t('route.notFoundCrumb')
								: t('route.loadFailedCrumb')
							: t('route.loading'),
					}}
					actions={
						// The button stays while the file loads, so the bar does not jump when it arrives.
						<Button
							variant="ghost"
							size="icon"
							className="size-8 text-muted-foreground max-md:size-11"
							aria-label={t('route.fileActions')}
							disabled
						>
							<MoreHorizontal size={14} />
						</Button>
					}
				/>
				<ViewerShell panelOpen={false} strip={null}>
					{failed ? (
						<FileLoadError notFound={is404} onRetry={() => void refetch()} />
					) : (
						<FileReadSkeleton />
					)}
				</ViewerShell>
			</>
		)
	}

	const askAboutFile = () => {
		const first = attachers[0]
		navigate({
			to: '/$workspaceId/chats/new',
			params: { workspaceId },
			search: {
				text: t('route.aboutFile', { name: file.name }),
				objectId: first?.id,
				objectTitle: first?.title,
				objectType: first?.type,
			},
		})
	}
	const author = actors?.find((a) => a.id === file.createdBy) ?? null

	const provenance = readMode ? null : (
		<ProvenanceStrip
			workspaceId={workspaceId}
			attachers={attachers}
			selectedTargetId={selectedTargetId}
			onSelectTarget={setSelectedTargetId}
		/>
	)
	// Tags sit under the provenance strip; a file with none adds no band.
	const strip =
		file.tags.length > 0 ? (
			<>
				{provenance}
				<FileTagChips file={file} />
			</>
		) : (
			provenance
		)

	// Both the inline panel (lg+ desktop) and the Sheet-wrapped panel (below lg)
	// take the same props; the only difference is `layout`. Build the shared
	// tail once so the responsive branch stays a shape-only choice.
	const commonPanelProps = {
		fileId,
		workspaceId,
		comments,
		drafts,
		filter,
		onFilterChange: setFilter,
		provenance: resolvedProvenance,
		sendState: {
			phase: sendPhase,
			lockedDriverName,
			lockedDriverType,
			error: sendError,
		},
		currentDesignPageId: designEnabled ? designPageId : undefined,
		missingDesignPageIds: designEnabled ? missingPageIds : undefined,
		missingDesignElementIds: designEnabled ? missingElementIds : undefined,
		onSendRound: handleSendRound,
		onSelectTarget: setSelectedTargetId,
		receiver,
		onReceiverChange: setReceiver,
		onUpdateDraftBody: updateDraftBody,
		onRemoveDraft: handleDiscardDraft,
		onPostDraft: handlePostDraft,
		onResolveComment: (c: (typeof comments)[number]) =>
			updateComment.mutate({ commentId: c.id, data: { resolved: true } }),
		onReopenComment: (c: (typeof comments)[number]) =>
			updateComment.mutate({ commentId: c.id, data: { resolved: false } }),
		textMode,
		activeCommentId,
		orphanedIds,
		onActivateComment: handleActivateComment,
		onClose: () => setPanelOpen(false),
		roundFilter: search.round ?? null,
		onClearRoundFilter: () =>
			navigate({
				search: (prev) => ({ ...prev, round: undefined }),
				params: (p) => p,
			}),
	} as const

	return (
		<>
			<PageHeader
				scrollLocked
				crumb={{
					parentLabel: t('route.files'),
					parentTo: '/$workspaceId/files',
					parentParams: { workspaceId },
					label: file.name,
				}}
				contentPush={!isMobile && propertiesOpen ? SIDEBAR_WIDTH : undefined}
				actions={
					<TopBarActions
						file={file}
						menuButtonRef={menuButtonRef}
						variantOverride={variantOverride}
						mockupPreset={mockupPreset}
						onVariantOverrideChange={setVariantOverride}
						onMockupPresetChange={setMockupPreset}
						onToggleComments={() => setPanelOpen((prev) => !prev)}
						onOpenProperties={toggleProperties}
						onOpenLinked={() => setLinkedOpen(true)}
						showAnnotate={!textMode}
						designLabel={designEnabled}
						annotateMode={annotateMode}
						onToggleAnnotate={() => {
							setAnnotateMode(!annotateMode)
							if (!annotateMode) setPanelOpen(true)
						}}
						onSetReview={setReview}
						mobileMode={isMobile}
						commentCount={
							textMode
								? comments.filter((c) => !c.resolvedAt).length +
									drafts.filter((d) => d.fileId === fileId).length
								: null
						}
					/>
				}
			/>
			<ViewerShell panelOpen={panelOpen} strip={strip}>
				<div className="flex min-h-0 flex-1 overflow-hidden">
					<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
						{isMobile && designEnabled && !textMode && (
							<div className="flex shrink-0 justify-center px-4 pb-2">
								<ModeControl review={annotateMode} disabled={!canWrite} onChange={setReview} />
							</div>
						)}
						{readMode ? (
							<FileReadView
								file={file}
								workspaceId={workspaceId}
								author={author}
								attachers={attachers}
								driverNames={driverNames}
								onOpenEditor={() => setEditing(true)}
								onAsk={askAboutFile}
							/>
						) : (
							<TextCommentsProvider value={textCommentsValue}>
								<ViewerStage
									file={file}
									variantOverride={variantOverride}
									mockupPreset={mockupPreset}
									annotateMode={annotateMode}
									pins={stagePins}
									onPinPlace={handlePinPlace}
									designEnabled={designEnabled}
									designMode={designReview}
									onDesignMode={(mode) => setReview(mode === 'review')}
									onPinOpen={handleHighlightClick}
									onElementComment={handleElementComment}
									onDesignPage={(page) => setDesignPageId(page.id)}
									onElementChange={handleElementChange}
									onDesignStepBack={handleStepBackLastChange}
									onDesignRevert={handleRevertChange}
									designApiRef={designApiRef}
									onDesignScreens={setScreenIds}
									onDesignLocated={handleDesignLocated}
								/>
							</TextCommentsProvider>
						)}
					</div>
					{panelOpen && panelLayout === 'inline' && (
						<ReviewPanel {...commonPanelProps} layout="inline" />
					)}
				</div>
			</ViewerShell>
			{panelLayout === 'sheet' && (
				<Sheet open={panelOpen} onOpenChange={setPanelOpen}>
					<SheetContent
						side={sheetSide}
						hideCloseButton
						data-review-panel-sheet
						data-sheet-side={sheetSide}
						className={cn(
							'flex flex-col p-0 gap-0',
							// Bottom sheet on mobile: cap to 85dvh (per apps/web/CLAUDE.md's
							// mobile sheet convention), full width, no left border.
							sheetSide === 'bottom' && 'inset-x-0 bottom-0 max-h-[85dvh] rounded-t-lg',
							// Right drawer on tablet: 344px wide (matches the inline spec).
							// `sm:max-w-sm` from the sheet variant is overridden here to
							// keep the drawer at the panel's spec width instead of the
							// primitive's default 384px.
							sheetSide === 'right' && 'w-[344px] sm:max-w-none',
						)}
						aria-label={t('route.reviewPanel')}
					>
						{/* Radix Sheet (built on Dialog) requires a Title node for
						    screen-reader users; the visible header lives inside
						    ReviewPanel's own filter row, so we render an sr-only
						    title here for a11y parity with ResponsivePopover. */}
						<SheetTitle className="sr-only">{t('route.reviewPanel')}</SheetTitle>
						<ReviewPanel {...commonPanelProps} layout="sheet" />
					</SheetContent>
				</Sheet>
			)}
			<Sheet open={linkedOpen} onOpenChange={setLinkedOpen}>
				<SheetContent side="right" className="w-[640px] max-w-full overflow-y-auto sm:max-w-none">
					<SheetTitle className="sr-only">{t('route.linkedItemsAndFiles')}</SheetTitle>
					<div className="pt-12">
						<LinkedObjectsForFile fileId={file.id} />
					</div>
				</SheetContent>
			</Sheet>
			<PropertiesSidebarProvider
				open={propertiesOpen}
				onOpenChange={(open) => (open ? setPropertiesOpen(true) : closeProperties())}
				openMobile={propertiesOpenMobile}
				onOpenMobileChange={(open) => (open ? setPropertiesOpenMobile(true) : closeProperties())}
			>
				<FilePropertiesSidebar
					file={file}
					authorName={author?.name ?? null}
					open={propertiesExpanded}
					onEscape={closeProperties}
				/>
			</PropertiesSidebarProvider>
		</>
	)
}

function ViewerShell({
	children,
	panelOpen: _panelOpen,
	strip,
}: {
	children: React.ReactNode
	panelOpen: boolean
	strip: React.ReactNode | null
}) {
	// The strip is a thin band under the top bar; below it the shell splits
	// stage + panel. `overflow-hidden` on the outer keeps scroll owned by the
	// stage's own viewport (spec §Route + shell: "the viewer owns internal
	// scroll").
	return (
		<div className="flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
			{strip}
			<div className="flex min-h-0 flex-1 overflow-hidden">{children}</div>
		</div>
	)
}

// Browse and Review, side by side. The current mode is always in view, with its label at every
// width. Browse is the mockup as built; Review is for marking it.
function ModeControl({
	review,
	disabled,
	onChange,
}: {
	review: boolean
	disabled: boolean
	onChange: (review: boolean) => void
}) {
	const { t } = useTranslation('fileview')
	const modes = [
		{
			id: 'browse',
			label: t('mode.browse'),
			hint: t('modeHint.browse'),
			key: 'B',
			Icon: MousePointer2,
			active: !review,
			position: 'rounded-r-none',
		},
		{
			id: 'review',
			label: t('mode.review'),
			hint: t('mode.reviewHint'),
			key: 'R',
			Icon: Crosshair,
			active: review,
			position: 'rounded-l-none border-l-0',
		},
	] as const
	return (
		<ViewerTooltip>
			<TooltipProvider delayDuration={300}>
				<fieldset
					aria-label={t('mode.label')}
					className="m-0 flex min-w-0 items-center border-0 p-0"
				>
					{modes.map(({ id, label, hint, key, Icon, active, position }) => (
						<Tooltip key={id}>
							<TooltipTrigger asChild>
								<Button
									variant="outline"
									size="sm"
									className={cn(
										'h-8 gap-1.5 max-md:h-11 max-md:min-w-11',
										position,
										active && 'bg-brand-subtle text-brand-subtle-foreground hover:bg-brand-subtle',
									)}
									onClick={() => onChange(id === 'review')}
									disabled={disabled}
									aria-pressed={active}
									data-testid={`mode-${id}`}
								>
									<Icon size={14} aria-hidden="true" />
									{label}
								</Button>
							</TooltipTrigger>
							<TooltipContent className="flex items-center gap-2 whitespace-nowrap">
								{hint}
								<kbd className="rounded border border-border bg-secondary px-1 font-mono text-[10px]">
									{key}
								</kbd>
							</TooltipContent>
						</Tooltip>
					))}
				</fieldset>
			</TooltipProvider>
		</ViewerTooltip>
	)
}

function TopBarActions({
	file,
	menuButtonRef,
	variantOverride,
	mockupPreset,
	onVariantOverrideChange,
	onMockupPresetChange,
	onToggleComments,
	onOpenProperties,
	onOpenLinked,
	showAnnotate,
	designLabel,
	annotateMode,
	onToggleAnnotate,
	onSetReview,
	mobileMode,
	commentCount,
}: {
	file: FileDetail
	menuButtonRef: React.Ref<HTMLButtonElement>
	variantOverride: ViewerVariantOverride
	mockupPreset: MockupViewportPreset
	onVariantOverrideChange: (next: ViewerVariantOverride) => void
	onMockupPresetChange: (next: MockupViewportPreset) => void
	onToggleComments: () => void
	onOpenProperties: () => void
	onOpenLinked: () => void
	// Files that open in the stage (HTML, decks, images) keep the Annotate button. A text-first
	// markdown file has none: people comment there by selecting text.
	showAnnotate: boolean
	// An HTML file has design mode: the Annotate button becomes Browse and Review.
	designLabel: boolean
	annotateMode: boolean
	onToggleAnnotate: () => void
	onSetReview: (on: boolean) => void
	// Below md the Browse and Review control sits in its own row above the stage, not in this bar:
	// two labelled buttons at tap size do not fit beside the file name and New chat.
	mobileMode: boolean
	// Only text-first markdown files know their comment count; for the rest it is null.
	commentCount: number | null
}) {
	const { t } = useTranslation('fileview')
	const canWrite = useCanWrite()
	const [signOpen, setSignOpen] = useState(false)
	return (
		<div className="flex items-center gap-1">
			{isPdf(file.mimeType) && canWrite && (
				<>
					<Button
						variant="ghost"
						size="sm"
						className="max-md:h-11"
						onClick={() => setSignOpen(true)}
						aria-label={t('files:sign.signThisPdf')}
					>
						<PenLine size={14} />
						<span className="hidden lg:inline">{t('files:sign.sign')}</span>
					</Button>
					<SignPdfDialog
						file={file}
						workspaceId={file.workspaceId}
						open={signOpen}
						onOpenChange={setSignOpen}
					/>
				</>
			)}
			{showAnnotate && designLabel && !mobileMode && (
				<>
					<ModeHint review={annotateMode} />
					<ModeControl review={annotateMode} disabled={!canWrite} onChange={onSetReview} />
				</>
			)}
			{showAnnotate && !designLabel && (
				<ViewerTooltip>
					<Button
						variant={annotateMode ? 'secondary' : 'ghost'}
						size="sm"
						className="max-md:h-11"
						onClick={onToggleAnnotate}
						disabled={!canWrite}
						aria-label={t('route.toggleAnnotate')}
						aria-pressed={annotateMode}
					>
						<MapPin size={14} className="md:hidden" />
						<span className="hidden lg:inline">{t('body.annotate')}</span>
					</Button>
				</ViewerTooltip>
			)}
			<FileActionsMenu
				file={file}
				buttonRef={menuButtonRef}
				commentCount={commentCount}
				onToggleComments={onToggleComments}
				onOpenProperties={onOpenProperties}
				onOpenLinked={onOpenLinked}
				variantOverride={variantOverride}
				mockupPreset={mockupPreset}
				onVariantOverrideChange={onVariantOverrideChange}
				onMockupPresetChange={onMockupPresetChange}
			/>
		</div>
	)
}
