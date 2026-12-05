import { Textarea } from '@/components/ui/textarea'
import { useDraftChange, useDraftEdit } from '@/hooks/use-draft-editor'
import { useObject } from '@/hooks/use-objects'
import { cn } from '@/lib/cn'
import { clearDraftEdit, setDraftEdit, spliceDraftText } from '@/lib/draft-edits'
import { queryKeys } from '@/lib/query-keys'
import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, type Ref, useEffect } from 'react'

/**
 * How a draft's text box looks, edited or read. The text box and the read only box both take
 * this, so the card does not change look when the text is opened (see `DraftReadOnlyBox`).
 * The size is the shared Textarea's own (16px on a phone, so iOS does not zoom, 14px from md up);
 * a `text-[13px]` here never took effect on it.
 */
const DRAFT_BOX_CLASS =
	'min-h-24 w-full rounded-md border border-control bg-background px-3 py-2 text-base leading-[1.55] md:text-sm'

interface DraftReadOnlyBoxProps {
	text: string
	/** Cuts the text at about 12 lines. Off draws all of it. */
	clamped?: boolean
	/** With `clamped`, cuts at this many lines instead of 12 (an approved draft shows 3). */
	lines?: number
	/** Fades the cut edge into the box. Only for text that is really cut. */
	fade?: boolean
	/** The text itself, not the padded box: its height against its own cut says whether it overflows. */
	textRef?: Ref<HTMLDivElement>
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
}: DraftReadOnlyBoxProps) {
	return (
		<div data-draft-box="read-only" className={cn('relative', DRAFT_BOX_CLASS)}>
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
					className="pointer-events-none absolute inset-x-0 bottom-px h-6 rounded-b-md bg-gradient-to-t from-background to-transparent"
				/>
			) : null}
		</div>
	)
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
}: DraftTextEditorProps) {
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
					This draft changed while you were editing it. Here is the new text; nothing was sent.
				</p>
			) : null}
			<Textarea
				autoResize
				aria-label="Edit the text"
				value={edit ?? changedTo ?? shown}
				onChange={(event) => {
					const value = event.target.value
					if (value === shown) clearDraftEdit(objectId)
					else setDraftEdit(objectId, value)
				}}
				data-draft-box="edit"
				className={cn('resize-none', DRAFT_BOX_CLASS)}
			/>
		</div>
	)
}
