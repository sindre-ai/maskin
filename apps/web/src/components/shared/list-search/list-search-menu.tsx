import { ActorAvatar } from '@/components/shared/actor-avatar'
import { type ListSearchMenuState, listOptionId } from '@/hooks/use-list-search-menu'
import { cn } from '@/lib/cn'
import { useTranslation } from 'react-i18next'

/**
 * The @ menu under a list's search field: one section per filter the page has, filtered as the
 * words after the @ are typed. Focus stays in the field (rows keep it with preventDefault on
 * mousedown), so the field points at the highlighted row with aria-activedescendant.
 */
export function ListSearchMenu({
	menu,
	className,
}: {
	menu: ListSearchMenuState
	className?: string
}) {
	const { t } = useTranslation('leftovers')
	if (!menu.open) return null
	let index = -1
	return (
		<div
			className={cn(
				'z-50 overflow-hidden rounded-lg border border-border bg-popover p-1.5 text-popover-foreground shadow-lg',
				className,
			)}
		>
			{/* biome-ignore lint/a11y/useFocusableInteractive: focus stays in the search field, the listbox is never tabbed to */}
			<div
				id={menu.listboxId}
				// biome-ignore lint/a11y/useSemanticElements: an ARIA listbox the search field controls (aria-activedescendant); <select> is for form values
				role="listbox"
				aria-label={t('shared.listSearch.filters')}
				className="max-h-[320px] overflow-y-auto"
			>
				{menu.groups.map((group, g) => (
					<div key={group.section.id}>
						<p className={cn('eyebrow px-2 pb-1', g === 0 ? 'pt-0.5' : 'pt-2')}>
							{group.section.heading}
						</p>
						{group.rows.map((row) => {
							index += 1
							const active = index === menu.activeIndex
							return (
								// biome-ignore lint/a11y/useKeyWithClickEvents: the search field handles the keys; rows are pointer targets
								// biome-ignore lint/a11y/useFocusableInteractive: focus stays in the search field, options are never tabbed to
								<div
									key={row.id}
									id={listOptionId(menu.listboxId, row.id)}
									// biome-ignore lint/a11y/useSemanticElements: option of the listbox above
									role="option"
									aria-selected={active}
									onMouseDown={(e) => e.preventDefault()}
									onClick={() => menu.pick(row)}
									className={cn(
										'flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-[13px] max-[1024.02px]:min-h-11',
										active ? 'bg-accent' : 'hover:bg-accent',
									)}
								>
									{row.option.actor ? (
										<ActorAvatar
											id={row.option.actor.id}
											name={row.option.actor.name}
											type={row.option.actor.type}
											size="sm"
										/>
									) : null}
									<span className="min-w-0 flex-1 truncate font-medium text-foreground">
										{row.option.label}
									</span>
									{row.option.actor ? (
										<span className="shrink-0 text-[11.5px] text-muted-foreground">
											{row.option.actor.type === 'agent'
												? t('shared.listSearch.agent')
												: t('shared.listSearch.person')}
										</span>
									) : null}
								</div>
							)
						})}
						{group.empty ? (
							<p className="px-2 py-1.5 text-[13px] text-muted-foreground">{group.empty}</p>
						) : null}
					</div>
				))}
			</div>
		</div>
	)
}
