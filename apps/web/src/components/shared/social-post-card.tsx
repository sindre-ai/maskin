import { MediaPlayer, isInlineImage, isVideo } from '@/components/files/file-body'
import { getActorInitials } from '@/components/shared/actor-avatar'
import { Spinner } from '@/components/ui/spinner'
import { useFile } from '@/hooks/use-files'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import type { ObjectPreview, PreviewMedia } from '@maskin/shared'
import {
	Bookmark,
	ChevronLeft,
	ChevronRight,
	Heart,
	MessageCircle,
	MessageSquare,
	Repeat2,
	Send,
	Share2,
	ThumbsUp,
} from 'lucide-react'
import { type ReactNode, useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

export type PostNetwork = 'linkedin' | 'instagram' | 'facebook'

const NETWORK_BY_KIND: Record<string, PostNetwork> = {
	linkedin_post: 'linkedin',
	instagram_post: 'instagram',
	facebook_post: 'facebook',
}

/** The network a draft is a post for, or null when the draft is not a social post. */
export function postNetworkOf(kind: string): PostNetwork | null {
	return NETWORK_BY_KIND[kind] ?? null
}

/** Whether a preview is drawn as a post card. */
export function isPostPreview(preview: ObjectPreview | null | undefined): boolean {
	return Boolean(preview && postNetworkOf(preview.kind))
}

/** Detail lines the post card draws for itself: its pictures, and the account as the author row. */
const CARD_DRAWN_DETAILS = new Set(['Images or video', 'Posting as'])

/**
 * The detail lines left over once the card has drawn its own: the pictures are drawn on the card,
 * and the author row stands for the account, so the lines that would print their raw ids (file
 * ids, a provider id such as sebk_personal) are dropped.
 */
export function withoutMediaDetails(preview: ObjectPreview): ObjectPreview {
	if (!isPostPreview(preview)) return preview
	return {
		...preview,
		details: preview.details.filter((d) => !CARD_DRAWN_DETAILS.has(d.label)),
		// A missing picture is told by its own line under the card, so "Missing: Picture" is not said twice.
		missing: preview.missing.filter((m) => m !== 'Picture'),
	}
}

const NETWORK_NAME: Record<PostNetwork, string> = {
	linkedin: 'LinkedIn',
	instagram: 'Instagram',
	facebook: 'Facebook',
}

/** The author row: the name the draft gives, else the person looking at it. Never a provider id. */
function useAuthor(preview: ObjectPreview): { name: string; headline: string | null } {
	const { t } = useTranslation('leftovers')
	const named = preview.author?.name?.trim()
	const viewer = getStoredActor()?.name?.trim()
	return {
		name: named || viewer || t('shared.post.you'),
		headline: preview.author?.headline?.trim() || null,
	}
}

function Avatar({ name, className }: { name: string; className?: string }) {
	return (
		<span
			aria-hidden
			data-post-avatar=""
			className={cn(
				'flex size-10 shrink-0 items-center justify-center rounded-full border border-border bg-secondary text-[13px] font-semibold text-secondary-foreground',
				className,
			)}
		>
			{getActorInitials(name)}
		</span>
	)
}

function AuthorRow({
	name,
	headline,
	compact,
}: {
	name: string
	headline: string | null
	compact?: boolean
}) {
	return (
		<div className="flex items-center gap-2.5">
			<Avatar name={name} className={compact ? 'size-8 text-[11px]' : undefined} />
			<div className="min-w-0">
				<div data-post-author="" className="truncate text-[14px] font-semibold text-foreground">
					{name}
				</div>
				{headline ? (
					<div className="truncate text-[12px] text-muted-foreground">{headline}</div>
				) : null}
			</div>
		</div>
	)
}

/**
 * One picture or video of a post, whole: never cropped, so what is approved is what is seen.
 * `<img>` and `<video>` requests do not carry our bearer token, so the bytes come from the file
 * API as the file preview does (a data URI for a picture, the player for a video).
 */
function MediaItem({
	workspaceId,
	media,
	frame,
}: {
	workspaceId: string
	media: PreviewMedia
	/** Instagram draws every slide in the same box (4:5) so a carousel does not jump in height. */
	frame?: boolean
}) {
	const { t } = useTranslation('leftovers')
	const { data: file, isError } = useFile(workspaceId, media.file_id)
	const box = cn(
		'flex w-full items-center justify-center bg-muted',
		frame ? 'aspect-[4/5]' : 'min-h-40',
	)
	if (isError) {
		return (
			<div role="alert" className={cn(box, 'px-3 text-center text-xs text-destructive')}>
				{t('shared.post.mediaFailed', { name: media.name })}
			</div>
		)
	}
	if (!file) {
		return (
			<div className={box}>
				<Spinner className="size-4" />
			</div>
		)
	}
	if (isVideo(file.mimeType)) {
		return (
			<div className={box}>
				<MediaPlayer file={file} className="max-h-[70vh] w-full" />
			</div>
		)
	}
	if (!isInlineImage(file.mimeType)) return null
	const src = file.downloadUrl
		? file.downloadUrl
		: `data:${file.mimeType};base64,${file.encoding === 'base64' ? file.content : btoa(file.content)}`
	return (
		<div className={box}>
			<img
				src={src}
				alt={media.name}
				className={cn('block w-auto max-w-full object-contain', frame ? 'h-full' : 'max-h-[520px]')}
			/>
		</div>
	)
}

/**
 * A single picture or video, or a swipeable carousel: every slide a full width page of a
 * scroll-snap row (touch swipes it, arrows page it on a desktop), with a counter on top.
 */
function PostMedia({
	workspaceId,
	media,
	network,
}: {
	workspaceId: string
	media: PreviewMedia[]
	network: PostNetwork
}) {
	const { t } = useTranslation('leftovers')
	const track = useRef<HTMLUListElement>(null)
	const [index, setIndex] = useState(0)
	const frame = network === 'instagram'

	const onScroll = useCallback(() => {
		const el = track.current
		if (!el || el.clientWidth === 0) return
		setIndex(Math.round(el.scrollLeft / el.clientWidth))
	}, [])
	const go = (to: number) => {
		const el = track.current
		if (!el) return
		const next = Math.max(0, Math.min(media.length - 1, to))
		el.scrollTo({ left: next * el.clientWidth, behavior: 'smooth' })
		setIndex(next)
	}

	if (media.length === 0) return null
	if (media.length === 1 && media[0]) {
		return (
			<div data-post-media="single">
				<MediaItem workspaceId={workspaceId} media={media[0]} frame={frame} />
			</div>
		)
	}
	return (
		<div
			data-post-media="carousel"
			// biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own border and legend styling
			role="group"
			aria-roledescription="carousel"
			aria-label={t('shared.post.slides', { count: media.length })}
			className="relative"
		>
			<ul
				ref={track}
				onScroll={onScroll}
				// The ! keeps the chat message's list styles (they pad every li) off the slides.
				className="m-0! flex list-none snap-x snap-mandatory overflow-x-auto p-0! [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
			>
				{media.map((item, i) => (
					<li
						key={item.file_id}
						aria-roledescription="slide"
						aria-label={t('shared.post.slideOf', { index: i + 1, total: media.length })}
						className="m-0! w-full shrink-0 snap-center p-0!"
					>
						<MediaItem workspaceId={workspaceId} media={item} frame={frame} />
					</li>
				))}
			</ul>
			<span
				data-post-counter=""
				className="pointer-events-none absolute right-2 top-2 rounded-full bg-foreground/70 px-2 py-0.5 text-[11px] font-medium tabular-nums text-background"
			>
				{`${index + 1} / ${media.length}`}
			</span>
			{index > 0 ? (
				<button
					type="button"
					aria-label={t('shared.post.previousSlide')}
					onClick={() => go(index - 1)}
					className="absolute left-2 top-1/2 hidden size-8 -translate-y-1/2 items-center justify-center rounded-full bg-background/90 text-foreground shadow md:flex"
				>
					<ChevronLeft size={18} aria-hidden />
				</button>
			) : null}
			{index < media.length - 1 ? (
				<button
					type="button"
					aria-label={t('shared.post.nextSlide')}
					onClick={() => go(index + 1)}
					className="absolute right-2 top-1/2 hidden size-8 -translate-y-1/2 items-center justify-center rounded-full bg-background/90 text-foreground shadow md:flex"
				>
					<ChevronRight size={18} aria-hidden />
				</button>
			) : null}
		</div>
	)
}

/**
 * The reaction bar the network draws under a post. Drawn for the look only: nothing here can be
 * pressed, and there are no likes, counts or post time, because none of them exist yet.
 */
function ReactionBar({ network }: { network: PostNetwork }) {
	const { t } = useTranslation('leftovers')
	if (network === 'instagram') {
		return (
			<div aria-hidden data-post-actions="instagram" className="flex items-center gap-4 px-3 py-2">
				<Heart size={22} />
				<MessageCircle size={22} />
				<Send size={22} />
				<Bookmark size={22} className="ml-auto" />
			</div>
		)
	}
	const items =
		network === 'linkedin'
			? [
					{ icon: ThumbsUp, label: t('shared.post.like') },
					{ icon: MessageSquare, label: t('shared.post.comment') },
					{ icon: Repeat2, label: t('shared.post.repost') },
					{ icon: Send, label: t('shared.post.send') },
				]
			: [
					{ icon: ThumbsUp, label: t('shared.post.like') },
					{ icon: MessageCircle, label: t('shared.post.comment') },
					{ icon: Share2, label: t('shared.post.share') },
				]
	return (
		<div
			aria-hidden
			data-post-actions={network}
			className="flex items-center justify-between gap-1 border-t border-border px-2 py-1.5"
		>
			{items.map(({ icon: Icon, label }) => (
				<span
					key={label}
					className="flex min-w-0 flex-1 items-center justify-center gap-1.5 text-[12.5px] font-semibold text-muted-foreground"
				>
					{/* The icons go first when the card is narrow (the chat card on a phone), so no label is cut. */}
					<Icon size={16} className="hidden @[300px]:block" />
					{label}
				</span>
			))}
		</div>
	)
}

interface SocialPostCardProps {
	preview: ObjectPreview
	workspaceId: string
	/** The post text, drawn by the caller so editing and the read before approving stay theirs. */
	children: ReactNode
	/** The fold control the caller draws right after the text ("…more", "Show less"). */
	more?: ReactNode
	/** The text is being edited: a ring goes around the text alone, and nothing else moves. */
	editing?: boolean
	/** The text is always a box (For You): the ring shows while the caret is in it. */
	ringOnFocus?: boolean
	className?: string
}

/**
 * A social post drawn the way its network shows it: the author row, the text, the pictures or
 * video (one image or a swipeable carousel), and the reaction bar. One component, three skins:
 * LinkedIn and Facebook put the text above the media, Instagram puts the media first and the
 * caption under it. The text is the caller's, so the box a person edits and the cut they must
 * open before approving are the same ones the plain draft uses.
 */
export function SocialPostCard({
	preview,
	workspaceId,
	children,
	more,
	editing = false,
	ringOnFocus = false,
	className,
}: SocialPostCardProps) {
	const { t } = useTranslation('leftovers')
	const network = postNetworkOf(preview.kind)
	const author = useAuthor(preview)
	if (!network) return <>{children}</>
	const media = preview.media ?? []
	// A ring is a shadow, not a border, so showing it never moves the author row, pictures or bar.
	const ring = cn(
		'rounded-sm',
		editing && 'ring-2 ring-ring',
		ringOnFocus && 'focus-within:ring-2 focus-within:ring-ring',
	)
	const text =
		network === 'instagram' ? (
			// The name sits on the first line of the caption, as on Instagram. The caller's text box is a
			// block, so the two share a row instead of the name stacking above it.
			<div
				data-post-text=""
				data-editing={editing ? '' : undefined}
				className="flex items-baseline gap-1.5 px-3 py-2 text-[14px]"
			>
				<span
					data-post-caption-name=""
					className="shrink-0 text-[14px] font-semibold text-foreground"
				>
					{author.name}
				</span>
				<div className="min-w-0 flex-1">
					<div data-post-text-ring="" className={ring}>
						{children}
					</div>
					{more}
				</div>
			</div>
		) : (
			<div
				data-post-text=""
				data-editing={editing ? '' : undefined}
				className="px-3 py-2 text-[14px]"
			>
				<div data-post-text-ring="" className={ring}>
					{children}
				</div>
				{more}
			</div>
		)
	return (
		<article
			data-social-post={network}
			aria-label={t('shared.post.preview', { network: NETWORK_NAME[network] })}
			className={cn(
				'@container overflow-hidden rounded-lg border border-border bg-card',
				className,
			)}
		>
			<div className="px-3 pt-3 pb-1">
				<AuthorRow name={author.name} headline={network === 'linkedin' ? author.headline : null} />
			</div>
			{network === 'instagram' ? (
				<>
					<PostMedia workspaceId={workspaceId} media={media} network={network} />
					<ReactionBar network={network} />
					{text}
				</>
			) : (
				<>
					{text}
					<PostMedia workspaceId={workspaceId} media={media} network={network} />
					<ReactionBar network={network} />
				</>
			)}
		</article>
	)
}

/** The "…more" control of a cut post, and "Show less" once it is open. */
export function PostMoreButton({
	open,
	onClick,
	className,
}: {
	open: boolean
	onClick: () => void
	className?: string
}) {
	const { t } = useTranslation('leftovers')
	return (
		<button
			type="button"
			aria-expanded={open}
			aria-label={open ? t('shared.post.showLessAria') : t('shared.post.showFullAria')}
			onClick={onClick}
			className={cn(
				'block py-1 text-[13px] font-semibold text-muted-foreground hover:text-foreground hover:underline max-md:min-h-11',
				className,
			)}
		>
			{open ? t('shared.previewMeta.showLess') : t('shared.post.more')}
		</button>
	)
}
