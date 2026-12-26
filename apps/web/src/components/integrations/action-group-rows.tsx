import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import type { ActionGroup, GroupLevels } from '@/lib/api'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { type AgentAccessLevel, type AgentGroupLevel, agentGroupLevelChoices } from '@maskin/shared'
import { ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

/** The name of an access level in the reader's language (Read, Draft, Full access, No access). */
export function accessLabel(level: AgentAccessLevel): string {
	return i18n.t(`area:tools.access.${level}`)
}

/**
 * The sentence next to a level in a picker, in the reader's language. Same cases as
 * agentAccessEffectLine in the shared package, which only knows English.
 */
export function accessEffectLine(level: AgentAccessLevel, provider?: string | null): string {
	if (level === 'draft') {
		const checked = provider === 'dinero' || provider === 'numina'
		return i18n.t(
			checked ? 'area:tools.access.effect.draft_check' : 'area:tools.access.effect.draft_approve',
		)
	}
	if (level === 'read_write') {
		if (provider === 'resend') return i18n.t('area:tools.access.effect.read_write_resend')
		if (provider === 'dinero') return i18n.t('area:tools.access.effect.read_write_dinero')
	}
	return i18n.t(`area:tools.access.effect.${level}`)
}

/** The sentence next to a level in a group picker, in the reader's language. */
export function groupEffectLine(level: AgentGroupLevel): string {
	return i18n.t(`area:tools.group.effect.${level}`)
}

/** The value of the "Same as the integration" choice: the group is left alone and follows the level. */
const SAME = 'same'

/**
 * The groups a person set to something other than the level of the row, in words:
 * "Posts: Full access · Messages: Draft". Empty when every group follows the level.
 */
export function summarizeGroups(
	groups: ActionGroup[],
	levels: GroupLevels | null | undefined,
	access: AgentAccessLevel,
): string {
	return groups
		.flatMap((g) => {
			const level = levels?.[g.key]
			return level && level !== access
				? [i18n.t('area:tools.group.summary_item', { group: g.label, level: accessLabel(level) })]
				: []
		})
		.join(' · ')
}

/** The map to save after one group changes. Same as the integration drops the group; none left is null. */
export function withGroupLevel(
	levels: GroupLevels | null | undefined,
	key: string,
	level: AgentGroupLevel | typeof SAME,
): GroupLevels | null {
	const next: GroupLevels = { ...(levels ?? {}) }
	if (level === SAME) delete next[key]
	else next[key] = level
	return Object.keys(next).length > 0 ? next : null
}

/**
 * One row per named group of actions under the level of an agent (or of "All other agents") on an
 * integration that has groups: Same as the integration (the default), Read, Draft where the group
 * has a draft path, and Full access, each with its one-line effect. Collapsed to one line that
 * names the groups that differ, so a long agent list stays short.
 */
export function ActionGroupRows({
	groups,
	levels,
	access,
	onChange,
	disabled,
	subject,
	defaultOpen = false,
}: {
	groups: ActionGroup[]
	/** What is saved for these groups. A group not in it follows `access`. */
	levels: GroupLevels | null | undefined
	/** The level the row has for the integration as a whole. */
	access: AgentAccessLevel
	onChange: (next: GroupLevels | null) => void
	disabled?: boolean
	/** Who the rows are for, for the screen reader: "Chief of Staff", "all other agents". */
	subject: string
	defaultOpen?: boolean
}) {
	const { t } = useTranslation('area')
	const [open, setOpen] = useState(defaultOpen)
	// None switches everything off, so there is nothing per action to choose.
	if (groups.length === 0 || access === 'none') return null
	const summary = summarizeGroups(groups, levels, access)

	return (
		<div className="min-w-0 basis-full pl-0.5">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				aria-expanded={open}
				className="flex w-full min-w-0 items-center gap-1 rounded-md py-0.5 text-left text-[13px] text-muted-foreground transition-colors hover:text-foreground max-md:min-h-11"
			>
				<ChevronRight
					className={cn('h-3.5 w-3.5 shrink-0 transition-transform', open && 'rotate-90')}
				/>
				<span className="shrink-0">{t('tools.group.per_action')}</span>
				<span className="min-w-0 truncate text-foreground">
					{summary || t('tools.group.same_as', { level: accessLabel(access) })}
				</span>
			</button>
			{open && (
				<ul className="mt-1 divide-y divide-border-subtle rounded-lg border border-border-subtle bg-background">
					{groups.map((g) => {
						const set = levels?.[g.key]
						// A level the group cannot take (Draft with no draft path) still shows if it is saved.
						const choices = agentGroupLevelChoices(g.draft)
						const offered = set && !choices.includes(set) ? [set, ...choices] : choices
						return (
							<li key={g.key} className="flex flex-wrap items-center gap-2 px-3 py-2">
								<p className="min-w-0 flex-1 basis-32 text-sm text-foreground">{g.label}</p>
								<Select
									value={set ?? SAME}
									onValueChange={(v) =>
										onChange(withGroupLevel(levels, g.key, v as AgentGroupLevel))
									}
									disabled={disabled}
								>
									<SelectTrigger
										size="pill"
										aria-label={t('tools.group.aria', { group: g.label, subject })}
									>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem
											value={SAME}
											description={t('tools.group.follows', { level: accessLabel(access) })}
										>
											{t('tools.group.same_as_above')}
										</SelectItem>
										{offered.map((level) => (
											<SelectItem key={level} value={level} description={groupEffectLine(level)}>
												{accessLabel(level)}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</li>
						)
					})}
				</ul>
			)}
		</div>
	)
}
