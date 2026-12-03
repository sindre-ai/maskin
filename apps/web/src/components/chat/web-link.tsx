import { LinkedCardFace } from '@/components/chat/linked-card-face'
import { cn } from '@/lib/cn'
import {
	type LinkPreview,
	domainOf,
	webCardName,
	webCardState,
	webChipName,
	webChipText,
} from '@/lib/link-previews'
import { ArrowUpRight, Globe, X } from 'lucide-react'
import { type ReactNode, createContext, useContext, useState } from 'react'

/**
 * What a message tells its web links: the entries the server saved for it, when it was sent, and
 * whether the reader sent it (only the sender can remove a preview). MessageBubble provides it;
 * without one a link has no entry and is a chip.
 */
export interface WebLinkContextValue {
	previews: readonly LinkPreview[]
	sentAt: number | null
	now: number
	isSender: boolean
	/** Addresses whose preview was removed here, kept so Undo can bring the card back. */
	removedHere: ReadonlySet<string>
	remove(url: string): void
	undo(url: string): void
}

export const WebLinkContext = createContext<WebLinkContextValue | null>(null)

const CHIP_CLASS =
	'inline-flex max-w-full items-center gap-1 rounded-md bg-foreground/10 px-1.5 py-0.5 align-baseline font-medium text-foreground no-underline transition-colors hover:bg-foreground/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

/** An address in a sentence: globe, the address without its scheme cut at 30 characters, arrow. Opens in a new tab. */
export function WebLinkChip({ href }: { href: string }) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			title={href}
			aria-label={webChipName(href)}
			className={CHIP_CLASS}
		>
			<Globe size={12} aria-hidden className="shrink-0" />
			<span className="truncate">{webChipText(href)}</span>
			<ArrowUpRight size={12} aria-hidden className="shrink-0" />
		</a>
	)
}

/** A link the sender wrote words for: the words stay words, in the brand colour and underlined. */
export const WORDS_LINK_CLASS =
	'text-brand underline decoration-brand/40 underline-offset-2 hover:decoration-brand'

const CARD_SHELL =
	'group/web-card relative not-prose @container my-2 flex w-full max-w-[460px] flex-col rounded-xl border border-border bg-card transition-colors duration-180 ease-standard hover:border-border-hover'
const CARD_LINK =
	'flex flex-col rounded-xl p-3 no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
const FADE = 'motion-safe:animate-in motion-safe:fade-in motion-safe:duration-180'

function Bar({ className }: { className: string }) {
	return (
		<span
			aria-hidden="true"
			className={cn('block rounded bg-muted motion-safe:animate-pulse', className)}
		/>
	)
}

function SiteTile({ icon }: { icon?: string | null }) {
	return icon ? (
		<img src={icon} alt="" width={16} height={16} className="size-4 rounded-sm object-contain" />
	) : (
		<Globe size={14} aria-hidden />
	)
}

const TILE_CLASS = 'bg-secondary text-secondary-foreground'

function Thumbnail({ src }: { src: string }) {
	const [broken, setBroken] = useState(false)
	if (broken) return null
	return (
		<img
			src={src}
			alt=""
			loading="lazy"
			onError={() => setBroken(true)}
			className="size-16 shrink-0 rounded-md bg-muted object-cover max-md:size-12"
		/>
	)
}

/**
 * A web address on a line of its own, as a card. It reads the entry the server saved for the
 * address: loading, ready, no image or no preview. Never an error: a page that could not be read
 * is the one-row card and the link still works. The sender gets a Remove preview button.
 */
export function WebLinkCard({
	href,
	preview,
	className,
}: {
	href: string
	preview: LinkPreview
	/** Added to the shell, e.g. to change its width or margin. */
	className?: string
}) {
	const web = useContext(WebLinkContext)
	const state = webCardState(preview, web?.sentAt ?? null, web?.now ?? Date.now())
	const domain = domainOf(href)
	const shell = cn(CARD_SHELL, className)

	if (state === 'loading') {
		return (
			<output aria-label="Loading link preview" className={cn(shell, 'min-h-24 p-3')}>
				<span className="flex items-center gap-2">
					<span
						aria-hidden="true"
						className={cn('grid size-6 shrink-0 place-items-center rounded-md', TILE_CLASS)}
					>
						<Globe size={14} aria-hidden />
					</span>
					<span className="eyebrow min-w-0 truncate">{domain}</span>
				</span>
				<span className="mt-3 flex items-start gap-3">
					<span className="flex min-w-0 flex-1 flex-col gap-2">
						<Bar className="h-4 w-4/5" />
						<Bar className="h-3 w-full" />
					</span>
					<Bar className="size-16 shrink-0 rounded-md max-md:size-12" />
				</span>
			</output>
		)
	}

	const remove = web?.isSender ? (
		<button
			type="button"
			aria-label="Remove preview"
			title="Remove preview"
			onClick={() => web.remove(href)}
			className="absolute right-2 bottom-2 grid size-6 place-items-center rounded-md text-muted-foreground opacity-0 transition-opacity duration-180 hover:bg-accent hover:text-accent-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/web-card:opacity-100 any-pointer-coarse:opacity-100 max-md:size-8 max-md:opacity-100"
		>
			<X size={14} aria-hidden />
		</button>
	) : null

	if (state === 'none') {
		return (
			<span className={cn(shell, FADE)}>
				<a
					href={href}
					target="_blank"
					rel="noopener noreferrer"
					aria-label={webCardName(href, null)}
					className={cn(CARD_LINK, 'flex-row items-center gap-2 pr-10')}
				>
					<span
						aria-hidden="true"
						className={cn('grid size-6 shrink-0 place-items-center rounded-md', TILE_CLASS)}
					>
						<SiteTile icon={preview?.icon_url} />
					</span>
					<span className="flex min-w-0 flex-1 flex-col">
						<span className="truncate text-sm font-semibold leading-snug text-foreground">
							{domain}
						</span>
						<span className="truncate font-mono text-[11px] text-muted-foreground">
							{href.replace(/^https?:\/\//i, '')}
						</span>
					</span>
					<ArrowUpRight size={14} aria-hidden className="shrink-0 text-muted-foreground" />
				</a>
				{remove}
			</span>
		)
	}

	const title = preview?.title?.trim() || domain
	return (
		<span className={cn(shell, FADE)}>
			<a
				href={href}
				target="_blank"
				rel="noopener noreferrer"
				aria-label={webCardName(href, preview)}
				className={CARD_LINK}
			>
				<LinkedCardFace
					icon={<SiteTile icon={preview?.icon_url} />}
					tile={TILE_CLASS}
					eyebrow={domain}
					state={null}
					trailing={
						<ArrowUpRight size={14} aria-hidden className="shrink-0 text-muted-foreground" />
					}
					title={title}
					summary={preview?.description?.trim() || undefined}
					aside={
						state === 'ready' && preview?.image_url ? <Thumbnail src={preview.image_url} /> : null
					}
					footer={
						<span className={cn('min-w-0 truncate font-mono', remove && 'pr-8')}>
							{href.replace(/^https?:\/\//i, '')}
						</span>
					}
				/>
			</a>
			{remove}
		</span>
	)
}

/** The chip a preview left behind when the sender removed it, with "Preview removed." and Undo. */
export function WebLinkRemoved({ href }: { href: string }) {
	const web = useContext(WebLinkContext)
	return (
		<span className="my-1 flex flex-wrap items-center gap-x-2 gap-y-1">
			<WebLinkChip href={href} />
			<output className="text-xs text-muted-foreground">Preview removed.</output>
			<button
				type="button"
				onClick={() => web?.undo(href)}
				className="rounded text-xs font-medium text-brand underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:py-2"
			>
				Undo
			</button>
		</span>
	)
}

/**
 * The web link the message holds for an address, drawn from what the message knows: a card for an
 * address on a line of its own that has an entry, a chip otherwise. Words the sender linked
 * themselves stay words. `alone` is the caller's call (it reads the text around the address).
 */
export function WebLink({
	href,
	alone,
	words,
	children,
}: {
	href: string
	alone: boolean
	words: boolean
	children: ReactNode
}) {
	const web = useContext(WebLinkContext)
	if (words) {
		return (
			<a href={href} target="_blank" rel="noopener noreferrer" className={WORDS_LINK_CLASS}>
				{children}
			</a>
		)
	}
	const preview = web?.previews.find((p) => p.url === href) ?? null
	if (web?.removedHere.has(href) && alone) return <WebLinkRemoved href={href} />
	if (alone && preview && preview.status !== 'removed') {
		return <WebLinkCard href={href} preview={preview} />
	}
	return <WebLinkChip href={href} />
}
