import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useCanWrite } from '@/hooks/use-can-write'
import {
	type BulkEditCommitAction,
	type PlatformDevice,
	trackBulkEditCommit,
} from '@/lib/analytics'
import { cn } from '@/lib/cn'
import { Archive, Brackets, ExternalLink, Link, MessageSquare, Trash2, Type, X } from 'lucide-react'
import * as React from 'react'
import { useTranslation } from 'react-i18next'

export interface BulkActionBarOption {
	value: string
	label: string
}

export interface BulkActionBarOwnerOption {
	id: string
	name: string
}

export interface BulkActionBarProps {
	selectedCount: number
	statusOptions?: BulkActionBarOption[]
	ownerOptions?: BulkActionBarOwnerOption[]
	onStatusChange?: (status: string) => void
	onOwnerChange?: (actorId: string) => void
	/** Rows the current view has loaded — the ceiling `Select all` fills to. */
	totalCount?: number
	onSelectAll?: () => void
	/** Opens a new chat carrying the selected objects as references. */
	onAskAgent?: () => void
	onCopyLink?: () => void
	onCopyTitle?: () => void
	onCopyTitleAsLink?: () => void
	onOpenLinks?: () => void
	onAnswerAsks?: () => void
	askCount?: number
	onArchive?: () => void
	onDelete?: () => void
	onClear: () => void
}

// Resolve the device class powering `platform_device` on bulk_edit_commit.
// Uses a coarse `navigator.userAgent` check for iPhone/classic-iPad UAs, plus
// the standard iPadOS-13+ detection (UA reports as Mac, but exposes multi-touch —
// real desktop Macs report `maxTouchPoints === 0`). Deliberately NOT gated on
// viewport width: real iPads sit at 768px/1024px, the project's own ship-gate
// widths, so gating on a mobile-viewport check would misclassify them as desktop.
export function resolvePlatformDevice(): PlatformDevice {
	if (typeof navigator === 'undefined') return 'desktop'
	const ua = navigator.userAgent ?? ''
	if (/iPad|iPhone|iPod/.test(ua)) return 'ios'
	if (
		navigator.platform === 'MacIntel' &&
		typeof navigator.maxTouchPoints === 'number' &&
		navigator.maxTouchPoints > 1
	) {
		return 'ios'
	}
	if (/Android/i.test(ua)) return 'android'
	return 'desktop'
}

// Not necessarily an Element — a keydown dispatched at window/document targets
// a non-Element EventTarget, so narrow before touching DOM APIs.
function keyTarget(e: KeyboardEvent): HTMLElement | null {
	return e.target instanceof HTMLElement ? e.target : null
}

function isTypingTarget(target: HTMLElement | null): boolean {
	return !!(
		target?.isContentEditable ||
		(target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
	)
}

// The status and owner pickers live in this same bar. Radix renders their
// content as div/button — not INPUT/SELECT — and its typeahead does not stop
// propagation, so typing `e` to reach "evaluating" would otherwise land here
// as an unconfirmed bulk archive. The same goes for Esc closing them.
function isInsideOpenPopper(target: HTMLElement | null): boolean {
	return !!(
		target?.closest(
			'[data-radix-popper-content-wrapper],[role="menu"],[role="listbox"],[role="dialog"]',
		) || document.querySelector('[data-radix-popper-content-wrapper]')
	)
}

export function BulkActionBar({
	selectedCount,
	statusOptions = [],
	ownerOptions = [],
	totalCount = 0,
	onSelectAll,
	onAskAgent,
	onStatusChange,
	onOwnerChange,
	onCopyLink,
	onCopyTitle,
	onCopyTitleAsLink,
	onOpenLinks,
	onAnswerAsks,
	askCount = 0,
	onArchive,
	onDelete,
	onClear,
}: BulkActionBarProps) {
	const { t } = useTranslation('objects')
	const visible = selectedCount > 0
	// Selecting is reading; everything this bar does to the selection is a write.
	const canWrite = useCanWrite()
	const [confirmOpen, setConfirmOpen] = React.useState(false)
	// Bump these keys after each pick so the Selects remount and don't latch onto
	// the last-chosen value — otherwise re-selecting the same status/owner on a
	// new row selection wouldn't refire onValueChange.
	const [statusKey, setStatusKey] = React.useState(0)
	const [ownerKey, setOwnerKey] = React.useState(0)

	const emitCommit = React.useCallback(
		(action: BulkEditCommitAction) => {
			trackBulkEditCommit({
				selected_count: selectedCount,
				action,
				platform_device: resolvePlatformDevice(),
			})
		},
		[selectedCount],
	)

	// Mockup 5036–5039: with rows selected, `a` selects all and `e` archives.
	// Both are bare letters, so they must never fire while the user is typing.
	const canSelectAll = !!onSelectAll && totalCount > selectedCount
	React.useEffect(() => {
		if (!visible) return
		// Radix closes a Select on Esc from a capture listener on document, and
		// React may unmount its content before this bubble listener runs. Decide
		// whether Esc belongs to a popper or a text field in the capture phase,
		// while that popper is still mounted.
		let escapeClaimed = false
		const onEscapeCapture = (e: KeyboardEvent) => {
			if (e.key !== 'Escape') return
			const target = keyTarget(e)
			escapeClaimed = isTypingTarget(target) || isInsideOpenPopper(target)
		}
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				if (!confirmOpen && !escapeClaimed && !e.defaultPrevented) onClear()
				return
			}
			if (confirmOpen || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return
			const target = keyTarget(e)
			if (isTypingTarget(target) || isInsideOpenPopper(target)) return
			if (e.key === 'a' && canSelectAll) {
				e.preventDefault()
				onSelectAll?.()
				return
			}
			if (e.key === 'e' && onArchive && canWrite) {
				e.preventDefault()
				emitCommit('archive')
				onArchive()
			}
		}
		window.addEventListener('keydown', onEscapeCapture, true)
		window.addEventListener('keydown', onKey)
		return () => {
			window.removeEventListener('keydown', onEscapeCapture, true)
			window.removeEventListener('keydown', onKey)
		}
	}, [visible, confirmOpen, onClear, canSelectAll, onSelectAll, onArchive, emitCommit, canWrite])

	// Close the confirm dialog automatically when the selection is cleared.
	React.useEffect(() => {
		if (!visible && confirmOpen) setConfirmOpen(false)
	}, [visible, confirmOpen])

	const copyLinkLabel = t('list.bulk.copyLink', { count: selectedCount })
	const copyTitleLabel = t('list.bulk.copyTitle', { count: selectedCount })
	const copyTitleAsLinkLabel = t('list.bulk.copyTitleAsLink', { count: selectedCount })
	const copyTitleAsLinkMarkdownLabel = t('list.bulk.copyTitleAsLinkMarkdown', {
		count: selectedCount,
	})
	const openLinksLabel = t('list.bulk.openLinks', { count: selectedCount })

	return (
		<TooltipProvider delayDuration={150}>
			<section
				aria-label={t('list.bulk.region')}
				aria-hidden={!visible}
				inert={!visible || undefined}
				className={cn(
					'fixed left-1/2 bottom-10 z-50 -translate-x-1/2',
					'flex w-[calc(100%-2rem)] max-w-[44rem] items-center gap-2',
					'rounded-xl border border-border bg-popover px-3 py-2 shadow-lg',
					'transition-[transform,opacity] duration-200 ease-out',
					visible
						? 'pointer-events-auto opacity-100 translate-y-0'
						: 'pointer-events-none opacity-0 translate-y-4',
				)}
			>
				<div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
					<span
						className="inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-full bg-accent px-2 text-xs font-medium text-accent-foreground"
						aria-label={t('list.bulk.selectedAria', { count: selectedCount })}
					>
						{selectedCount}
					</span>
					<span className="hidden text-sm text-muted-foreground sm:inline">
						{t('list.bulk.selected')}
					</span>

					{canSelectAll && (
						<button
							type="button"
							onClick={onSelectAll}
							title={t('list.bulk.selectAllTitle')}
							className="shrink-0 whitespace-nowrap text-xs font-semibold text-brand hover:underline"
						>
							{t('list.bulk.selectAll', { count: totalCount })}
						</button>
					)}

					<div className="mx-1 h-5 w-px shrink-0 bg-border" aria-hidden="true" />

					{onAskAgent && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="shrink-0"
							onClick={onAskAgent}
							title={t('list.bulk.askAgentTitle')}
						>
							<MessageSquare className="size-4" />
							{t('list.bulk.askAgent')}
						</Button>
					)}

					{onAnswerAsks && askCount > 0 && (
						<ViewerTooltip>
							<Button
								type="button"
								size="sm"
								className="shrink-0"
								disabled={!canWrite}
								onClick={onAnswerAsks}
								aria-label={t('list.bulk.answerAsksAria', { count: askCount })}
							>
								{t('list.bulk.answerAsks', { count: askCount })}
							</Button>
						</ViewerTooltip>
					)}

					{onStatusChange && statusOptions.length > 0 && (
						<ViewerTooltip>
							<Select
								key={`status-${statusKey}`}
								onValueChange={(value) => {
									emitCommit('status_change')
									onStatusChange(value)
									setStatusKey((k) => k + 1)
								}}
								disabled={!canWrite}
							>
								<SelectTrigger
									size="pill"
									aria-label={t('list.bulk.setStatus')}
									className="data-[placeholder]:text-foreground"
								>
									<SelectValue placeholder={t('list.bulk.status')} />
								</SelectTrigger>
								<SelectContent>
									{statusOptions.map((opt) => (
										<SelectItem key={opt.value} value={opt.value}>
											{opt.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</ViewerTooltip>
					)}

					<ViewerTooltip>
						<Select
							key={`owner-${ownerKey}`}
							onValueChange={(value) => {
								if (onOwnerChange) {
									emitCommit('owner_change')
									onOwnerChange(value)
								}
								setOwnerKey((k) => k + 1)
							}}
							disabled={ownerOptions.length === 0 || !onOwnerChange || !canWrite}
						>
							<SelectTrigger
								size="pill"
								aria-label={t('list.bulk.setDriver')}
								className="data-[placeholder]:text-foreground"
							>
								<SelectValue placeholder={t('list.bulk.driver')} />
							</SelectTrigger>
							<SelectContent>
								{ownerOptions.map((opt) => (
									<SelectItem key={opt.id} value={opt.id}>
										{opt.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</ViewerTooltip>

					<div className="ml-auto flex shrink-0 items-center gap-1">
						{onCopyLink && (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										type="button"
										variant="outline"
										size="icon"
										className="size-8"
										onClick={() => {
											emitCommit('copy')
											onCopyLink()
										}}
										aria-label={copyLinkLabel}
									>
										<Link className="size-4" />
									</Button>
								</TooltipTrigger>
								<TooltipContent>{copyLinkLabel}</TooltipContent>
							</Tooltip>
						)}
						{onCopyTitle && (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										type="button"
										variant="outline"
										size="icon"
										className="size-8"
										onClick={() => {
											emitCommit('copy')
											onCopyTitle()
										}}
										aria-label={copyTitleLabel}
									>
										<Type className="size-4" />
									</Button>
								</TooltipTrigger>
								<TooltipContent>{copyTitleLabel}</TooltipContent>
							</Tooltip>
						)}
						{onCopyTitleAsLink && (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										type="button"
										variant="outline"
										size="icon"
										className="size-8"
										onClick={() => {
											emitCommit('copy')
											onCopyTitleAsLink()
										}}
										aria-label={copyTitleAsLinkLabel}
									>
										<Brackets className="size-4" />
									</Button>
								</TooltipTrigger>
								<TooltipContent>{copyTitleAsLinkMarkdownLabel}</TooltipContent>
							</Tooltip>
						)}
						{onOpenLinks && (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										type="button"
										variant="outline"
										size="icon"
										className="size-8"
										onClick={() => {
											emitCommit('copy')
											onOpenLinks()
										}}
										aria-label={openLinksLabel}
									>
										<ExternalLink className="size-4" />
									</Button>
								</TooltipTrigger>
								<TooltipContent>{openLinksLabel}</TooltipContent>
							</Tooltip>
						)}
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					{onArchive && (
						<ViewerTooltip>
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
								disabled={!canWrite}
								onClick={() => {
									emitCommit('archive')
									onArchive()
								}}
								aria-label={t('list.bulk.archiveSelected')}
								title={t('list.bulk.archiveTitle')}
							>
								<Archive className="size-4" />
								{t('list.bulk.archive')}
							</Button>
						</ViewerTooltip>
					)}
					{onDelete && (
						<ViewerTooltip>
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="text-destructive hover:bg-destructive/10 hover:text-destructive"
								disabled={!canWrite}
								onClick={() => setConfirmOpen(true)}
								aria-label={t('list.bulk.deleteSelected')}
							>
								<Trash2 className="size-4" />
								{t('shared:action.delete')}
							</Button>
						</ViewerTooltip>
					)}
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className="size-8 rounded-full"
						onClick={onClear}
						aria-label={t('list.bulk.clearSelection')}
					>
						<X className="size-4" />
					</Button>
				</div>
			</section>

			<Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('list.bulk.deleteTitle', { count: selectedCount })}</DialogTitle>
						<DialogDescription>{t('list.bulk.deleteBody')}</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button type="button" variant="outline" onClick={() => setConfirmOpen(false)}>
							{t('shared:action.cancel')}
						</Button>
						<Button
							type="button"
							variant="destructive"
							onClick={() => {
								setConfirmOpen(false)
								if (onDelete) {
									emitCommit('delete')
									onDelete()
								}
							}}
						>
							{t('shared:action.delete')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</TooltipProvider>
	)
}
