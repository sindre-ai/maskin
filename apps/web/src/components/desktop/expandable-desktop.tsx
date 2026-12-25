import { DesktopViewer } from '@/components/desktop/desktop-viewer'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { type ComputerViewFrom, createComputerViewFlow } from '@/lib/computer-view-flow'
import { Minimize2 } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

// The popup zooms and slides in for 200ms (ui/dialog). noVNC fits the picture to
// its container when it connects, so connecting mid-animation fits a size that is
// still changing and the picture then re-fits in steps. Wait it out.
const DIALOG_SETTLE_MS = 260

/**
 * A live view of one agent's computer that can be expanded into a popup. Shared by
 * the agent page and the "act on my computer" card in chat, so both behave alike.
 *
 * Only one connection is ever open: while the popup is up, the inline slot steps
 * aside. The caller decides WHEN to show it (it connects as soon as it mounts), so a
 * page can keep from waking a computer just because it was opened.
 */
export function ExpandableDesktop({
	workspaceId,
	agentId,
	agentName,
	onOpenAgent,
	actions,
	from,
	controlLine = false,
}: {
	workspaceId: string
	agentId: string
	agentName: string
	/** Where this view sits, for the analytics flow (mode changes only). */
	from: ComputerViewFrom
	onOpenAgent?: (agentId: string) => void
	/** Buttons shown under the view, inline and in the popup (the chat's Done). */
	actions?: ReactNode
	/**
	 * One line above the picture that says who has control, with the one button that switches it.
	 * While `actions` is set the agent is waiting for the person, so the line says that and `actions`
	 * (Done) takes the button's place instead of sitting under the picture.
	 */
	controlLine?: boolean
}) {
	const { t } = useTranslation('leftovers')
	const [expanded, setExpanded] = useState(false)
	const [settled, setSettled] = useState(false)
	// Held here, not in the viewer, so the line above the picture can read and flip it.
	const [controlling, setControlling] = useState(false)
	// One flow for the whole view: the inline picture and the popup share it.
	const [flow] = useState(() => createComputerViewFlow(from))

	useEffect(() => {
		flow.opened()
		return () => flow.closed()
	}, [flow])

	useEffect(() => {
		if (!expanded) {
			setSettled(false)
			// Control belongs to the popup: closing it hands the computer back.
			setControlling(false)
			return
		}
		const timer = setTimeout(() => setSettled(true), DIALOG_SETTLE_MS)
		return () => clearTimeout(timer)
	}, [expanded])

	// The popup's top row, next to the dialog's own close button: the chat's Done, then minimize.
	const popupEnd = (
		<>
			{/* Same height as the rest of the row, so the popup's top bar stays one slim line. */}
			{actions ? <div className="[&_button]:h-7 sm:[&_button]:h-6">{actions}</div> : null}
			<Button
				variant="ghost"
				size="icon"
				className="size-7 sm:size-6"
				aria-label={t('home.desktop.expand.closePopup')}
				onClick={() => setExpanded(false)}
			>
				<Minimize2 size={15} />
			</Button>
		</>
	)

	const lifted = controlLine ? { controlling, onControllingChange: setControlling } : {}

	return (
		<>
			{controlLine && (
				<div className="flex min-h-11 items-center justify-between gap-3 rounded-xl border border-border bg-card px-3 py-2">
					<p aria-live="polite" className="min-w-0 text-[12.5px] text-muted-foreground">
						{actions
							? t('home.desktop.expand.waiting', { name: agentName })
							: controlling
								? t('home.desktop.expand.youControl')
								: t('home.desktop.expand.agentControls', { name: agentName })}
					</p>
					{actions ?? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="shrink-0 max-md:h-11"
							onClick={() => {
								if (controlling) {
									setControlling(false)
									return
								}
								setControlling(true)
								setExpanded(true)
							}}
						>
							{controlling ? t('home.desktop.expand.handBack') : t('home.desktop.takeControl')}
						</Button>
					)}
				</div>
			)}
			{!expanded && (
				<div className="flex min-w-0 flex-col gap-2">
					{/* The picture is a preview only: the whole card is one button that opens
					    the popup, where the controls live. */}
					<div className="min-w-0 overflow-hidden rounded-2xl">
						<DesktopViewer
							workspaceId={workspaceId}
							agentId={agentId}
							variant="preview"
							onOpen={() => setExpanded(true)}
							onOpenAgent={onOpenAgent}
							flow={flow}
							{...lifted}
						/>
					</div>
					<p className="text-center text-sm text-muted-foreground">
						{t('home.desktop.expand.screen', { name: agentName })}
					</p>
					{actions && !controlLine ? <div className="flex justify-center">{actions}</div> : null}
				</div>
			)}

			{expanded && (
				<div className="flex flex-col items-center gap-3 rounded-lg border bg-card px-4 py-8 text-center">
					<p className="text-sm text-muted-foreground">
						{t('home.desktop.expand.openInPopup', { name: agentName })}
					</p>
					<Button variant="outline" size="sm" onClick={() => setExpanded(false)}>
						{t('home.desktop.expand.bringBack')}
					</Button>
				</div>
			)}

			<Dialog open={expanded} onOpenChange={setExpanded}>
				{/* As wide as the screen allows while the 16:9 picture plus the top row still fit
				    the height, so the picture never needs to scroll. The 3rem is the top row, the 4px
				    padding and a little air above and below the popup. On a phone the popup is pinned
				    to the top and runs edge to edge. */}
				<DialogContent
					closeClassName="sm:right-2 sm:top-2"
					className="gap-2 p-3 pt-2.5 max-sm:top-0 max-sm:w-full max-sm:max-w-none max-sm:translate-y-0 max-sm:rounded-none max-sm:border-x-0 max-sm:border-t-0 max-sm:px-0 sm:gap-1 sm:p-1 sm:max-w-[min(98vw,calc((100dvh_-_3rem)*16/9))]"
				>
					<DialogTitle className="sr-only">
						{t('home.desktop.expand.computer', { name: agentName })}
					</DialogTitle>
					<DialogDescription className="sr-only">
						{t('home.desktop.expand.liveView', { name: agentName })}
					</DialogDescription>
					{/* min-w-0: the dialog is a grid, and a grid item will not shrink below its
					    content (the 1600px noVNC canvas) unless told it may. */}
					<div className="min-w-0">
						{settled ? (
							<DesktopViewer
								workspaceId={workspaceId}
								agentId={agentId}
								onOpenAgent={onOpenAgent}
								variant="immersive"
								flow={flow}
								toolbarEnd={popupEnd}
								{...lifted}
							/>
						) : (
							<div className="flex min-w-0 flex-col gap-2 sm:gap-1">
								<div className="flex h-7 items-center justify-end gap-2 pr-5 max-sm:pl-3 max-sm:pr-8 sm:h-6 sm:pr-7">
									{popupEnd}
								</div>
								<div
									className="aspect-video w-full rounded-lg border bg-muted max-sm:rounded-none max-sm:border-0"
									aria-hidden
								/>
							</div>
						)}
					</div>
				</DialogContent>
			</Dialog>
		</>
	)
}
