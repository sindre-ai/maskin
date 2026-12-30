import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
	ResponsivePopover,
	ResponsivePopoverAnchor,
	ResponsivePopoverContent,
} from '@/components/ui/responsive-popover'
import { useCanWrite } from '@/hooks/use-can-write'
import { useFileTags, useUpdateFile } from '@/hooks/use-files'
import type { FileDetail } from '@/lib/api'
import { cn } from '@/lib/cn'
import {
	MAX_TAGS_PER_FILE,
	MAX_TAG_LENGTH,
	normalizeFileTag,
	sortTagsAlphabetically,
} from '@/lib/file-tags'
import { X } from 'lucide-react'
import { useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * The file's tags as a band under the top bar. A file with no tags renders nothing, so it looks
 * the same as before; tags are added from the File actions menu (`FileTagEditorPopover`).
 */
export function FileTagChips({ file }: { file: FileDetail }) {
	const { t } = useTranslation('files')
	const canWrite = useCanWrite()
	const update = useUpdateFile(file.workspaceId)
	if (file.tags.length === 0) return null
	return (
		<ul
			className="flex flex-wrap items-center gap-1.5 border-b border-border px-4 py-2"
			aria-label={t('tags.label')}
			data-testid="file-tag-chips"
		>
			{sortTagsAlphabetically(file.tags).map((tag) => (
				<li
					key={tag}
					className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-foreground"
				>
					<span>{tag}</span>
					{canWrite && (
						<button
							type="button"
							aria-label={t('tags.remove', { tag })}
							title={t('tags.remove', { tag })}
							disabled={update.isPending}
							onClick={() =>
								update.mutate({ id: file.id, data: { tags: file.tags.filter((t) => t !== tag) } })
							}
							className="-mr-1 rounded-full p-0.5 text-muted-foreground transition-colors hover:text-foreground max-md:p-1.5"
						>
							<X size={12} />
						</button>
					)}
				</li>
			))}
		</ul>
	)
}

const tagOptionId = (listId: string, index: number) => `${listId}-${index}`

/**
 * Adds tags to a file. Opened from the File actions menu, so the page owns the open state: closing
 * the menu does not close it. `children` is the element the popover hangs from (the menu button).
 * Existing tags in the workspace are offered A to Z with their file counts, so a person picks one
 * instead of typing a near copy; typing a new one also works.
 */
export function FileTagEditorPopover({
	file,
	open,
	onOpenChange,
	children,
}: {
	file: FileDetail
	open: boolean
	onOpenChange: (open: boolean) => void
	children: React.ReactNode
}) {
	const { t } = useTranslation('files')
	return (
		<ResponsivePopover open={open} onOpenChange={onOpenChange}>
			{/* A phone shows the editor as a bottom sheet, which needs no anchor. */}
			<ResponsivePopoverAnchor asChild>{children}</ResponsivePopoverAnchor>
			<ResponsivePopoverContent
				align="end"
				accessibleTitle={t('tags.addTitle')}
				className="flex w-72 flex-col gap-2 p-3 max-md:pt-14"
			>
				<FileTagEditor file={file} />
			</ResponsivePopoverContent>
		</ResponsivePopover>
	)
}

function FileTagEditor({ file }: { file: FileDetail }) {
	const { t } = useTranslation('files')
	const { data: counts } = useFileTags(file.workspaceId)
	const update = useUpdateFile(file.workspaceId)
	const [text, setText] = useState('')
	const [highlight, setHighlight] = useState(-1)
	const listId = useId()
	const normalized = normalizeFileTag(text)
	const atLimit = file.tags.length >= MAX_TAGS_PER_FILE

	const suggestions = useMemo(() => {
		const needle = text.trim().toLowerCase()
		return sortTagsAlphabetically(
			(counts ?? []).filter((c) => !file.tags.includes(c.tag) && c.tag.includes(needle)),
		)
	}, [counts, file.tags, text])

	const highlighted = suggestions[highlight]?.tag

	useEffect(() => {
		if (highlight < 0) return
		document.getElementById(tagOptionId(listId, highlight))?.scrollIntoView?.({ block: 'nearest' })
	}, [highlight, listId])

	const move = (step: 1 | -1) => {
		const count = suggestions.length
		if (count === 0) return
		setHighlight((current) =>
			current < 0 ? (step === 1 ? 0 : count - 1) : (current + step + count) % count,
		)
	}

	const add = (tag: string) => {
		if (file.tags.includes(tag) || atLimit) return
		update.mutate({ id: file.id, data: { tags: [...file.tags, tag] } })
		setText('')
		setHighlight(-1)
	}

	return (
		<>
			<form
				className="flex gap-2"
				onSubmit={(event) => {
					event.preventDefault()
					const tag = highlighted ?? normalized
					if (tag) add(tag)
				}}
			>
				<Input
					value={text}
					onChange={(event) => {
						setText(event.target.value)
						setHighlight(-1)
					}}
					onKeyDown={(event) => {
						if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
						event.preventDefault()
						move(event.key === 'ArrowDown' ? 1 : -1)
					}}
					aria-controls={suggestions.length > 0 ? listId : undefined}
					aria-activedescendant={highlight >= 0 ? tagOptionId(listId, highlight) : undefined}
					placeholder={t('tags.addPlaceholder')}
					aria-label={t('tags.name')}
					maxLength={MAX_TAG_LENGTH}
					disabled={atLimit}
				/>
				<Button type="submit" size="sm" className="max-md:h-11" disabled={!normalized || atLimit}>
					{t('tags.add')}
				</Button>
			</form>
			{atLimit && (
				<p className="text-xs text-muted-foreground">
					{t('tags.limit', { count: MAX_TAGS_PER_FILE })}
				</p>
			)}
			{suggestions.length > 0 && (
				<ul
					id={listId}
					className="flex max-h-56 flex-col overflow-y-auto"
					aria-label={t('tags.existing')}
				>
					{suggestions.map(({ tag, count }, index) => (
						<li key={tag}>
							<button
								type="button"
								id={tagOptionId(listId, index)}
								disabled={atLimit}
								onClick={() => add(tag)}
								className={cn(
									'flex min-h-9 w-full items-center gap-2 rounded px-1 text-left text-sm hover:bg-muted/50 max-md:min-h-11',
									index === highlight && 'bg-muted',
								)}
							>
								<span className="min-w-0 flex-1 truncate">{tag}</span>
								<span className="text-xs text-muted-foreground tabular-nums">{count}</span>
							</button>
						</li>
					))}
				</ul>
			)}
		</>
	)
}
