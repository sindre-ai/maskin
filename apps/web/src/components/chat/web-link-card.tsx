import { LinkedCardFace } from '@/components/chat/linked-card-face'
import { cn } from '@/lib/cn'
import type { WebLink } from '@/lib/linked-objects'
import {
	type LinkPreview,
	PREVIEW_WAIT_MS,
	isReadyPreview,
	previewFor,
	webAddressText,
	webChipText,
} from '@/lib/web-links'
import { ArrowUpRight, Globe, X } from 'lucide-react'
import { type ReactNode, createContext, useContext, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * What the cards and chips of one message need to know: the previews the server saved on it, when
 * it was sent (a card waits for its preview only while the message is new), and, for the sender,
 * how to take a preview off or put it back. Provided by the message; outside one, a link has no
 * saved preview and no remove button.
 */
export interface LinkPreviewContextValue {
	previews?: readonly LinkPreview[]
	/** When the message was sent, in milliseconds. Absent: the message is old. */
	sentAt?: number
	/** Set only for the sender. */
	setStatus?: (url: string, status: 'removed' | 'ready') => void
}

export const LinkPreviewContext = createContext<LinkPreviewContextValue>({})

const NEW_TAB = { target: '_blank', rel: 'noopener noreferrer' } as const

const CARD_SHELL =
	'not-prose @container group/web-card relative my-2 flex w-full max-w-[460px] flex-col rounded-xl border border-border bg-card transition-colors duration-180 ease-standard hover:border-border-hover has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-ring'
const CARD_LINK =
	'flex min-w-0 gap-3 rounded-xl p-3 text-left no-underline focus-visible:outline-none'
const CHIP =
	'not-prose whitespace-nowrap rounded-md bg-foreground/10 px-[0.4em] font-medium text-foreground no-underline box-decoration-clone transition-colors duration-180 ease-standard hover:bg-foreground/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
const TILE = 'bg-secondary text-secondary-foreground'

/** A loading bar made of spans, so a card inside a paragraph stays valid HTML. */
function Bar({ className }: { className: string }) {
	return (
		<span
			aria-hidden="true"
			className={cn('block animate-pulse rounded bg-muted motion-reduce:animate-none', className)}
		/>
	)
}

/** The tile of a card: the page's own icon when the server saved one, else the globe. */
function SiteTile({ icon }: { icon?: string | null }) {
	const [broken, setBroken] = useState(false)
	if (icon && !broken) {
		return (
			<img
				src={icon}
				alt=""
				width={14}
				height={14}
				className="size-3.5 rounded-sm object-contain"
				onError={() => setBroken(true)}
			/>
		)
	}
	return <Globe size={14} aria-hidden />
}

/** The thumbnail on the right of the text: 64px, 48px on a phone. A broken picture is left out. */
function Thumbnail({ src }: { src: string }) {
	const [broken, setBroken] = useState(false)
	if (broken) return null
	return (
		<img
			src={src}
			alt=""
			loading="lazy"
			className="size-16 shrink-0 self-start rounded-lg border border-border-subtle object-cover max-md:size-12"
			onError={() => setBroken(true)}
		/>
	)
}

/** Whether the card is still waiting for the server's preview: a message sent a moment ago has none yet. */
function useWaiting(hasPreview: boolean, sentAt: number | undefined): boolean {
	const remaining = (): number =>
		sentAt === undefined || hasPreview
			? 0
			: Math.min(PREVIEW_WAIT_MS, Math.max(0, PREVIEW_WAIT_MS - (Date.now() - sentAt)))
	const [waiting, setWaiting] = useState(() => remaining() > 0)
	// biome-ignore lint/correctness/useExhaustiveDependencies: remaining() reads the same two inputs
	useEffect(() => {
		const left = remaining()
		setWaiting(left > 0)
		if (left <= 0) return
		const timer = setTimeout(() => setWaiting(false), left)
		return () => clearTimeout(timer)
	}, [hasPreview, sentAt])
	return waiting
}

/** An address on the web, inside a sentence or after its preview was removed: globe, address, arrow. */
export function WebLinkChip({ link }: { link: WebLink }) {
	const { t } = useTranslation('chats')
	return (
		<a
			href={link.address}
			{...NEW_TAB}
			title={link.address}
			aria-label={t('webLinkCard.addressOpensInNewTab', { address: webAddressText(link.address) })}
			className={CHIP}
		>
			<Globe
				size="0.85em"
				aria-hidden
				className="mr-[0.4em] inline-block align-middle text-muted-foreground"
			/>
			{webChipText(link.address)}
			<ArrowUpRight
				size="0.85em"
				aria-hidden
				className="ml-[0.2em] inline-block align-middle text-muted-foreground"
			/>
		</a>
	)
}

/**
 * A web address on a line of its own, drawn from the preview the server saved on the message.
 * No preview yet on a new message: a skeleton. A page with nothing to show, a refusal or a wait
 * past six seconds: one row with the domain and the address. Never an error, and the link always
 * works. A removed preview is a chip, with Undo for the sender.
 */
export function WebLinkCard({ link, className }: { link: WebLink; className?: string }) {
	const { t } = useTranslation('chats')
	const { previews, sentAt, setStatus } = useContext(LinkPreviewContext)
	const preview = previewFor(previews, link.address)
	const waiting = useWaiting(preview !== undefined, sentAt)

	if (preview?.status === 'removed') {
		return (
			<span className="flex flex-wrap items-baseline gap-x-2">
				<WebLinkChip link={link} />
				{setStatus ? (
					<span className="text-[12.5px] text-muted-foreground">
						{t('webLinkCard.previewRemoved')}{' '}
						<button
							type="button"
							onClick={() => setStatus(preview.url, 'ready')}
							className="rounded-sm text-brand underline underline-offset-2 hover:text-brand-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							{t('webLinkCard.undo')}
						</button>
					</span>
				) : null}
			</span>
		)
	}

	if (!preview && waiting) {
		return (
			<output
				data-linked-card=""
				aria-label={t('webLinkCard.loadingLinkPreview')}
				className={cn(CARD_SHELL, 'min-h-24 gap-2 p-3', className)}
			>
				<span className="flex items-center gap-2">
					<span
						aria-hidden="true"
						className={cn('grid size-6 shrink-0 place-items-center rounded-md', TILE)}
					>
						<Globe size={14} aria-hidden />
					</span>
					<span className="eyebrow min-w-0 truncate">{link.domain}</span>
				</span>
				<Bar className="h-4 w-4/5" />
				<Bar className="h-3 w-3/5" />
			</output>
		)
	}

	if (!isReadyPreview(preview)) {
		return (
			<span data-linked-card="" className={cn(CARD_SHELL, className)}>
				<a
					href={link.address}
					{...NEW_TAB}
					aria-label={t('webLinkCard.openAddressInNewTab', {
						address: webAddressText(link.address),
					})}
					className={cn(CARD_LINK, 'items-center')}
				>
					<span
						aria-hidden="true"
						className={cn('grid size-6 shrink-0 place-items-center rounded-md', TILE)}
					>
						<Globe size={14} aria-hidden />
					</span>
					<span className="flex min-w-0 flex-1 flex-col">
						<span className="truncate text-sm font-semibold leading-snug text-foreground">
							{link.domain}
						</span>
						<span className="truncate font-mono text-[11.5px] text-muted-foreground">
							{webAddressText(link.address)}
						</span>
					</span>
					<ArrowUpRight size={14} aria-hidden className="shrink-0 text-muted-foreground" />
				</a>
			</span>
		)
	}

	const title = preview.title?.trim() || link.domain
	const showThumb = Boolean(preview.image_url)
	return (
		<span
			data-linked-card=""
			className={cn(CARD_SHELL, 'motion-safe:animate-card-fade-in', className)}
		>
			<a
				href={link.address}
				{...NEW_TAB}
				aria-label={t('webLinkCard.openTitleOnDomainInNewTab', { title, domain: link.domain })}
				className={cn(CARD_LINK, 'group')}
			>
				<span className="flex min-w-0 flex-1 flex-col">
					<LinkedCardFace
						icon={<SiteTile icon={preview.icon_url} />}
						tile={TILE}
						eyebrow={link.domain}
						state={null}
						trailing={
							<ArrowUpRight size={14} aria-hidden className="shrink-0 text-muted-foreground" />
						}
						title={title}
						summary={preview.description?.trim() || undefined}
						footer={
							<span className={cn('min-w-0 truncate font-mono', setStatus && 'pr-8')}>
								{webAddressText(link.address)}
							</span>
						}
					/>
				</span>
				{preview.image_url ? <Thumbnail src={preview.image_url} /> : null}
			</a>
			{setStatus ? (
				<button
					type="button"
					aria-label={t('webLinkCard.removePreview')}
					title={t('webLinkCard.removePreview')}
					onClick={() => setStatus(preview.url, 'removed')}
					className={cn(
						// In the footer row of the text column: its right edge is the column's, so the thumbnail
						// (64px, 48px on a phone, plus the 12px gap) stays clear of it.
						'absolute bottom-2 grid size-6 place-items-center rounded-md text-muted-foreground opacity-0 transition-opacity duration-180 hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/web-card:opacity-100 any-pointer-coarse:opacity-100 max-md:bottom-1 max-md:size-8',
						showThumb ? 'right-[5.5rem] max-md:right-[4.5rem]' : 'right-3',
					)}
				>
					<X size={14} aria-hidden />
				</button>
			) : null}
		</span>
	)
}

/** `MarkdownContent`'s `linkedCards.renderWebCard`. A module-level function, so its identity is stable. */
export function renderWebLinkCard(link: WebLink): ReactNode {
	return <WebLinkCard link={link} />
}

/** `MarkdownContent`'s `linkedCards.renderWebChip`. */
export function renderWebLinkChip(link: WebLink): ReactNode {
	return <WebLinkChip link={link} />
}
