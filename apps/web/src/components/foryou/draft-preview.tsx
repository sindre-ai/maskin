import { DraftTextEditor, useDraftTextEditable } from '@/components/shared/draft-text-editor'
import { FilePreview } from '@/components/shared/file-preview'
import { ObjectPreviewMeta } from '@/components/shared/object-preview-meta'
import {
	SocialPostCard,
	isPostPreview,
	withoutMediaDetails,
} from '@/components/shared/social-post-card'
import type { LatestMentionDecisionDraft } from '@/lib/api'
import { cn } from '@/lib/cn'
import { NO_PICTURE_MESSAGE, overLimitMessage, useDraftPostLimit } from '@/lib/post-limit'
import { useTranslation } from 'react-i18next'

interface DraftPreviewProps {
	workspaceId: string
	draft: LatestMentionDecisionDraft
}

/**
 * The message an agent proposes to send, shown above the decision buttons so the
 * reader sees exactly what Send would send. Always the whole message, never folded:
 * approving text you could not read in full is not approving it. The text is a box the person can change where it stands; the change is saved and approved
 * when they take the sending option (see `approveDraftText`). Renders nothing without text, so a
 * draft the feed could not fill never shows as an empty box.
 *
 * A card about a file (an HTML page, a document, a picture) shows the file itself, open, in
 * the same place: the reader decides on what the file looks like, not on its name.
 */
export function DraftPreview({ workspaceId, draft }: DraftPreviewProps) {
	const { t } = useTranslation('objects')
	const postLimit = useDraftPostLimit(draft)
	if (draft.file) {
		return (
			<FilePreview
				workspaceId={workspaceId}
				fileId={draft.file.id}
				meta={{
					name: draft.file.name,
					mimeType: draft.file.mime_type,
					sizeBytes: draft.file.size_bytes,
				}}
				defaultExpanded
				className="mt-0"
			/>
		)
	}

	const body = draft.body?.trim()
	if (!body) return null

	// A post's text sits inside the post card, which is the box, so the text box drops its own frame.
	const isPost = isPostPreview(draft.preview)
	const textBox = draft.object_id ? (
		<DraftTextEditor
			workspaceId={workspaceId}
			objectId={draft.object_id}
			fallback={body}
			bare={isPost}
			readOnly={(text) => <DraftText text={text} />}
		/>
	) : (
		<DraftText text={body} />
	)

	return (
		<section
			aria-label={draft.label ?? t('foryou.draft.label')}
			className="flex max-w-[58ch] flex-col gap-1.5 rounded-lg border border-border bg-muted/40 px-3 py-2.5"
		>
			<div className="flex items-baseline gap-2">
				<span className="eyebrow shrink-0">{draft.label ?? t('foryou.draft.label')}</span>
				{draft.to && !draft.preview ? (
					<span className="min-w-0 truncate text-[12px] text-muted-foreground">
						{t('foryou.draft.to', { to: draft.to })}
					</span>
				) : null}
			</div>
			{draft.preview ? <ObjectPreviewMeta preview={withoutMediaDetails(draft.preview)} /> : null}
			{draft.preview && isPost ? (
				// A social post shows as the network draws it, with its pictures. The text stays whole
				// and unfolded, as for every draft here: the person reads all of it before approving.
				<>
					<SocialPostCard preview={draft.preview} workspaceId={workspaceId} ringOnFocus>
						{textBox}
					</SocialPostCard>
					{draft.object_id ? (
						<PostEditHint workspaceId={workspaceId} objectId={draft.object_id} />
					) : null}
					{postLimit.lacksPicture ? (
						<p role="alert" className="text-xs text-warning">
							{NO_PICTURE_MESSAGE}
						</p>
					) : null}
				</>
			) : (
				textBox
			)}
			{postLimit.limit !== null ? (
				// The network's own limit, counted as the person types. Over it, the card cannot be approved.
				<div
					data-post-limit=""
					className={cn(
						'text-right text-xs tabular-nums',
						postLimit.over > 0 ? 'text-destructive' : 'text-muted-foreground',
					)}
				>
					{postLimit.over > 0 ? (
						<span role="alert" className="mr-2">
							{overLimitMessage(postLimit.over)}
						</span>
					) : null}
					{`${postLimit.length} / ${postLimit.limit}`}
				</div>
			) : null}
		</section>
	)
}

/** Says the text is a box when it is one: the hint is never shown for a post that cannot be edited. */
function PostEditHint({ workspaceId, objectId }: { workspaceId: string; objectId: string }) {
	const { t } = useTranslation('objects')
	if (!useDraftTextEditable(workspaceId, objectId)) return null
	return (
		<p data-post-edit-hint="" className="text-xs text-muted-foreground">
			{t('foryou.draft.editHint')}
		</p>
	)
}

function DraftText({ text }: { text: string }) {
	return <p className="whitespace-pre-wrap text-[13px] leading-[1.55] text-foreground">{text}</p>
}
