import { Button } from '@/components/ui/button'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Separator } from '@/components/ui/separator'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { useCanWrite } from '@/hooks/use-can-write'
import { useIsMobile } from '@/hooks/use-mobile'
import { useSubscribe, useUnsubscribe } from '@/hooks/use-subscriptions'
import { trackEvent } from '@/lib/analytics'
import type { ObjectResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { CREATE_VIEW_LABEL } from '@/lib/create-view-message'
import { VIEWER_READ_ONLY_MESSAGE } from '@/lib/workspace-role'
import {
	Archive,
	Bell,
	BellOff,
	Copy,
	ExternalLink,
	FileText,
	LayoutDashboard,
	Lock,
	MoreHorizontal,
	Trash2,
	Unlock,
} from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo } from 'react'
import { toast } from 'sonner'
import { useObjectLock } from './object-lock-controls'

type Visibility = 'hide' | 'disable'

interface MenuItemDef {
	id: string
	label: string
	icon: typeof Copy
	shortcut?: string
	visibility?: Visibility
	disabledReason?: string
	separatorBefore?: boolean
	variant?: 'default' | 'destructive'
	onSelect: () => void
}

export interface AuxiliaryActionMenuProps {
	object: ObjectResponse
	onDeleteRequest: () => void
	onArchiveRequest?: () => void
	/** Given only when the person may create a view; the item is left out without it. */
	onCreateViewRequest?: () => void
	workspaceId: string
	open?: boolean
	onOpenChange?: (open: boolean) => void
}

export function AuxiliaryActionMenu({
	object,
	onDeleteRequest,
	onArchiveRequest,
	onCreateViewRequest,
	workspaceId,
	open,
	onOpenChange,
}: AuxiliaryActionMenuProps) {
	const isMobile = useIsMobile()
	const subscribe = useSubscribe(workspaceId)
	const unsubscribe = useUnsubscribe(workspaceId)
	// Subscribing is the caller's own state and stays open to viewers; archive
	// and delete change the object, so they do not.
	const canWrite = useCanWrite()
	const writeBlock = useMemo<Pick<MenuItemDef, 'visibility' | 'disabledReason'>>(
		() => (canWrite ? {} : { visibility: 'disable', disabledReason: VIEWER_READ_ONLY_MESSAGE }),
		[canWrite],
	)

	const handleClipboard = useCallback((text: string, label: string) => {
		navigator.clipboard.writeText(text).then(
			() => toast.success(`${label} copied`),
			() => toast.error(`Failed to copy ${label.toLowerCase()}`),
		)
	}, [])

	const handleSubscribeToggle = useCallback(() => {
		if (object.is_subscribed) {
			unsubscribe.mutate({ entityType: 'object', entityId: object.id })
		} else {
			subscribe.mutate({ entityType: 'object', entityId: object.id })
		}
	}, [object.is_subscribed, object.id, subscribe, unsubscribe])

	const lock = useObjectLock(object, workspaceId)

	const canArchive = object.type === 'bet' && !!onArchiveRequest && object.status !== 'archived'

	const items = useMemo<MenuItemDef[]>(() => {
		const base: MenuItemDef[] = [
			{
				id: 'copy-link',
				label: 'Copy link',
				icon: ExternalLink,
				shortcut: 'E',
				onSelect: () => handleClipboard(window.location.href, 'Link'),
			},
			{
				id: 'copy-title',
				label: 'Copy title',
				icon: FileText,
				shortcut: '⇧T',
				onSelect: () => handleClipboard(object.title ?? '', 'Title'),
			},
			{
				id: 'copy-content',
				label: 'Copy content',
				icon: Copy,
				shortcut: '⇧C',
				onSelect: () => handleClipboard(object.content ?? '', 'Content'),
			},
			{
				id: 'subscribe',
				label: object.is_subscribed ? 'Unsubscribe' : 'Subscribe',
				icon: object.is_subscribed ? BellOff : Bell,
				shortcut: 'S',
				onSelect: handleSubscribeToggle,
			},
		]
		if (onCreateViewRequest) {
			base.push({
				id: 'create-view',
				label: CREATE_VIEW_LABEL,
				icon: LayoutDashboard,
				onSelect: onCreateViewRequest,
			})
		}
		if (lock.enabled) {
			base.push({
				id: 'lock',
				label: lock.locked ? 'Unlock' : 'Lock',
				icon: lock.locked ? Unlock : Lock,
				...writeBlock,
				// A save in flight blocks a second tap.
				...(lock.pending ? { visibility: 'disable' as const } : {}),
				onSelect: () => lock.setLocked(!lock.locked),
			})
		}
		if (canArchive && onArchiveRequest) {
			base.push({
				id: 'archive',
				label: 'Archive',
				icon: Archive,
				shortcut: 'A',
				separatorBefore: true,
				...writeBlock,
				onSelect: onArchiveRequest,
			})
		}
		base.push({
			id: 'delete',
			label: 'Delete',
			icon: Trash2,
			shortcut: '⌘⌫',
			// Only draw a separator before Delete when Archive isn't sitting right
			// above it — otherwise the destructive-actions group gets a double rule.
			separatorBefore: !canArchive,
			variant: 'destructive',
			...writeBlock,
			onSelect: onDeleteRequest,
		})
		return base
	}, [
		object,
		handleClipboard,
		handleSubscribeToggle,
		onDeleteRequest,
		onArchiveRequest,
		onCreateViewRequest,
		canArchive,
		writeBlock,
		lock.enabled,
		lock.locked,
		lock.pending,
		lock.setLocked,
	])

	const visibleItems = items.filter((item) => item.visibility !== 'hide')

	useEffect(() => {
		if (!open) return

		const handleKeyDown = (e: KeyboardEvent) => {
			const isMeta = e.metaKey || e.ctrlKey
			let itemId: string | null = null

			if (e.key === 'e' && !e.shiftKey && !isMeta) itemId = 'copy-link'
			else if (e.key === 'T' && e.shiftKey && !isMeta) itemId = 'copy-title'
			else if (e.key === 'C' && e.shiftKey && !isMeta) itemId = 'copy-content'
			else if (e.key === 's' && !e.shiftKey && !isMeta) itemId = 'subscribe'
			else if (e.key === 'a' && !e.shiftKey && !isMeta) itemId = 'archive'
			else if (e.key === 'Backspace' && isMeta) itemId = 'delete'

			if (!itemId) return

			const item = visibleItems.find((i) => i.id === itemId)
			if (!item || item.visibility === 'disable') return

			e.preventDefault()
			e.stopPropagation()
			item.onSelect()
			onOpenChange?.(false)
		}

		document.addEventListener('keydown', handleKeyDown, true)
		return () => document.removeEventListener('keydown', handleKeyDown, true)
	}, [open, visibleItems, onOpenChange])

	const handleOpenChange = (next: boolean) => {
		if (next) trackEvent('menu_opened', { objectType: object.type, objectId: object.id })
		onOpenChange?.(next)
	}

	const trigger = (
		<Button
			variant="outline"
			size="icon"
			className="size-7 rounded-lg text-muted-foreground"
			aria-label="More actions"
		>
			<MoreHorizontal size={15} />
		</Button>
	)

	if (isMobile) {
		return (
			<Sheet open={open} onOpenChange={handleOpenChange}>
				<SheetTrigger asChild>{trigger}</SheetTrigger>
				<SheetContent side="bottom" className="rounded-t-xl px-0 pb-6">
					<SheetHeader className="px-4">
						<SheetTitle>Actions</SheetTitle>
					</SheetHeader>
					<div className="mt-2 flex flex-col">
						{visibleItems.map((item) => (
							<Fragment key={item.id}>
								{item.separatorBefore && <Separator className="my-1" />}
								<SheetMenuItemImpl item={item} closeSheet={() => onOpenChange?.(false)} />
							</Fragment>
						))}
					</div>
				</SheetContent>
			</Sheet>
		)
	}

	return (
		<DropdownMenu open={open} onOpenChange={handleOpenChange} modal={false}>
			<DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="min-w-[200px]">
				{visibleItems.map((item) => (
					<Fragment key={item.id}>
						{item.separatorBefore && <DropdownMenuSeparator />}
						<DropdownMenuItemImpl item={item} isMobile={isMobile} />
					</Fragment>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

function DropdownMenuItemImpl({
	item,
	isMobile,
}: {
	item: MenuItemDef
	isMobile: boolean
}) {
	const disabled = item.visibility === 'disable'
	return (
		// A disabled menu item ignores the pointer, so its explanation hangs off a wrapper.
		<div title={disabled ? item.disabledReason : undefined}>
			<DropdownMenuItem
				disabled={disabled}
				onClick={(e) => {
					e.preventDefault()
					item.onSelect()
				}}
				className={cn(
					item.variant === 'destructive' && 'text-error focus:bg-error/10 focus:text-error',
				)}
			>
				<item.icon className={cn('h-4 w-4', item.variant === 'destructive' && 'text-error')} />
				{item.label}
				{item.shortcut && !isMobile && <DropdownMenuShortcut>{item.shortcut}</DropdownMenuShortcut>}
			</DropdownMenuItem>
		</div>
	)
}

function SheetMenuItemImpl({
	item,
	closeSheet,
}: {
	item: MenuItemDef
	closeSheet: () => void
}) {
	return (
		<Button
			variant="ghost"
			disabled={item.visibility === 'disable'}
			title={item.visibility === 'disable' ? item.disabledReason : undefined}
			onClick={() => {
				item.onSelect()
				closeSheet()
			}}
			className={cn(
				'h-[44px] justify-start gap-3 rounded-none px-4 font-normal',
				item.variant === 'destructive' && 'text-error hover:text-error',
			)}
		>
			<item.icon className={cn('h-4 w-4', item.variant === 'destructive' && 'text-error')} />
			{item.label}
		</Button>
	)
}
