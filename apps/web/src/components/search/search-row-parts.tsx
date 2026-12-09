import { TypeBadge } from '@/components/shared/type-badge'
import { cn } from '@/lib/cn'
import { TYPE_LABELS, statusLabel, typeColors } from '@/lib/constants'
import { rowSub } from '@/lib/search/row-display'
import {
	DIRECT_MESSAGE_ROW_TYPE,
	type SearchResultRow,
	type SearchSourceGroup,
} from '@maskin/shared'
import { Bot, FileCode, FileText, Image, MessageCircle, User, Workflow, Zap } from 'lucide-react'
import { Fragment, type ReactNode } from 'react'
import { statusDotClass } from './search-chips'

// The parts of one result row, shared by the Search page and the launcher so both
// draw the same row: a type tile, a meta line (kind, status, sub) and a short age.

const KIND_WORD: Record<SearchSourceGroup, string> = {
	chats: 'Chat',
	loops: 'Flow',
	agents: 'Agent',
	people: 'Person',
	objects: 'Item',
	automations: 'Automation',
	files: 'File',
}

/** The kind word of the meta line: Chat, Direct message, Flow, ... or the item's own type. */
export function rowKindWord(row: Pick<SearchResultRow, 'group' | 'type'>): string {
	if (row.type === DIRECT_MESSAGE_ROW_TYPE) return 'Direct message'
	if (row.group === 'objects') return TYPE_LABELS[row.type] ?? KIND_WORD.objects
	return KIND_WORD[row.group]
}

/** The glyph tile at the left of a row. */
export function RowTile({
	row,
	className,
}: {
	row: Pick<SearchResultRow, 'group' | 'type'>
	className?: string
}) {
	const base = 'grid shrink-0 place-items-center'
	const icon = 'size-4'
	if (row.group === 'objects') {
		return <TypeBadge type={row.type} variant="tile" className={className} />
	}
	if (row.group === 'chats') {
		const colors = typeColors.conversation
		return (
			<span
				aria-hidden="true"
				className={cn(base, 'rounded-lg', colors.bg, colors.text, className)}
			>
				<MessageCircle className={icon} />
			</span>
		)
	}
	if (row.group === 'loops') {
		return (
			<span
				aria-hidden="true"
				className={cn(base, 'rounded-lg bg-brand-subtle text-brand', className)}
			>
				<Workflow className={icon} />
			</span>
		)
	}
	if (row.group === 'people') {
		return (
			<span
				aria-hidden="true"
				className={cn(base, 'rounded-full bg-brand-subtle text-brand', className)}
			>
				<User className={icon} />
			</span>
		)
	}
	if (row.group === 'files') {
		const FileIcon =
			row.type === 'file_html' ? FileCode : row.type === 'file_image' ? Image : FileText
		return (
			<span
				aria-hidden="true"
				className={cn(base, 'rounded-lg bg-secondary text-muted-foreground', className)}
			>
				<FileIcon className={icon} />
			</span>
		)
	}
	const Icon = row.group === 'agents' ? Bot : Zap
	return (
		<span
			aria-hidden="true"
			className={cn(base, 'rounded-lg bg-secondary text-muted-foreground', className)}
		>
			<Icon className={icon} />
		</span>
	)
}

/** Kind, then the status dot and word (not for people), then the sub: chat people, how an automation starts. */
export function RowMeta({ row }: { row: SearchResultRow }) {
	const parts: ReactNode[] = [rowKindWord(row)]
	if (row.group !== 'people' && row.group !== 'files' && row.status) {
		parts.push(
			<span key="status" className="inline-flex items-center gap-1.5">
				<span
					aria-hidden="true"
					className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(row.statusGroup))}
				/>
				{statusLabel(row.status)}
			</span>,
		)
	}
	const sub = rowSub(row)
	if (sub) parts.push(sub)
	return (
		<>
			{parts.map((part, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a fixed three-slot line that never reorders
				<Fragment key={i}>
					{i > 0 ? ' · ' : null}
					{part}
				</Fragment>
			))}
		</>
	)
}

/** The short age at the right of a row. */
export function RowAge({ age }: { age: string | undefined }) {
	if (!age) return null
	return <span className="shrink-0 pl-2 text-xs tabular-nums text-muted-foreground">{age}</span>
}
