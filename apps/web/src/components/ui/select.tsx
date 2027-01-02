import * as SelectPrimitive from '@radix-ui/react-select'
import { Check, ChevronDown, ChevronUp } from 'lucide-react'
import * as React from 'react'

import { cn } from '@/lib/cn'

const Select = SelectPrimitive.Root

const SelectGroup = SelectPrimitive.Group

const SelectValue = SelectPrimitive.Value

/**
 * `default` is the h-8 bordered trigger every form uses. `chip` is the inline
 * reading the v2 mockup draws on a document's meta line (1059–1094): a
 * borderless, baseline-height chip that only takes a hairline on hover and
 * while open, with a small caret. Both are trigger sizes on the primitive —
 * screens pick one, they never restyle the trigger themselves.
 */
type SelectTriggerSize = 'default' | 'chip' | 'pill'

/**
 * v16 "dropdown pill": 34px, 1px line, 13.5px, caret sitting in the label
 * (not pushed to the far edge), full radius. 44px on touch. The `pill` size
 * uses it; the Chats filter and the Items "More" chip are menus rather than
 * Selects, so they take the same string and stay identical to it.
 */
export const PILL_TRIGGER_CLASS =
	'h-[34px] w-fit shrink-0 items-center justify-start gap-1.5 whitespace-nowrap rounded-full border border-border bg-background px-3.5 text-[13.5px] font-semibold text-foreground transition-colors hover:border-border-hover data-[state=open]:border-border-strong max-md:min-h-11 pointer-coarse:min-h-11'

const SelectTrigger = React.forwardRef<
	React.ElementRef<typeof SelectPrimitive.Trigger>,
	React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger> & { size?: SelectTriggerSize }
>(({ className, children, size = 'default', ...props }, ref) => (
	<SelectPrimitive.Trigger
		ref={ref}
		className={cn(
			// `line-clamp-1` on the children is a default-size affordance: it makes
			// a long picked value truncate. It sets `display:-webkit-box`, which
			// would flatten a chip's inline-flex label, so the chip opts out.
			'flex w-fit items-center justify-between rounded-md ring-offset-background data-[placeholder]:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
			size === 'pill' && PILL_TRIGGER_CLASS,
			size === 'chip'
				? 'gap-1.5 rounded-[7px] border border-transparent px-1.5 py-[3px] text-[11.5px] transition-colors hover:border-border hover:bg-muted/50 data-[state=open]:border-border-strong data-[state=open]:bg-muted/50'
				: size === 'pill'
					? ''
					: 'h-8 gap-2 border border-control bg-background px-3 py-1.5 text-xs [&>span]:line-clamp-1',
			className,
		)}
		{...props}
	>
		{children}
		<SelectPrimitive.Icon asChild>
			<ChevronDown
				className={cn(
					'opacity-50',
					size === 'chip' && 'size-3 shrink-0 text-border-strong opacity-100',
					size === 'pill' && 'size-3.5 shrink-0 text-muted-foreground opacity-100',
					size === 'default' && 'h-4 w-4',
				)}
			/>
		</SelectPrimitive.Icon>
	</SelectPrimitive.Trigger>
))
SelectTrigger.displayName = SelectPrimitive.Trigger.displayName

const SelectScrollUpButton = React.forwardRef<
	React.ElementRef<typeof SelectPrimitive.ScrollUpButton>,
	React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollUpButton>
>(({ className, ...props }, ref) => (
	<SelectPrimitive.ScrollUpButton
		ref={ref}
		className={cn('flex cursor-default items-center justify-center py-1', className)}
		{...props}
	>
		<ChevronUp className="h-4 w-4" />
	</SelectPrimitive.ScrollUpButton>
))
SelectScrollUpButton.displayName = SelectPrimitive.ScrollUpButton.displayName

const SelectScrollDownButton = React.forwardRef<
	React.ElementRef<typeof SelectPrimitive.ScrollDownButton>,
	React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollDownButton>
>(({ className, ...props }, ref) => (
	<SelectPrimitive.ScrollDownButton
		ref={ref}
		className={cn('flex cursor-default items-center justify-center py-1', className)}
		{...props}
	>
		<ChevronDown className="h-4 w-4" />
	</SelectPrimitive.ScrollDownButton>
))
SelectScrollDownButton.displayName = SelectPrimitive.ScrollDownButton.displayName

const SelectContent = React.forwardRef<
	React.ElementRef<typeof SelectPrimitive.Content>,
	React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(({ className, children, position = 'popper', ...props }, ref) => (
	<SelectPrimitive.Portal>
		<SelectPrimitive.Content
			ref={ref}
			className={cn(
				'relative z-50 max-h-[var(--radix-select-content-available-height)] min-w-[8rem] overflow-y-auto overflow-x-hidden rounded-md border bg-popover text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 origin-(--radix-select-content-transform-origin)',
				position === 'popper' &&
					'data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1',
				className,
			)}
			position={position}
			{...props}
		>
			<SelectScrollUpButton />
			<SelectPrimitive.Viewport
				className={cn(
					'p-1',
					position === 'popper' &&
						'h-[var(--radix-select-trigger-height)] w-full min-w-[var(--radix-select-trigger-width)]',
				)}
			>
				{children}
			</SelectPrimitive.Viewport>
			<SelectScrollDownButton />
		</SelectPrimitive.Content>
	</SelectPrimitive.Portal>
))
SelectContent.displayName = SelectPrimitive.Content.displayName

const SelectLabel = React.forwardRef<
	React.ElementRef<typeof SelectPrimitive.Label>,
	React.ComponentPropsWithoutRef<typeof SelectPrimitive.Label>
>(({ className, ...props }, ref) => (
	<SelectPrimitive.Label
		ref={ref}
		className={cn('py-1.5 pl-2 pr-2 text-xs font-medium text-muted-foreground', className)}
		{...props}
	/>
))
SelectLabel.displayName = SelectPrimitive.Label.displayName

const SelectItem = React.forwardRef<
	React.ElementRef<typeof SelectPrimitive.Item>,
	React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item> & {
		/** A line under the label in the open list. The closed trigger shows the label only. */
		description?: string
	}
>(({ className, children, description, ...props }, ref) => {
	const descriptionId = React.useId()
	return (
		<SelectPrimitive.Item
			ref={ref}
			className={cn(
				'relative flex w-full cursor-default select-none items-center rounded-sm py-1.5 pl-8 pr-2 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50',
				className,
			)}
			aria-describedby={description ? descriptionId : undefined}
			{...props}
		>
			<span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
				<SelectPrimitive.ItemIndicator>
					<Check className="h-4 w-4" />
				</SelectPrimitive.ItemIndicator>
			</span>

			{description ? (
				<span className="flex min-w-0 flex-col">
					<SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
					{/* Read as the option's description, not as part of its name. */}
					<span
						id={descriptionId}
						aria-hidden="true"
						className="text-xs font-normal text-muted-foreground"
					>
						{description}
					</span>
				</span>
			) : (
				<SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
			)}
		</SelectPrimitive.Item>
	)
})
SelectItem.displayName = SelectPrimitive.Item.displayName

const SelectSeparator = React.forwardRef<
	React.ElementRef<typeof SelectPrimitive.Separator>,
	React.ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>
>(({ className, ...props }, ref) => (
	<SelectPrimitive.Separator
		ref={ref}
		className={cn('-mx-1 my-1 h-px bg-muted', className)}
		{...props}
	/>
))
SelectSeparator.displayName = SelectPrimitive.Separator.displayName

export {
	Select,
	SelectGroup,
	SelectValue,
	SelectTrigger,
	SelectContent,
	SelectLabel,
	SelectItem,
	SelectSeparator,
	SelectScrollUpButton,
	SelectScrollDownButton,
}
