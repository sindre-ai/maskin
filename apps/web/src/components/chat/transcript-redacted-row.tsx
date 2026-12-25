import { Link } from '@tanstack/react-router'
import { Lock } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/**
 * Where a message that held a key used to sit: one calm row that says what happened, in the
 * voice of the app and without the strikethrough (which means "removed"; the row is what
 * remains). After an Undo the row says the key is gone and drops the link.
 */
export function TranscriptRedactedRow({
	workspaceId,
	removed = false,
}: {
	workspaceId: string
	/** The key was undone: it is no longer in the Keychain. */
	removed?: boolean
}) {
	const { t } = useTranslation('chats')
	return (
		<div
			role="note"
			className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-[10px] border border-border bg-muted px-3 py-2 text-[13px] text-muted-foreground"
		>
			<Lock size={14} className="shrink-0" aria-hidden />
			<span>
				{removed
					? t('transcriptRedactedRow.theKeyWasRemovedFromYour')
					: t('transcriptRedactedRow.youSaidAKeyHere')}
			</span>
			{removed ? null : (
				<Link
					to="/$workspaceId/settings/keychain"
					params={{ workspaceId }}
					className="font-semibold text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					{t('transcriptRedactedRow.viewKey')}
				</Link>
			)}
		</div>
	)
}
