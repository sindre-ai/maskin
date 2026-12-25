import { Textarea } from '@/components/ui/textarea'
import { useDraftChange, useDraftEdit } from '@/hooks/use-draft-editor'
import { useObject } from '@/hooks/use-objects'
import { cn } from '@/lib/cn'
import { clearDraftEdit, setDraftEdit, spliceDraftText } from '@/lib/draft-edits'
import { queryKeys } from '@/lib/query-keys'
import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, type Ref, useEffect } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * How a draft's text box looks, edited or read. The text box and the read only box both take
 * this, so the card does not change look when the text is opened (see `DraftReadOnlyBox`).
 * The size is the shared Textarea's own (16px on a phone, so iOS does not zoom, 14px from md up);
 * a `text-[13px]` here never took effect on it.
 */
const DRAFT_BOX_CLASS =
	'min-h-24 w-full rounded-md border border-control bg-background px-3 py-2 text-base leading-[1.55] md:text-sm'

/**
 * The bare look, for a text that already sits in a frame of its own (the chat draft card): no
 * border, fill, minimum height or padding, so the frame is the one box.
 */
const DRAFT_BOX_BARE_CLASS = 'w-full text-base leading-[1.55] md:text-sm'
const DRAFT_EDIT_BARE_CLASS =
	'min-h-0 rounded-none border-0 bg-transparent p-0 shadow-none focus-visible:ring-0 focus-visible:ring-offset-0'

interface DraftReadOnlyBoxProps {
	text: string
	/** Cuts the text at about 12 lines (`lines` sets another count). Off draws all of it. */
	clamped?: boolean
	/** With `clamped`, cuts at this many lines instead of 12 (an approved draft shows 3). */
	lines?: number
	/** Fades the cut edge into the box. Only for text that is really cut. */
	fade?: boolean
	/** The text itself, not the padded box: its height against its own cut says whether it overflows. */
	textRef?: Ref<HTMLDivElement>
	/** No border, fill, minimum height or padding: the caller's frame is the box. */
	bare?: boolean
}

/**
 * A draft's text that cannot be edited here (or not yet), in the same box as the text box:
 * same border, padding, size and raw line breaks, with no markdown reflow, so opening the
 * text changes the height and nothing else.
 */
export function DraftReadOnlyBox({
	text,
	clamped = false,
	lines,
	fade = false,
	textRef,
	bare = false,
}: DraftReadOnlyBoxProps) {
	return (
		<div
			data-draft-box="read-only"
			className={cn('relative', bare ? DRAFT_BOX_BARE_CLASS : DRAFT_BOX_CLASS)}
		>
			<div
				ref={textRef}
				className={cn(
					'whitespace-pre-wrap break-words',
					clamped && 'overflow-hidden',
					clamped && lines === undefined && 'max-h-[12lh]',
				)}
				style={clamped && lines !== undefined ? { maxHeight: `${lines}lh` } : undefined}
			>
				{text}
			</div>
			{fade ? (
				<div
					aria-hidden
					data-draft-box-fade=""
					className={cn(
						'pointer-events-none absolute inset-x-0 h-6 bg-gradient-to-t from-background to-transparent',
						bare ? 'bottom-0' : 'bottom-px rounded-b-md',
					)}
				/>
			) : null}
		</div>
	)
}

/** Puts the caret at the end of the text once, when the box first appears. */
function focusAtEnd(el: HTMLTextAreaElement | null) {
	if (!el || el.dataset.focused) return
	el.dataset.focused = 'true'
	el.focus({ preventScroll: true })
	el.setSelectionRange(el.value.length, el.value.length)
}

/**
 * Whether the text of a draft can be changed where it stands: the object has been read, it is in
 * this workspace, and the draft's text can be told from the rest of the object. The same test
 * `DraftTextEditor` makes before it draws a box, so a hint about editing is never false.
 */
export function useDraftTextEditable(workspaceId: string, objectId: string | undefined): boolean {
	const { data: object } = useObject(objectId ?? '')
	if (!objectId || !object || object.workspaceId !== workspaceId) return false
	const content = object.content ?? ''
	const shown = (object.preview?.body ?? content).trim()
	return Boolean(shown) && spliceDraftText(content, shown, shown) !== null
}

interface DraftTextEditorProps {
	workspaceId: string
	objectId: string
	/** The text the card was handed, shown until the object has loaded. */
	fallback: string
	/** How the text reads when it cannot be edited here. */
	readOnly: (text: string) => ReactNode
	/** False draws the text read only. Defaults to true. */
	canEdit?: boolean
	/** The text box drops its own border, fill and padding because the caller's frame is the box. */
	bare?: boolean
	/** The caret goes to the end of the text as the box appears (a tap on the text of a post card). */
	focusOnOpen?: boolean
}

/**
 * A draft's text as a box, where the For You card and the chat card both let a person change
 * it before they approve. It shows what the object says now, so an agent's later edit appears
 * without a reload, and holds the person's own change (see `lib/draft-edits`) until they
 * approve, which saves it and approves the saved text. A draft whose object cannot be read, or
 * whose message cannot be told from the rest of its text, stays the read only text.
 */
export function DraftTextEditor({
	workspaceId,
	objectId,
	fallback,
	readOnly,
	canEdit = true,
	bare = false,
	focusOnOpen = false,
}: DraftTextEditorProps) {
	const { t } = useTranslation('leftovers')
	const { data: object } = useObject(objectId)
	const edit = useDraftEdit(objectId)
	const changedTo = useDraftChange(objectId)
	// A draft that changed under the person: the text the save found is shown at once, and the
	// object is read again so the card follows it from then on.
	const queryClient = useQueryClient()
	useEffect(() => {
		if (changedTo === undefined) return
		queryClient.invalidateQueries({ queryKey: queryKeys.objects.detail(objectId) })
	}, [changedTo, objectId, queryClient])
	const content = object?.content ?? ''
	const shown = (object?.preview?.body ?? content).trim()
	if (!canEdit || !object || object.workspaceId !== workspaceId || !shown) {
		return <>{readOnly(fallback)}</>
	}
	if (spliceDraftText(content, shown, shown) === null) return <>{readOnly(shown)}</>

	return (
		<div className="flex flex-col gap-1.5">
			{changedTo !== undefined ? (
				<p role="alert" className="text-xs text-destructive">
					{t('shared.draftEditor.changed')}
				</p>
			) : null}
			<Textarea
				autoResize
				aria-label={t('shared.draftEditor.editText')}
				ref={focusOnOpen ? focusAtEnd : undefined}
				value={edit ?? changedTo ?? shown}
				onChange={(event) => {
					const value = event.target.value
					if (value === shown) clearDraftEdit(objectId)
					else setDraftEdit(objectId, value)
				}}
				data-draft-box="edit"
				className={cn('resize-none', DRAFT_BOX_CLASS, bare && DRAFT_EDIT_BARE_CLASS)}
			/>
		</div>
	)
}
