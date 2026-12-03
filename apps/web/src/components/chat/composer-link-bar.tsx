import { LinkAddressForm } from '@/components/chat/composer-format-bar'
import { cn } from '@/lib/cn'
import type { ComposerLinkRect } from '@maskin/markdown/react/composer'
import { ExternalLink, Link as LinkIcon, Pencil, Unlink } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

/** How long the bar stays after it opens, unless the pointer or focus is in it. */
export const LINK_BAR_CLOSE_MS = 5000

export interface ComposerLinkBarState {
	href: string
	/** Where the linked words are on screen when the bar opened. */
	anchor: ComposerLinkRect
	/** A new number for each opening, so a second paste restarts the 5 seconds. */
	opening: number
}

const iconButton =
	'inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:size-11'

/**
 * The bar that opens over words the box just linked (or a link the person clicked): the address
 * and Open, Edit and Remove. Edit swaps in the format bar's link field. It floats above the words
 * (at most 340px wide, kept inside the form) and is a strip across the box on a phone. It closes
 * after 5 seconds, on Escape, or when the caret leaves the link (the box tells the host), and the
 * host brings it back with a new opening.
 *
 * It sits after the box in the page, so Tab moves from the box into it; it is placed over the
 * words with CSS. `announcement` is read aloud politely and stays after the bar closes.
 */
export function ComposerLinkBar({
	state,
	announcement,
	onClose,
	onApply,
	onRemove,
}: {
	state: ComposerLinkBarState | null
	announcement: string
	/** Closes the bar. `refocus` puts the caret back in the box (Escape, Edit done). */
	onClose: (refocus: boolean) => void
	onApply: (href: string) => void
	onRemove: () => void
}) {
	return (
		<>
			<output className="sr-only">{announcement}</output>
			{state ? (
				<OpenBar
					key={state.opening}
					state={state}
					onClose={onClose}
					onApply={onApply}
					onRemove={onRemove}
				/>
			) : null}
		</>
	)
}

function OpenBar({
	state,
	onClose,
	onApply,
	onRemove,
}: {
	state: ComposerLinkBarState
	onClose: (refocus: boolean) => void
	onApply: (href: string) => void
	onRemove: () => void
}) {
	const [editing, setEditing] = useState(false)
	const ref = useRef<HTMLDivElement>(null)
	const [style, setStyle] = useState<{ left: number; bottom: number } | null>(null)
	// Pointer or focus inside pauses the countdown; leaving starts it again from the full 5 seconds.
	const [inside, setInside] = useState(false)

	// Over the words: the bar's left edge at the words, kept inside the form it is placed in.
	useLayoutEffect(() => {
		const bar = ref.current
		const parent = bar?.offsetParent
		if (!bar) return
		// Placed in nothing measurable (a test, a hidden form): show it where the words are.
		if (!parent) return setStyle({ left: Math.max(0, state.anchor.left), bottom: 0 })
		const box = parent.getBoundingClientRect()
		const width = Math.min(bar.offsetWidth, box.width)
		const left = Math.max(0, Math.min(state.anchor.left - box.left, box.width - width))
		setStyle({ left, bottom: box.bottom - state.anchor.top + 6 })
	}, [state.anchor])

	useEffect(() => {
		if (inside || editing) return
		const timer = setTimeout(() => onClose(false), LINK_BAR_CLOSE_MS)
		return () => clearTimeout(timer)
	}, [inside, editing, onClose])

	return (
		<fieldset
			ref={ref}
			aria-label="Link"
			style={style ? { left: style.left, bottom: style.bottom } : { visibility: 'hidden' }}
			className={cn(
				'absolute z-20 m-0 w-max min-w-0 max-w-[340px] rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-md',
				'motion-safe:animate-in motion-safe:fade-in motion-safe:duration-180',
				// A phone gets a strip across the box instead of a bar over the words.
				'max-md:!left-0 max-md:right-0 max-md:w-full max-md:max-w-none',
			)}
			onPointerEnter={() => setInside(true)}
			onPointerLeave={() => setInside(false)}
			onFocus={() => setInside(true)}
			onBlur={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setInside(false)
			}}
			onKeyDown={(e) => {
				if (e.key === 'Escape') {
					e.preventDefault()
					e.stopPropagation()
					onClose(true)
				}
			}}
		>
			{editing ? (
				<div className="p-2">
					<LinkAddressForm
						initial={state.href}
						selectOnFocus
						insideForm
						onApply={(href) => {
							setEditing(false)
							onApply(href)
						}}
						onRemove={onRemove}
						onEscape={() => setEditing(false)}
					/>
				</div>
			) : (
				<div className="flex items-center gap-1">
					<LinkIcon size={14} aria-hidden className="ml-2 shrink-0 text-muted-foreground" />
					<span className="min-w-0 flex-1 truncate font-mono text-xs" title={state.href}>
						{state.href}
					</span>
					<a
						href={state.href}
						target="_blank"
						rel="noopener noreferrer"
						aria-label="Open link"
						title="Open link"
						className={iconButton}
					>
						<ExternalLink size={14} aria-hidden />
					</a>
					<button
						type="button"
						aria-label="Edit link"
						title="Edit link"
						className={iconButton}
						onClick={() => setEditing(true)}
					>
						<Pencil size={14} aria-hidden />
					</button>
					<button
						type="button"
						aria-label="Remove link"
						title="Remove link"
						className={iconButton}
						onClick={onRemove}
					>
						<Unlink size={14} aria-hidden />
					</button>
				</div>
			)}
		</fieldset>
	)
}
