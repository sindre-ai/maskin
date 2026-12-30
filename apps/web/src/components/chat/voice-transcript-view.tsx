/**
 * The full Transcript view a call's summary card opens. The words come first: each line is
 * the text in the body colour with its time in the call at the left, and the speaker's name
 * sits once above a run of lines from the same person. A right-hand drawer from 700px up, a
 * full-screen page below.
 */

import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'
import { uiLocale } from '@/lib/ui-language'
import { formatCallClock } from '@/lib/voice-receipts'
import type { VoiceTranscriptEntry } from '@/lib/voice-transcript'
import type { TFunction } from 'i18next'
import type { RefObject } from 'react'
import { useTranslation } from 'react-i18next'

/** "12 min" for the subtitle; a call under a minute says so rather than reading "0 min". */
function formatCallLength(totalSeconds: number, t: TFunction): string {
	const minutes = Math.round(totalSeconds / 60)
	return minutes < 1
		? t('voiceTranscriptView.under1Min')
		: t('voiceTranscriptView.minutesShort', { minutes })
}

/** Consecutive lines from the same speaker, so the name is shown once per run. */
function groupBySpeaker(
	lines: VoiceTranscriptEntry[],
): { speaker: string; lines: VoiceTranscriptEntry[] }[] {
	const runs: { speaker: string; lines: VoiceTranscriptEntry[] }[] = []
	for (const line of lines) {
		const last = runs[runs.length - 1]
		if (last && last.speaker === line.speaker) last.lines.push(line)
		else runs.push({ speaker: line.speaker, lines: [line] })
	}
	return runs
}

export function VoiceTranscriptView({
	open,
	onOpenChange,
	lines,
	durationSeconds,
	agentName,
	startedAt,
	returnFocusTo,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	lines: VoiceTranscriptEntry[]
	durationSeconds?: number
	/** The agent on the call, named in the subtitle. */
	agentName?: string
	/** When the call took place, shown as a short date in the subtitle. */
	startedAt?: string
	/** What opened the view: it gets focus back when the view closes. */
	returnFocusTo?: RefObject<HTMLElement | null>
}) {
	const { t } = useTranslation('chats')
	const when = startedAt ? new Date(startedAt) : null
	const subtitle = [
		agentName
			? t('voiceTranscriptView.callWithName', { name: agentName })
			: t('voiceTranscriptView.call'),
		durationSeconds ? formatCallLength(durationSeconds, t) : null,
		when && !Number.isNaN(when.getTime())
			? when.toLocaleDateString(uiLocale(), { month: 'short', day: 'numeric' })
			: null,
	]
		.filter(Boolean)
		.join(' · ')
	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent
				side="right"
				// Full screen below 700px (the sheet's own sm:max-w-sm would cap it at
				// 384px from 640), a drawer from there up.
				className="flex w-full flex-col gap-0 p-0 sm:max-w-none min-[43.75rem]:max-w-md"
				aria-label={t('voiceTranscriptView.transcript')}
				onCloseAutoFocus={(e) => {
					if (!returnFocusTo?.current) return
					e.preventDefault()
					returnFocusTo.current.focus()
				}}
			>
				<header className="flex flex-col gap-1 px-5 pb-4 pt-6 pr-16">
					<SheetTitle className="text-xl font-semibold tracking-tight">
						{t('voiceTranscriptView.transcript')}
					</SheetTitle>
					<SheetDescription className="text-sm text-muted-foreground">{subtitle}</SheetDescription>
				</header>
				{lines.length === 0 ? (
					<p className="px-5 py-6 text-sm text-muted-foreground">
						{t('voiceTranscriptView.noSpokenLinesWereSaved')}
					</p>
				) : (
					<ol className="mx-5 flex flex-1 flex-col gap-4 overflow-y-auto border-t border-border pt-4 pb-6">
						{groupBySpeaker(lines).map((run) => (
							<li key={run.lines[0].id} className="flex flex-col gap-1">
								<p className="text-xs font-semibold text-muted-foreground">{run.speaker}</p>
								<ul className="flex flex-col gap-1.5">
									{run.lines.map((line) => (
										<li key={line.id} className="flex items-baseline gap-3">
											<span className="w-12 shrink-0 font-mono text-xs text-muted-foreground">
												{formatCallClock(line.t)}
											</span>
											<p className="min-w-0 text-[15px] leading-snug text-foreground">
												{line.text}
											</p>
										</li>
									))}
								</ul>
							</li>
						))}
					</ol>
				)}
			</SheetContent>
		</Sheet>
	)
}
