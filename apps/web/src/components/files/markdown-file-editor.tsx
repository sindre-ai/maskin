import { EditorBanner } from '@/components/shared/editor-banner'
import { MarkdownContent } from '@/components/shared/markdown-content'
import { Button } from '@/components/ui/button'
import { type FileSaveClient, useMarkdownFileSave } from '@/hooks/use-markdown-file-save'
import { trackEvent } from '@/lib/analytics'
import { useChangeApplied } from '@/lib/change-applied-context'
import { captureEditorParseError } from '@/lib/editor-events'
import { textCommentCardId, useTextComments } from '@/lib/text-comments-context'
import type {
	CommentRequest,
	MarkdownEditorRef,
	MarkdownParseErrorInfo,
	TextCommentHighlight,
} from '@maskin/markdown/react/editor'
import { Check } from 'lucide-react'
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SourceView, type ViewMode, ViewToggle } from './file-body'
import { TextCommentCompose } from './text-comment-compose'

// Dynamic-imported so Tiptap never bundles into a read-only route (same split
// as MarkdownContent; the Vite chunk-name CI assertion enforces it). The document
// wrapper adds the slash menu, which the helper line under the file promises.
const MarkdownEditor = lazy(() =>
	import('@/components/shared/document-markdown-editor').then((m) => ({
		default: m.DocumentMarkdownEditor,
	})),
)

// English wording, kept for the tests; the screen shows the same text through t() in the person's language.
export const FILE_EDITOR_HELPER_LINE =
	'Edit anywhere. Type / for blocks, select text for formatting or to comment.'

export const READ_ONLY_FILE_BANNER =
	"This file is read-only here. Editing it could change parts you didn't touch."

const noop = () => undefined

// The editor mounts with the read view's typography (shared prose class), so
// Rendered looks the same before and after you start typing. Selects the editable
// root by attribute: the editor's own class name in this file would put the
// string into the main chunk, which assert-editor-chunk rejects. Direct child
// only: checklist rows hold their own contenteditable=false label.
const EDITOR_CLASS = '[&>[contenteditable]]:min-h-40 [&>[contenteditable]]:outline-none'

// The wrapper ring is the only focus cue while the file is editable: 2px
// brand-subtle inside, 3px brand outside, on a plain background (v2 File page).
const EDITOR_FOCUS_RING =
	'focus-within:bg-background focus-within:shadow-[0_0_0_2px_var(--color-brand-subtle),0_0_0_5px_var(--color-brand)]'

/** The editor's own saved form of a markdown text, for the "same as mine" check on a 409. */
async function editorSavedForm(text: string): Promise<string> {
	const { roundTrip } = await import('@maskin/markdown/roundtrip')
	return roundTrip(text)
}

export interface MarkdownFileEditorProps {
	fileId: string
	/** The file text as loaded. */
	text: string
	/** The content hash returned with the load, echoed as if_match on every save. */
	hash: string
	client: FileSaveClient
	/** False for viewers: they get the rendered document and no editor. */
	canEdit: boolean
}

/**
 * A markdown file in the viewer: the document is the editor on the Rendered
 * tab, Source shows the plain markdown read-only.
 */
export function MarkdownFileEditor({
	fileId,
	text,
	hash,
	client,
	canEdit,
}: MarkdownFileEditorProps) {
	const { t } = useTranslation('files')
	const [mode, setMode] = useState<ViewMode>('rendered')
	const [sourceText, setSourceText] = useState(text)
	const [readOnly, setReadOnly] = useState(false)
	const [refusedConstruct, setRefusedConstruct] = useState<string | null>(null)
	const editorRef = useRef<MarkdownEditorRef>(null)

	// Comments on selected text, when the file route provides them. The editor
	// only draws the highlights and offers the Comment action; the comments
	// themselves live in the route and the review panel.
	const textComments = useTextComments()
	const changeApplied = useChangeApplied()
	const [compose, setCompose] = useState<CommentRequest | null>(null)
	const savedHighlights = textComments?.highlights
	const highlights = useMemo<TextCommentHighlight[] | undefined>(() => {
		if (!savedHighlights) return undefined
		if (!compose) return savedHighlights
		// The passage being commented on stays marked while the compose box is open.
		return [...savedHighlights, { id: 'pending', anchor: compose.anchor, pending: true }]
	}, [savedHighlights, compose])
	const handleCommentRequest = useCallback((request: CommentRequest) => setCompose(request), [])
	const scrollRequest = textComments?.scrollRequest
	useEffect(() => {
		if (scrollRequest) {
			editorRef.current?.scrollToTextComment(scrollRequest.id, { focus: scrollRequest.focus })
		}
	}, [scrollRequest])

	const save = useMarkdownFileSave({
		client,
		initialText: text,
		initialHash: hash,
		readText: () => editorRef.current?.getMarkdown() ?? text,
		savedForm: editorSavedForm,
		onConflictShown: () =>
			trackEvent('editor_conflict_shown', {
				surface: 'file',
				entity_id: fileId,
				entity_type: 'file',
			}),
	})

	const handleParseError = useCallback((info: MarkdownParseErrorInfo) => {
		captureEditorParseError(info)
		if (info.reason === 'read_only_fallback') setReadOnly(true)
		if (info.reason === 'loss_check') setRefusedConstruct(info.construct ?? 'unknown')
	}, [])

	const handleModeChange = useCallback(
		(next: ViewMode) => {
			if (next === 'source') setSourceText(editorRef.current?.getMarkdown() ?? text)
			setMode(next)
		},
		[text],
	)

	const showSaved = save.showSaved && !readOnly
	// After a review, "Change applied" stands in the status line until the next autosave says "Saved".
	// Above the viewer early return so the hook count stays the same when the role finishes loading.
	const showChangeApplied = !!changeApplied?.applied
	const clearChangeApplied = changeApplied?.clear
	useEffect(() => {
		if (showSaved) clearChangeApplied?.()
	}, [showSaved, clearChangeApplied])

	// Viewers (and anyone whose role is not known yet) get the rendered document.
	if (!canEdit) {
		return (
			<div className="space-y-3">
				<div className="flex justify-end">
					<ViewToggle mode={mode} onChange={setMode} />
				</div>
				{mode === 'rendered' ? <MarkdownContent content={text} /> : <SourceView text={text} />}
			</div>
		)
	}

	return (
		<div className="space-y-3">
			{compose && textComments && (
				<TextCommentCompose
					request={compose}
					onSave={(body) => {
						textComments.onCompose({ anchor: compose.anchor, position: compose.position, body })
						setCompose(null)
						editorRef.current?.focus()
					}}
					onDiscard={() => {
						setCompose(null)
						editorRef.current?.focus()
					}}
				/>
			)}
			<div className="flex items-center justify-end gap-2">
				<output className="mr-auto flex items-center gap-1 text-xs text-muted-foreground">
					{showSaved ? (
						<>
							<Check size={14} /> {t('editor.saved')}
						</>
					) : (
						showChangeApplied && (
							<>
								<Check size={14} /> {t('editor.changeApplied')}
							</>
						)
					)}
				</output>
				<ViewToggle mode={mode} onChange={handleModeChange} />
			</div>

			{mode === 'source' && <SourceView text={sourceText} />}

			{/* The editor stays mounted behind the Source tab so edits, undo history
			    and the caret are not lost by looking at the source. */}
			<div className={mode === 'rendered' ? 'space-y-3' : 'hidden'}>
				{readOnly && <EditorBanner tone="info">{t('editor.readOnly')}</EditorBanner>}

				{save.status === 'conflict' && (
					<EditorBanner
						tone="danger"
						heading={t('editor.conflictHeading')}
						actions={
							<>
								<Button type="button" size="sm" onClick={save.loadNewVersion}>
									{t('editor.loadNew')}
								</Button>
								<Button type="button" variant="ghost" size="sm" onClick={save.copyMine}>
									{t('editor.copyMine')}
								</Button>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									className="text-destructive hover:bg-destructive/10 hover:text-destructive"
									onClick={save.keepMineAndOverwrite}
								>
									{t('editor.keepMine')}
								</Button>
							</>
						}
					>
						{t('editor.conflictBody')}
					</EditorBanner>
				)}

				{save.status === 'failed' && (
					<EditorBanner
						tone="danger"
						heading={t('editor.saveFailed')}
						actions={
							<Button type="button" size="sm" onClick={save.retry}>
								{t('editor.retry')}
							</Button>
						}
					>
						{t('editor.networkError')}
					</EditorBanner>
				)}

				{refusedConstruct && save.status === 'idle' && (
					<EditorBanner tone="danger" heading={t('editor.saveFailed')}>
						{t('editor.lossBody')}
					</EditorBanner>
				)}

				<div className={readOnly ? undefined : `rounded-lg px-2 py-1.5 ${EDITOR_FOCUS_RING}`}>
					<Suspense fallback={<MarkdownContent content={save.baseText} />}>
						<MarkdownEditor
							key={save.editorKey}
							ref={editorRef}
							value={save.baseText}
							preserveSource
							variant="document"
							className={EDITOR_CLASS}
							surface="file"
							objectId={fileId}
							onChange={noop}
							onEdit={save.markEdited}
							onParseError={handleParseError}
							textComments={highlights}
							activeTextCommentId={textComments?.activeId ?? null}
							onTextCommentRequest={textComments ? handleCommentRequest : undefined}
							onTextCommentClick={textComments?.onHighlightClick}
							onTextCommentsOrphaned={textComments?.onOrphansChange}
							textCommentDescribedBy={textCommentCardId}
						/>
					</Suspense>
				</div>

				{!readOnly && <p className="text-xs text-muted-foreground">{t('editor.helper')}</p>}
			</div>
		</div>
	)
}
