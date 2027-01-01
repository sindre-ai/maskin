import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { useCanWrite } from '@/hooks/use-can-write'
import type { MemberResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { getStatusColor, statusLabel } from '@/lib/constants'
import { User } from 'lucide-react'
import { useRef } from 'react'
import { ActorAvatar } from '../shared/actor-avatar'
import { ViewerTooltip } from '../shared/viewer-tooltip'

/** Radix hands focus back to the trigger when the menu closes. After a mouse or touch pick that
 *  focus counts as keyboard focus to the browser, so the chip keeps a thick ring (seen on an iPad
 *  after tapping Active). This keeps the return of focus for keyboard use and skips it when the
 *  menu was opened and closed with a pointer. */
function usePointerCloseFocus() {
	const viaPointer = useRef(false)
	const pointer = () => {
		viaPointer.current = true
	}
	const keyboard = () => {
		viaPointer.current = false
	}
	return {
		triggerProps: { onPointerDown: pointer, onKeyDown: keyboard },
		contentProps: {
			onPointerDown: pointer,
			onPointerUp: pointer,
			onKeyDown: keyboard,
			onCloseAutoFocus: (event: Event) => {
				if (viaPointer.current) event.preventDefault()
			},
		},
	}
}

/** `default` is the plain form trigger. `chip` is the document's meta-line
 *  reading (mockup 1058–1094): a `• Status <value>` pill and an
 *  `[avatar] Driver <Name>` pill. `row` is the properties drawer's reading
 *  (1352–1396): the value fills its column and only takes a hairline on hover
 *  or while open, so the drawer reads as a list of values rather than a form. */
export type PropertySelectVariant = 'default' | 'chip' | 'row'

/** The chip variant borrows the pill trigger's border and radius but reads at the meta row's
 *  11.5px, 28px tall. It also carries data-keep-font-size, because app.css otherwise lifts every
 *  combobox to 16px on touch screens and phones. The pill's 44px touch floor stays as an
 *  invisible hit area (the ::after box), so the chip is small to the eye and still easy to tap. */
const META_CHIP_CLASS =
	"relative h-7 px-2.5 text-[11.5px] max-md:min-h-0 pointer-coarse:min-h-0 after:absolute after:inset-x-0 after:-inset-y-2 after:content-['']"

export function StatusSelect({
	current,
	options,
	onChange,
	variant = 'default',
	// Opt-in flag: only the hero copy carries the anchor. The sticky nav's chip
	// smooth-scrolls to the hero and focuses this trigger — a menu copy would
	// steal that focus target and break the "click chip → land on hero" path.
	heroAnchor = false,
}: {
	current: string
	options: string[]
	onChange: (status: string) => void
	variant?: PropertySelectVariant
	heroAnchor?: boolean
}) {
	const isChip = variant === 'chip'
	const isRow = variant === 'row'
	const dot = getStatusColor(current)
	const canWrite = useCanWrite()
	const pointerFocus = usePointerCloseFocus()
	return (
		<ViewerTooltip>
			<Select value={current} onValueChange={onChange} disabled={!canWrite}>
				<SelectTrigger
					size={isChip ? 'pill' : isRow ? 'chip' : 'default'}
					// The status pill mirrors the driver pill beside it (mockup
					// 1060–1066): a dot in the status's colour, the word "Status", then
					// the value — so the meta line reads as one row of like controls.
					className={cn(
						isChip && META_CHIP_CLASS,
						isRow && 'w-full justify-between rounded-lg px-[7px] py-1 text-[12.5px]',
					)}
					data-hero-status-trigger={heroAnchor ? '' : undefined}
					title={isChip ? 'Change status' : undefined}
					data-keep-font-size={isChip ? '' : undefined}
					{...(isChip ? pointerFocus.triggerProps : {})}
				>
					{isRow ? (
						<span className={cn('min-w-0 truncate font-semibold', dot.text)}>
							{statusLabel(current)}
						</span>
					) : isChip ? (
						<span className="inline-flex items-center gap-1.5">
							<span className={cn('shrink-0', dot.text)}>
								<span aria-hidden="true" className="block size-[7px] rounded-full bg-current" />
							</span>
							<span className="sr-only">Status</span>
							<span className="font-semibold capitalize text-secondary-foreground">
								{current.replace(/_/g, ' ')}
							</span>
						</span>
					) : (
						<SelectValue />
					)}
				</SelectTrigger>
				<SelectContent {...(isChip ? pointerFocus.contentProps : {})}>
					<SelectGroup>
						<SelectLabel className="eyebrow">Set status</SelectLabel>
						{options.map((status) => (
							<SelectItem key={status} value={status}>
								{status.replace(/_/g, ' ')}
							</SelectItem>
						))}
					</SelectGroup>
				</SelectContent>
			</Select>
		</ViewerTooltip>
	)
}

const UNASSIGNED_OWNER = '__none__'

export function OwnerSelect({
	members,
	currentOwnerId,
	onChange,
	variant = 'default',
	// Sidebar usage already renders a "driver" label to the left of the
	// trigger (CorePropertyRow) — repeating the icon + "Driver:" text there
	// just pushes the trigger wide enough to force horizontal scroll.
	compact = false,
}: {
	members: MemberResponse[]
	currentOwnerId: string | null
	onChange: (owner: string | null) => void
	variant?: PropertySelectVariant
	compact?: boolean
}) {
	const current = members.find((m) => m.actorId === currentOwnerId)
	// Integrations are system actors and never pick work up, so they are not
	// offered as a driver. A driver that is already a system actor stays in the
	// list so the select can still show it as the current value.
	const choices = members.filter((m) => m.type !== 'system' || m.actorId === currentOwnerId)
	const isChip = variant === 'chip'
	const isRow = variant === 'row'

	const handleChange = (value: string) => {
		onChange(value === UNASSIGNED_OWNER ? null : value)
	}

	const canWrite = useCanWrite()
	const pointerFocus = usePointerCloseFocus()

	return (
		<ViewerTooltip>
			<Select
				value={currentOwnerId ?? UNASSIGNED_OWNER}
				onValueChange={handleChange}
				disabled={!canWrite}
			>
				<SelectTrigger
					size={isChip ? 'pill' : isRow ? 'chip' : 'default'}
					className={cn(
						isChip && [META_CHIP_CLASS, 'pl-2'],
						isRow && 'w-full justify-between rounded-lg px-[7px] py-1 text-[12.5px]',
					)}
					title={isChip ? 'Change who drives this' : undefined}
					data-keep-font-size={isChip ? '' : undefined}
					{...(isChip ? pointerFocus.triggerProps : {})}
				>
					<SelectValue>
						{current ? (
							<span className="inline-flex items-center gap-1.5">
								{!compact && !isChip && current.type !== 'agent' && (
									<User className="size-3 text-amber-600 shrink-0" />
								)}
								<ActorAvatar
									name={current.name}
									type={current.type}
									size="sm"
									className={cn(
										isChip && 'size-[15px] text-[8px]',
										isRow && 'size-[17px] text-[8.5px]',
									)}
								/>
								{!compact && (
									<span className={isChip ? 'sr-only' : 'text-muted-foreground'}>
										{isChip ? 'Driver' : 'Driver:'}
									</span>
								)}
								<span
									className={cn(
										(isChip || isRow) && 'min-w-0 truncate font-semibold text-secondary-foreground',
									)}
								>
									{current.name}
								</span>
							</span>
						) : currentOwnerId ? (
							<span className="italic text-muted-foreground">Owner removed</span>
						) : isChip ? (
							<span className="inline-flex items-center gap-1.5">
								<span className="sr-only">Driver</span>
								<span className="font-semibold text-secondary-foreground">Unassigned</span>
							</span>
						) : (
							<span className="text-muted-foreground">
								{compact ? 'Unassigned' : 'Driver: Unassigned'}
							</span>
						)}
					</SelectValue>
				</SelectTrigger>
				<SelectContent {...(isChip ? pointerFocus.contentProps : {})}>
					<SelectGroup>
						<SelectLabel className="eyebrow">Who drives this</SelectLabel>
						<SelectItem value={UNASSIGNED_OWNER}>
							<span className="text-muted-foreground">Unassigned</span>
						</SelectItem>
						{choices.map((m) => (
							<SelectItem key={m.actorId} value={m.actorId}>
								<span className="inline-flex items-center gap-1.5">
									<ActorAvatar name={m.name} type={m.type} size="sm" />
									{m.name}
								</span>
							</SelectItem>
						))}
					</SelectGroup>
				</SelectContent>
			</Select>
		</ViewerTooltip>
	)
}
