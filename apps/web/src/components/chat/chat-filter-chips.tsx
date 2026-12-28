import { FilterChip } from '@/components/shared/filter-chip'
import { chatFilterChips } from '@/lib/chat-display'
import type { ChatType } from '@maskin/shared'

/** Above the list: "Type: Direct" first, then "Team: growth" with what it matches. */
export function ChatFilterChips({
	types,
	teams,
	onClearTypes,
	onClearTeams,
}: {
	types: ChatType[]
	teams: string[]
	onClearTypes: () => void
	onClearTeams: () => void
}) {
	const chips = chatFilterChips({ types, teams })
	if (chips.length === 0) return null
	return (
		<div className="flex flex-none flex-wrap items-center gap-x-2 gap-y-1 px-4 pb-2 lg:pl-7">
			{chips.map((chip) => (
				<div key={chip.id} className="flex flex-wrap items-center gap-2">
					<FilterChip
						label={chip.label}
						value={chip.value}
						preserveCase
						removeLabel={chip.clearLabel}
						onRemove={chip.id === 'type' ? onClearTypes : onClearTeams}
					/>
					{chip.explainer ? (
						<span className="text-xs text-muted-foreground">{chip.explainer}</span>
					) : null}
				</div>
			))}
		</div>
	)
}
