import { outsideChatLinkedCards } from '@/components/chat/linked-object-preview'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import type { ObjectResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { ChevronRight } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MarkdownContent } from '../shared/markdown-content'
import { SocialPostCard, isPostPreview } from '../shared/social-post-card'
import { getDocumentFold, getEvidence } from './object-detail-fixtures'
import { ObjectEvidenceBlock } from './object-evidence-block'

/**
 * The document body: the lead paragraph, the doc blocks, the fold pill and the
 * evidence cards (mockup 1105–1136). Custom fields are deliberately not here —
 * the mockup keeps them in the properties drawer's CUSTOM FIELDS section
 * (1447–1455), so rendering them twice was drift.
 */
export function ObjectDetailBody({
	object,
	workspaceId,
	onContentChange,
}: {
	object: ObjectResponse
	workspaceId: string
	/** Wire this to make the document body editable in place, the way the
	 *  pre-v2 surface did. Omitted by read-only hosts (the MCP-app embed). */
	// Passed straight to MarkdownContent#onChange: may return a promise whose
	// rejection reopens the editor with the draft intact.
	onContentChange?: (content: string) => unknown
}) {
	const { t } = useTranslation('objects')
	const fold = getDocumentFold(object)
	const evidence = getEvidence(object)
	const showsPostCard = Boolean(object.preview && isPostPreview(object.preview))
	const body = (
		<MarkdownContent
			content={object.content ?? ''}
			size="doc"
			// Trailing ! so the cap beats the editor prose class, which sets max-w-none.
			className="max-w-[75ch]!"
			editable={Boolean(onContentChange)}
			onChange={onContentChange}
			editorLabel={t('detail.body.description')}
			preserveSource
			surface="description"
			objectId={object.id}
			// Links draw as chips here too; in the live editor the one the cursor touches stays plain text.
			linkedCards={outsideChatLinkedCards(workspaceId, 'chips')}
		/>
	)

	return (
		// The mockup runs the body at the document scale and holds it to a 75ch
		// measure (1105–1122); sections below it sit on the same column.
		<div className="mt-4 flex flex-col gap-3.5">
			{/* A social post draft shows as the network draws it, with its pictures, above the
			    document that holds the copy and its header. */}
			{object.preview && isPostPreview(object.preview) ? (
				<PostPreviewBlock preview={object.preview} workspaceId={workspaceId} />
			) : null}
			{/* Editable when the host wires a commit handler — an empty body still
			    renders the editor so a new item can be written into, which a
			    truthy-content guard alone would make impossible. When the post card shows,
			    the card is the one place the post reads, so the body folds under Item notes. */}
			{object.content || onContentChange ? (
				showsPostCard ? (
					<FoldPill title={t('detail.body.notes')}>{body}</FoldPill>
				) : (
					body
				)
			) : null}

			{fold && <DocumentFold fold={fold} workspaceId={workspaceId} />}

			{evidence.length > 0 && <ObjectEvidenceBlock evidence={evidence} />}
		</div>
	)
}

function PostPreviewBlock({
	preview,
	workspaceId,
}: {
	preview: NonNullable<ObjectResponse['preview']>
	workspaceId: string
}) {
	return (
		<div data-post-preview="" className="max-w-[560px]">
			<SocialPostCard preview={preview} workspaceId={workspaceId}>
				<p className="whitespace-pre-wrap break-words text-[14px] leading-[1.55] text-foreground">
					{preview.body}
				</p>
			</SocialPostCard>
			{preview.warnings.map((warning) => (
				<p key={warning} role="alert" className="pt-1.5 text-[12.5px] text-warning">
					{warning}
				</p>
			))}
		</div>
	)
}

function DocumentFold({
	fold,
	workspaceId,
}: {
	fold: { title: string; markdown: string }
	workspaceId: string
}) {
	return (
		<FoldPill title={fold.title}>
			<MarkdownContent
				content={fold.markdown}
				linkedCards={outsideChatLinkedCards(workspaceId, 'chips')}
			/>
		</FoldPill>
	)
}

/** A collapsed row: the pill is the only thing showing until it is opened. */
function FoldPill({ title, children }: { title: string; children: ReactNode }) {
	const [open, setOpen] = useState(false)

	return (
		<Collapsible open={open} onOpenChange={setOpen}>
			{/* Rounded pill trigger, mockup 1124–1126. */}
			<CollapsibleTrigger className="inline-flex h-7 items-center gap-1.5 rounded-full border border-border bg-background px-3 text-[11.5px] font-semibold text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground">
				{title}
				<ChevronRight
					size={12}
					aria-hidden="true"
					className={cn('transition-transform', open && 'rotate-90')}
				/>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<div className="mt-3">{children}</div>
			</CollapsibleContent>
		</Collapsible>
	)
}
