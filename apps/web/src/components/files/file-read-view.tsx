import { ActorAvatar } from '@/components/shared/actor-avatar'
import { EmptyState } from '@/components/shared/empty-state'
import { Skeleton } from '@/components/shared/loading-skeleton'
import { MarkdownContent } from '@/components/shared/markdown-content'
import { RelativeTime } from '@/components/shared/relative-time'
import { Button } from '@/components/ui/button'
import type { ActorListItem, FileDetail } from '@/lib/api'
import { cn } from '@/lib/cn'
import { getTypeColor, typeIcons } from '@/lib/constants'
import { decodeBase64Utf8, fileTypeLabel, splitHeadingTitle } from '@/lib/file-utils'
import type { AttachingObject } from '@/lib/viewer-provenance'
import { Link } from '@tanstack/react-router'
import { ChevronRight, FileQuestion, FileText, MessageCircle } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

function fileText(file: FileDetail): string {
	return file.encoding === 'utf8' ? file.content : decodeBase64Utf8(file.content)
}

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s+[^-*_\s]/

/**
 * Whether the text holds a table, a list or a code fence. Those lose their
 * meaning when every line becomes its own row, so the file shows as a document.
 * Plain prose, such as a meeting transcript, stays a list of lines.
 */
export function hasBlockStructure(text: string): boolean {
	const lines = text.split('\n')
	return lines.some(
		(line, i) =>
			line.trim().startsWith('```') ||
			LIST_ITEM.test(line) ||
			(line.includes('|') && i > 0 && lines[i - 1]?.includes('|') && TABLE_SEPARATOR.test(line)),
	)
}

/** The text of a file, one entry per paragraph, with block markers stripped. */
export function readableLines(file: FileDetail): string[] {
	return linesOf(fileText(file))
}

function linesOf(text: string): string[] {
	const lines: string[] = []
	let inFence = false
	for (const raw of text.split('\n')) {
		const line = raw.trim()
		if (line.startsWith('```')) {
			inFence = !inFence
			continue
		}
		if (inFence || line === '' || /^[-*_]{3,}$/.test(line)) continue
		lines.push(line.replace(/^(#{1,6}\s+|[-*+]\s+|>\s*|\d+\.\s+)/, ''))
	}
	return lines
}

function SectionLabel({ children }: { children: React.ReactNode }) {
	return <h2 className="text-xs font-semibold text-muted-foreground">{children}</h2>
}

/** The column every state of the page sits in: the object page's 720px document column. */
const PAGE_SCROLL =
	'h-full w-full overflow-y-auto px-[clamp(14px,3vw,24px)] pt-[clamp(18px,3vw,30px)] lg:px-5'
const PAGE_COLUMN = 'mx-auto flex min-h-full w-full min-w-0 max-w-[720px] flex-col [&>*]:shrink-0'

/**
 * The text-first view of a document. The title is the file's first line when that line is a
 * heading (that heading is not drawn again in the body), else the file name. Under it one meta
 * line (type, author, age), one row per item it is attached to, then the text. Ask about this
 * file and Edit and review sit in a bar pinned to the bottom. Tapping a line opens the document
 * to comment on it. The full editor and review panel stay one tap away ("Edit and review").
 */
export function FileReadView({
	file,
	workspaceId,
	author,
	attachers,
	driverNames,
	onOpenEditor,
	onAsk,
}: {
	file: FileDetail
	workspaceId: string
	author: ActorListItem | null
	attachers: AttachingObject[]
	/** Actor id to name, for the driver shown on each attached row. */
	driverNames: ReadonlyMap<string, string>
	onOpenEditor: () => void
	onAsk: () => void
}) {
	const { t } = useTranslation('fileview')
	const { title, body } = useMemo(() => splitHeadingTitle(fileText(file)), [file])
	const lines = useMemo(() => linesOf(body), [body])
	const asDocument = useMemo(() => hasBlockStructure(body), [body])
	const isEmpty = !asDocument && lines.length === 0
	return (
		<div className={PAGE_SCROLL} data-testid="file-read-view">
			<article className={PAGE_COLUMN}>
				<h1 className="break-words text-[clamp(24px,3vw,30px)] font-extrabold leading-[1.15] tracking-[-0.02em] text-foreground">
					{title ?? file.name}
				</h1>
				<div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-muted-foreground">
					<span className="inline-flex items-center gap-1.5">
						<FileText
							aria-hidden="true"
							className={cn('size-[13px] shrink-0', getTypeColor('file').text)}
						/>
						{fileTypeLabel(file)}
					</span>
					{author && (
						<>
							<span aria-hidden="true">·</span>
							<span className="inline-flex items-center gap-1.5">
								<ActorAvatar
									id={author.id}
									name={author.name}
									type={author.type}
									className="size-4 shrink-0 text-[7.5px]"
								/>
								<span className="font-semibold text-foreground">{author.name}</span>
							</span>
						</>
					)}
					<span aria-hidden="true">·</span>
					<RelativeTime date={file.createdAt} />
				</div>

				{attachers.length > 0 && (
					<div className="mt-4 flex flex-col gap-2">
						{attachers.map((a) => {
							const TypeIcon = typeIcons[a.type]
							const driver = a.driverId ? (driverNames.get(a.driverId) ?? null) : null
							return (
								<Link
									key={a.id}
									to="/$workspaceId/objects/$objectId"
									params={{ workspaceId, objectId: a.id }}
									className="flex items-center gap-3 rounded-xl border border-border-subtle bg-surface-sunken px-3.5 py-2.5 text-[13.5px] transition-colors hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
								>
									{TypeIcon && (
										<TypeIcon
											aria-hidden="true"
											className={cn('size-4 shrink-0', getTypeColor(a.type).text)}
										/>
									)}
									<span className="min-w-0 flex-1 truncate">
										<span className="text-muted-foreground">{t('read.attachedTo')} </span>
										<span className="font-semibold text-foreground">{a.title}</span>
									</span>
									{driver && (
										<span className="hidden shrink-0 items-center gap-1.5 text-[12px] text-muted-foreground sm:inline-flex">
											{a.driverId && (
												<ActorAvatar
													id={a.driverId}
													name={driver}
													type={a.driverType ?? 'human'}
													className="size-4 shrink-0 text-[7.5px]"
												/>
											)}
											{driver}
										</span>
									)}
									<ChevronRight
										aria-hidden="true"
										className="size-4 shrink-0 text-muted-foreground"
									/>
								</Link>
							)
						})}
					</div>
				)}

				{isEmpty ? (
					<p className="mt-8 border-t border-border py-3 text-[14px] text-muted-foreground">
						{t('read.empty')}
					</p>
				) : asDocument ? (
					<div className="mt-8">
						<MarkdownContent content={body} />
					</div>
				) : (
					<section className="mt-8 flex flex-col gap-2">
						<SectionLabel>{t('read.tapALine')}</SectionLabel>
						<ul className="flex flex-col border-t border-border">
							{lines.map((line, i) => (
								// Lines can repeat, so the position is part of the identity.
								<li key={`${i}-${line}`} className="border-b border-border">
									<button
										type="button"
										onClick={onOpenEditor}
										className="block w-full py-3 text-left text-base font-medium hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
									>
										{line}
									</button>
								</li>
							))}
						</ul>
					</section>
				)}

				<div aria-hidden="true" className="min-h-24 flex-1" />

				{/* Pinned to the bottom of the scroll area, in the object page's composer bar shape:
				    the solid backing and the short fade keep body text from showing behind it. */}
				<div className="sticky bottom-0 z-[6] bg-gradient-to-t from-background from-70% to-transparent pb-4 pt-6">
					<div className="flex items-center gap-1.5 rounded-xl border border-border bg-card p-1.5 shadow-md">
						<Button
							type="button"
							variant="ghost"
							className="h-9 min-w-0 flex-1 justify-start gap-2 rounded-lg px-3 text-[13.5px] font-normal text-muted-foreground hover:bg-secondary hover:text-foreground"
							onClick={onAsk}
						>
							<MessageCircle aria-hidden="true" className="size-4 shrink-0" />
							<span className="truncate">{t('read.ask')}</span>
						</Button>
						<Button
							type="button"
							variant="outline"
							className="h-9 shrink-0 gap-1.5 rounded-lg px-3 text-[12.5px] font-semibold hover:border-border-strong"
							aria-label={t('read.editAndReview')}
							onClick={onOpenEditor}
						>
							{t('read.edit')}
							<span className="max-sm:hidden"> {t('read.andReview')}</span>
						</Button>
					</div>
				</div>
			</article>
		</div>
	)
}

/** Title, meta line, attached row and five text lines, in the same column as the loaded page. */
export function FileReadSkeleton() {
	return (
		<div className={PAGE_SCROLL} data-viewer-state="loading">
			<div className={cn(PAGE_COLUMN, 'min-h-0 gap-0')}>
				<Skeleton className="h-8 w-3/4 rounded-lg" />
				<Skeleton className="mt-2.5 h-4 w-1/2 rounded-lg" />
				<Skeleton className="mt-4 h-14 w-full rounded-lg" />
				<div className="mt-8 flex flex-col gap-2">
					<Skeleton className="h-4 w-full rounded-lg" />
					<Skeleton className="h-4 w-11/12 rounded-lg" />
					<Skeleton className="h-4 w-4/5 rounded-lg" />
					<Skeleton className="h-4 w-full rounded-lg" />
					<Skeleton className="h-4 w-3/5 rounded-lg" />
				</div>
			</div>
		</div>
	)
}

/** The page could not show the file: not found, or the request failed. Try again asks again. */
export function FileLoadError({
	notFound,
	onRetry,
}: {
	notFound: boolean
	onRetry: () => void
}) {
	const { t } = useTranslation('fileview')
	return (
		<div
			className="flex h-full w-full items-center justify-center p-8"
			data-viewer-state={notFound ? 'file-404' : 'load-error'}
		>
			<EmptyState
				icon={<FileQuestion size={24} aria-hidden="true" />}
				title={notFound ? t('read.notFound') : t('read.loadFailed')}
				description={notFound ? t('read.notFoundDescription') : t('read.loadFailedDescription')}
				action={
					<Button type="button" variant="outline" size="sm" onClick={onRetry}>
						{t('read.tryAgain')}
					</Button>
				}
			/>
		</div>
	)
}
