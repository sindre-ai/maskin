import { Button } from '@/components/ui/button'
import { type ClipboardRfb, copyFromDesktop, pasteToDesktop } from '@/lib/desktop-clipboard'
import i18n from '@/lib/i18n'
import { ClipboardCopy, ClipboardPaste } from 'lucide-react'
import type { RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

/**
 * Paste (browser clipboard to the computer) and Copy (what the computer last
 * copied to the browser clipboard). Shown only while the person is in control.
 * The browser lets a page touch the clipboard only from a click, hence buttons.
 * With a keyboard, Ctrl/Cmd+V and Ctrl/Cmd+C do this and these are the fallback:
 * `copyOnly` leaves out Paste, which the keys do everywhere.
 */
export function DesktopClipboardButtons({
	rfbRef,
	remoteText,
	copyOnly = false,
	rounded = false,
}: {
	rfbRef: RefObject<ClipboardRfb | null>
	/** The text the computer last copied; empty until something is copied there. */
	remoteText: string
	copyOnly?: boolean
	rounded?: boolean
}) {
	const { t } = useTranslation('leftovers')
	const className = rounded ? 'rounded-full' : undefined

	async function paste() {
		const rfb = rfbRef.current
		if (!rfb) return
		const result = await pasteToDesktop(rfb)
		if (!result.ok) toast.error(result.message)
	}

	async function copy() {
		const result = await copyFromDesktop(remoteText)
		if (result.ok) toast.success(i18n.t('home.desktop.clipboard.copied', { ns: 'leftovers' }))
		else toast.error(result.message)
	}

	return (
		<>
			{!copyOnly && (
				<Button
					variant="outline"
					size="sm"
					className={className}
					aria-label={t('home.desktop.clipboard.pasteAria')}
					onClick={() => void paste()}
				>
					<ClipboardPaste size={15} />
					<span className="hidden sm:inline">{t('home.desktop.clipboard.paste')}</span>
				</Button>
			)}
			<Button
				variant="outline"
				size="sm"
				className={className}
				aria-label={t('home.desktop.clipboard.copyAria')}
				title={remoteText ? undefined : t('home.desktop.clipboard.copyFirst')}
				disabled={!remoteText}
				onClick={() => void copy()}
			>
				<ClipboardCopy size={15} />
				<span className="hidden sm:inline">{t('home.desktop.clipboard.copy')}</span>
			</Button>
		</>
	)
}
