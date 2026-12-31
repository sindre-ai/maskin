import { ActorAvatar } from '@/components/shared/actor-avatar'
import { type MenuItem, type PickVia, participantOptionId } from '@/hooks/use-participant-menu'
import { cn } from '@/lib/cn'
import type { MenuRows } from '@/lib/search/mention'
import { useTranslation } from 'react-i18next'

interface ParticipantMenuProps {
	sections: MenuRows | null
	/** Every selectable row, types then people: the order the arrows walk. */
	items: MenuItem[]
	activeIndex: number
	listboxId: string
	onPick: (item: MenuItem, via: PickVia) => void
	className?: string
}

// The @ menu: two sections, "Search in" (what to search) and "Only chats with" (people and
// agents), both filtered as the words after the @ are typed. Real focus stays in the search
// field (rows keep it with preventDefault on mousedown), so the field points at the
// highlighted row with aria-activedescendant.
export function ParticipantMenu({
	sections,
	items,
	activeIndex,
	listboxId,
	onPick,
	className,
}: ParticipantMenuProps) {
	const { t } = useTranslation('search')
	if (!sections) return null
	const { query, types, people } = sections
	const typed = query !== ''
	const row = (item: MenuItem, index: number) => (
		// biome-ignore lint/a11y/useKeyWithClickEvents: the search field handles the keys; rows are pointer targets
		// biome-ignore lint/a11y/useFocusableInteractive: focus stays in the search field, options are never tabbed to
		<div
			key={item.id}
			id={participantOptionId(listboxId, item.id)}
			// biome-ignore lint/a11y/useSemanticElements: option of the listbox above
			role="option"
			aria-selected={index === activeIndex}
			onMouseDown={(e) => e.preventDefault()}
			onClick={() => onPick(item, 'click')}
			className={cn(
				'flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-[13px] max-[1024.02px]:min-h-11',
				index === activeIndex ? 'bg-accent' : 'hover:bg-accent',
			)}
		>
			{item.kind === 'type' ? (
				<>
					<span className="min-w-0 flex-1 truncate font-medium text-foreground">
						{item.option.label}
					</span>
					<span className="shrink-0 text-[11.5px] text-muted-foreground">{item.option.hint}</span>
					<span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">
						{item.option.alias}
					</span>
				</>
			) : (
				<>
					<ActorAvatar
						id={item.option.id}
						name={item.option.name}
						type={item.option.type}
						size="sm"
					/>
					<span className="min-w-0 flex-1 truncate font-medium text-foreground">
						{item.option.name}
					</span>
					<span className="shrink-0 text-[11.5px] text-muted-foreground">
						{item.option.type === 'agent' ? t('participant.agent') : t('participant.person')}
					</span>
				</>
			)}
		</div>
	)

	return (
		<div
			className={cn(
				'overflow-hidden rounded-lg border border-border bg-popover p-1.5 text-popover-foreground shadow-lg',
				className,
			)}
		>
			{/* biome-ignore lint/a11y/useFocusableInteractive: focus stays in the search field, the listbox is never tabbed to */}
			<div
				id={listboxId}
				// biome-ignore lint/a11y/useSemanticElements: an ARIA listbox the search field controls (aria-activedescendant); <select> is for form values
				role="listbox"
				aria-label={t('menu.listLabel')}
				className="max-h-[320px] overflow-y-auto"
			>
				<p className="eyebrow px-2 pb-1 pt-0.5">{t('menu.searchIn')}</p>
				{types.length > 0 ? (
					types.map((option, i) => row({ kind: 'type', id: option.id, option }, i))
				) : typed ? (
					<p className="px-2 py-1.5 text-[13px] text-muted-foreground">
						{t('menu.noType', { query })}
					</p>
				) : null}
				<p className="eyebrow px-2 pb-1 pt-2">{t('menu.onlyChatsWith')}</p>
				{people.length > 0 ? (
					people.map((option, i) =>
						row({ kind: 'participant', id: option.id, option }, types.length + i),
					)
				) : typed ? (
					<p className="px-2 py-1.5 text-[13px] text-muted-foreground">
						{t('menu.nobody', { query })}
					</p>
				) : null}
			</div>
		</div>
	)
}
