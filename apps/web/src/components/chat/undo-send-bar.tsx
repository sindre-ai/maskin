import { Button } from '@/components/ui/button'
import { useTranslation } from 'react-i18next'

/** Sits above the message box while a sent message is held: Undo takes it back into the box. */
export function UndoSendBar({ onUndo }: { onUndo: () => void }) {
	const { t } = useTranslation('chats')
	return (
		<output className="mb-2 flex items-center justify-between gap-3 rounded-lg border border-border bg-muted px-3 py-1 text-sm text-foreground">
			<span>{t('undoSendBar.sending')}</span>
			<Button type="button" variant="ghost" size="sm" onClick={onUndo}>
				{t('undoSendBar.undo')}
			</Button>
		</output>
	)
}
