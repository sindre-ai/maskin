import { Button } from '@/components/ui/button'
import { cn } from '@/lib/cn'
import { Fragment, type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

// The page look of an opened chat card: the body is cut at about 12 lines
// with a fade and a Show all link, and a quiet line of properties sits above the title. Both the
// file card and the object card draw them from here, so the two cannot drift apart.

/**
 * A body cut at about 12 lines (the height the draft card uses), with a fade over the last 64px and
 * Show all / Show less under it. Whether the body is taller than the cut is measured, not counted,
 * because a wrapped paragraph is as many lines as it looks. A short body draws plainly, with no
 * fade and no link. Reopens clamped when `resetKey` changes (the text underneath changed).
 * While focus is inside the body (a click-to-edit body is open in its editor) the cut is lifted,
 * so the caret and what is typed below the fold are never hidden; it is cut again on blur.
 */
export function CardBodyClamp({
	children,
	resetKey,
	className,
	compact = false,
}: {
	children: ReactNode
	resetKey?: string
	className?: string
	/** Cut at about 6 lines and sit flush with the host's own padding (the handoff row). */
	compact?: boolean
}) {
	const { t } = useTranslation('leftovers')
	const [open, setOpen] = useState(false)
	const [editing, setEditing] = useState(false)
	const [overflowing, setOverflowing] = useState(false)
	const [openFor, setOpenFor] = useState(resetKey)
	const boxRef = useRef<HTMLDivElement>(null)
	const innerRef = useRef<HTMLDivElement>(null)

	// A different text starts clamped again.
	if (openFor !== resetKey) {
		setOpenFor(resetKey)
		setOpen(false)
	}

	// Measured only while clamped: once open (or while the editor holds focus) the box has no cut
	// to measure against, so it keeps the answer it had and Show less stays.
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the text changes
	useLayoutEffect(() => {
		const box = boxRef.current
		if (!box || open || editing) return
		const measure = () => setOverflowing(box.scrollHeight > box.clientHeight + 1)
		measure()
		const inner = innerRef.current
		if (!inner || typeof ResizeObserver === 'undefined') return
		// The box has a fixed height, so it is the text inside whose growth (an image, a font)
		// changes the answer.
		const observer = new ResizeObserver(measure)
		observer.observe(inner)
		return () => observer.disconnect()
	}, [open, editing, resetKey])

	const lifted = open || editing

	return (
		<div data-card-body="" className={className}>
			<div className="relative">
				<div
					ref={boxRef}
					className={cn(
						!compact && 'px-4 pt-4',
						!lifted && (compact ? 'max-h-32' : 'max-h-76'),
						!lifted && 'overflow-hidden',
					)}
					// Only focus inside the text counts: the Show all button sits outside this box, so
					// pressing it never keeps the cut lifted.
					onFocus={() => setEditing(true)}
					onBlur={(event) => {
						// Focus moving to another control inside the body (a toolbar button) is still editing.
						if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setEditing(false)
					}}
				>
					<div ref={innerRef} className={compact ? undefined : 'pb-4'}>
						{children}
					</div>
				</div>
				{overflowing && !lifted ? (
					<div
						aria-hidden
						data-card-body-fade=""
						className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-card to-transparent"
					/>
				) : null}
			</div>
			{overflowing || open ? (
				<div className={compact ? undefined : 'px-4 pb-2'}>
					<Button
						type="button"
						variant="link"
						size="sm"
						className="h-auto px-0 py-1 text-xs"
						aria-expanded={open}
						onClick={() => setOpen((value) => !value)}
					>
						{open ? t('shared.previewMeta.showLess') : t('shared.cardBody.showAll')}
					</Button>
				</div>
			) : null}
		</div>
	)
}

/** What a properties line draws: the items that hold something, in order. An empty one is dropped. */
export function presentCardProperties(items: ReadonlyArray<ReactNode | null | undefined | false>) {
	return items.filter(
		(item) => item !== null && item !== undefined && item !== false && item !== '',
	)
}

/**
 * One quiet line of a record's properties above its title: 12px, muted, items split by " · ",
 * wrapping on a phone and never cut. Draws nothing when the record holds none of them.
 */
export function CardPropertiesLine({
	items,
	className,
}: {
	items: ReadonlyArray<ReactNode | null | undefined | false>
	className?: string
}) {
	const present = presentCardProperties(items)
	if (present.length === 0) return null
	return (
		<div
			data-card-properties=""
			className={cn('flex flex-wrap gap-x-1 text-xs text-muted-foreground', className)}
		>
			{present.map((item, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a short fixed line; order is stable
				<Fragment key={index}>
					{index > 0 ? <span aria-hidden>·</span> : null}
					<span>{item}</span>
				</Fragment>
			))}
		</div>
	)
}
