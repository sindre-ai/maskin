import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/cn'
import { defaultTypeColor, typeColors, typeIcons } from '@/lib/constants'
import i18n from '@/lib/i18n'
import { Shapes } from 'lucide-react'
import { useTranslation } from 'react-i18next'

// The built-in types have a word of their own ("flow" for the stored loop); a module or custom
// type is drawn as it is.
function typeWord(type: string): string {
	const key = `shared.type.${type}`
	return i18n.exists(key, { ns: 'leftovers' }) ? i18n.t(key, { ns: 'leftovers' }) : type
}

export function TypeBadge({
	type,
	label,
	className,
	variant = 'badge',
	size = 'sm',
}: {
	type: string
	/** The workspace's display name for this type ("Article", "Company"). Falls
	 *  back to the raw type key, which is what every caller passed before the
	 *  `pill` variant needed a human label. */
	label?: string
	className?: string
	variant?: 'badge' | 'mono' | 'pill' | 'tile' | 'dot' | 'glyph'
	/** `tile` only: 30px in card headers, 38px in list rows and detail headers. */
	size?: 'sm' | 'lg'
}) {
	// Subscribes this badge to a language change; the words come from typeWord.
	useTranslation('leftovers')
	// The stored type value is loop; people read Flow.
	const typeName = typeWord(type)
	const name = label ?? typeName

	// The smallest form the type takes: a solid dot in the type's own colour,
	// for places that need the type present but not read — a citation chip
	// where the object's name is the content and the type is only a category
	// cue (mockup 440's `r.dot`). `bg-current` inherits the type's text token,
	// so the one colour map still drives it.
	if (variant === 'dot') {
		const colors = typeColors[type] ?? defaultTypeColor
		return (
			<span
				aria-hidden="true"
				className={cn('size-1.5 shrink-0 rounded-full bg-current', colors.text, className)}
			/>
		)
	}

	// A bare muted glyph for the Items list row (mockup 08): the type's lucide
	// icon, a generic one for module and custom types that have none, and the
	// display name as its tooltip and accessible name.
	if (variant === 'glyph') {
		const Icon = typeIcons[type] ?? Shapes
		return (
			<span
				role="img"
				title={name}
				aria-label={name}
				className={cn('grid size-4 shrink-0 place-items-center text-muted-foreground', className)}
			>
				<Icon aria-hidden="true" className="size-[15px]" />
			</span>
		)
	}

	// The tile is the type's visual anchor — a tinted square with the type's
	// lucide glyph, used wherever an object is the subject of a row or card
	// rather than a mention in running text.
	if (variant === 'tile') {
		const colors = typeColors[type] ?? defaultTypeColor
		// Only the built-in types have a lucide glyph. Module and custom-extension
		// types reach this tile too (the command palette and the create picker both
		// render whatever type the row holds), so they fall back to the type's
		// initial — an empty tinted square would carry no information at all.
		const Icon = typeIcons[type]
		return (
			<span
				aria-hidden="true"
				title={typeName}
				className={cn(
					'grid shrink-0 place-items-center rounded-lg',
					size === 'lg' ? 'size-[38px]' : 'size-[30px]',
					colors.bg,
					colors.text,
					className,
				)}
			>
				{Icon ? (
					<Icon className={size === 'lg' ? 'size-[18px]' : 'size-[15px]'} />
				) : (
					<span
						className={cn(
							'font-semibold leading-none',
							size === 'lg' ? 'text-[15px]' : 'text-[12px]',
						)}
					>
						{typeName.charAt(0).toUpperCase()}
					</span>
				)}
			</span>
		)
	}

	// The Objects list row's type column (mockup 754): a fixed-width muted
	// plate carrying the type's display name in sentence case. Fixed width, not
	// intrinsic — every title in the list then starts on the same x, which is
	// what makes a mixed-type list scan as one column of titles rather than a
	// ragged left edge. Overlong names ellipsize inside the plate. The plate is
	// 88px wide: 64px cut "Knowledge" at this size to "Knowle…".
	if (variant === 'pill') {
		return (
			<span
				title={name}
				className={cn(
					'inline-block w-22 shrink-0 truncate rounded-[5px] bg-muted px-2 py-0.5 text-center',
					'text-[10.5px] font-semibold text-muted-foreground/70',
					className,
				)}
			>
				{name}
			</span>
		)
	}

	// The mono chip is the app's compact uppercase type label (used by the
	// Objects list rows); the badge pill is the richer default.
	if (variant === 'mono') {
		return (
			<span
				className={cn(
					'font-mono text-[10px] font-medium uppercase tracking-[0.09em] text-muted-foreground',
					className,
				)}
			>
				{name}
			</span>
		)
	}
	return (
		<Badge variant="ghost" className={cn('font-medium', className)}>
			{name}
		</Badge>
	)
}
