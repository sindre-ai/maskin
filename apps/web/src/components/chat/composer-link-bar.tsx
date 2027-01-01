import { normalizeLinkUrl } from '@/components/chat/composer-format-bar'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/cn'
import { ExternalLink, Link as LinkIcon, Pencil, Unlink } from 'lucide-react'
import {
	type FocusEvent,
	type FormEvent,
	type KeyboardEvent,
	useEffect,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'

/** How long the bar stays open after a paste when nobody touches it. */
export const LINK_BAR_CLOSE_MS = 5000

const BUTTON =
	'inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:size-11'

interface ComposerLinkBarProps {
	/** The address of the link the bar is about. */
	href: string
	/** Closes after 5 seconds (after a paste). A click on linked words opens it without a timer. */
	autoClose: boolean
	/** Applies a new address to the link. */
	onApply: (href: string) => void
	onRemove: () => void
	/** Closes the bar and puts the caret back in the box. */
	onClose: () => void
}

/**
 * The link bar of the message box: the address of the link the caret sits in, with Open, Edit and
 * Remove. On a computer it floats above the box, at most 340px wide; on a phone it is a strip
 * inside the box card, above the text, with 44px buttons. View mode shows the address; Edit mode is
 * the field of the format bar's link popover. It never takes focus from the box on its own, so
 * typing carries on; Tab moves into it while it is open.
 */
export function ComposerLinkBar({
	href,
	autoClose,
	onApply,
	onRemove,
	onClose,
}: ComposerLinkBarProps) {
	const { t } = useTranslation('chats')
	const [editing, setEditing] = useState(false)
	const [url, setUrl] = useState(href)
	const [invalid, setInvalid] = useState(false)
	// The pointer or focus is inside: the timer waits.
	const [held, setHeld] = useState(false)
	const barRef = useRef<HTMLFieldSetElement>(null)

	useEffect(() => {
		if (!autoClose || held || editing) return
		const timer = setTimeout(onClose, LINK_BAR_CLOSE_MS)
		return () => clearTimeout(timer)
	}, [autoClose, held, editing, onClose])

	const submit = (e: FormEvent) => {
		e.preventDefault()
		// The bar sits inside the message form in React's tree: without this the submit would send the message.
		e.stopPropagation()
		const next = normalizeLinkUrl(url)
		if (!next) return setInvalid(true)
		onApply(next)
		setEditing(false)
	}

	const onKeyDown = (e: KeyboardEvent<HTMLFieldSetElement>) => {
		if (e.key !== 'Escape') return
		e.preventDefault()
		e.stopPropagation()
		if (editing) {
			setEditing(false)
			setInvalid(false)
			setUrl(href)
		} else {
			onClose()
		}
	}

	const onBlur = (e: FocusEvent<HTMLFieldSetElement>) => {
		if (!barRef.current?.contains(e.relatedTarget as Node | null)) setHeld(false)
	}

	return (
		<fieldset
			ref={barRef}
			aria-label={t('composerLinkBar.link')}
			onKeyDown={onKeyDown}
			onMouseEnter={() => setHeld(true)}
			onMouseLeave={() => setHeld(false)}
			onFocus={() => setHeld(true)}
			onBlur={onBlur}
			// The buttons never take the caret from the box: the words stay selected under the bar.
			onMouseDown={(e) => {
				if (!(e.target as HTMLElement).closest('input')) e.preventDefault()
			}}
			className={cn(
				'z-10 m-0 flex min-w-0 flex-col gap-1.5 rounded-xl border-0 bg-popover p-1 text-sm text-popover-foreground shadow-md inset-ring inset-ring-input motion-safe:animate-card-fade-in',
				// A computer: floats above the box, over its left edge. A phone: a strip inside the card.
				'absolute bottom-full left-2 mb-2 w-[340px] max-w-[calc(100%-1rem)]',
				'max-md:static max-md:order-first max-md:mb-0 max-md:w-full max-md:basis-full max-md:shadow-none',
			)}
		>
			{editing ? (
				<form onSubmit={submit} className="flex flex-col gap-2 p-1.5">
					<Input
						value={url}
						onChange={(e) => {
							setUrl(e.target.value)
							setInvalid(false)
						}}
						onFocus={(e) => e.currentTarget.select()}
						placeholder={t('composerLinkBar.pasteOrTypeALink')}
						aria-label={t('composerLinkBar.linkAddress')}
						aria-invalid={invalid || undefined}
						autoFocus
					/>
					{invalid ? (
						<p role="alert" className="text-error text-xs">
							{t('composerLinkBar.enterAWebAddressOr')}
						</p>
					) : null}
					<div className="flex justify-end gap-2">
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => {
								onRemove()
								setEditing(false)
							}}
						>
							{t('composerLinkBar.removeLink')}
						</Button>
						<Button type="submit" size="sm">
							{t('composerLinkBar.apply')}
						</Button>
					</div>
				</form>
			) : (
				<div className="flex items-center gap-0.5">
					<LinkIcon size={14} aria-hidden className="mx-2 shrink-0 text-muted-foreground" />
					<span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={href}>
						{href}
					</span>
					<a
						href={href}
						target="_blank"
						rel="noopener noreferrer"
						aria-label={t('composerLinkBar.openLink')}
						title={t('composerLinkBar.openLink')}
						className={BUTTON}
					>
						<ExternalLink size={14} aria-hidden />
					</a>
					<button
						type="button"
						aria-label={t('composerLinkBar.editLink')}
						title={t('composerLinkBar.editLink')}
						className={BUTTON}
						onClick={() => {
							setUrl(href)
							setInvalid(false)
							setEditing(true)
						}}
					>
						<Pencil size={14} aria-hidden />
					</button>
					<button
						type="button"
						aria-label={t('composerLinkBar.removeLink')}
						title={t('composerLinkBar.removeLink')}
						className={BUTTON}
						onClick={onRemove}
					>
						<Unlink size={14} aria-hidden />
					</button>
				</div>
			)}
		</fieldset>
	)
}
