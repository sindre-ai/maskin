import { RelativeTime } from '@/components/shared/relative-time'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import {
	ResponsivePopover,
	ResponsivePopoverContent,
	ResponsivePopoverTrigger,
} from '@/components/ui/responsive-popover'
import { useActors } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useCreateFile, useFiles } from '@/hooks/use-files'
import { useObjectFileAttachments } from '@/hooks/use-object-file-attachments'
import { useCreateRelationship } from '@/hooks/use-relationships'
import {
	useUpdateUserDisplaySettings,
	useUserDisplaySettings,
} from '@/hooks/use-user-display-settings'
import { trackEvent } from '@/lib/analytics'
import type { FileListItem, RelationshipResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { formatSize } from '@/lib/file-utils'
import i18n from '@/lib/i18n'
import { Link } from '@tanstack/react-router'
import { Check, Columns3, File as FileIcon, Loader2, Plus } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

const ATTACHED_REL_TYPE = 'attached'

// Scope value the per-actor display-settings store is keyed by for the files
// table. Distinct from any real `object.type`; the route's `objectTypeSchema`
// (/^[a-z][a-z0-9_]*$/) accepts it as a scope name.
const FILES_SETTINGS_SCOPE = 'files'

type ToggleableProperty = 'size' | 'created_at' | 'modified_at' | 'kind' | 'uploaded_by'

const TOGGLEABLE_PROPERTIES: { id: ToggleableProperty; label: string }[] = [
	{ id: 'size', label: 'Size' },
	{ id: 'created_at', label: 'Created' },
	{ id: 'modified_at', label: 'Modified' },
	{ id: 'kind', label: 'Kind' },
	{ id: 'uploaded_by', label: 'Uploaded by' },
]

// Filename is locked-on. v11 defaults: Kind, Size and Modified on; Created and
// Uploaded by off. Only non-default toggles count toward the PostHog ship
// metric, so any default-ON property is invisible to the measurement. People
// with a saved choice keep it (hydration only overrides persisted keys).
const DEFAULT_VISIBLE: Record<ToggleableProperty, boolean> = {
	kind: true,
	size: true,
	uploaded_by: false,
	created_at: false,
	modified_at: true,
}

function deriveKind(file: Pick<FileListItem, 'name' | 'mimeType'>): string {
	const mime = file.mimeType?.toLowerCase() ?? ''
	if (mime.startsWith('image/')) return i18n.t('objects:detail.files.kindImage')
	if (mime === 'application/pdf') return 'PDF'
	if (mime === 'text/markdown') return 'Markdown'
	if (mime === 'text/html') return 'HTML'
	if (mime === 'text/csv') return 'CSV'
	if (mime === 'application/json') return 'JSON'
	const ext = file.name.split('.').pop()
	return ext && ext !== file.name ? ext.toUpperCase() : i18n.t('objects:detail.files.kindFile')
}

interface ObjectFilesProps {
	workspaceId: string
	objectId: string
	objectType: string
	relationships?: { asSource: RelationshipResponse[]; asTarget: RelationshipResponse[] }
}

export function ObjectFiles({
	workspaceId,
	objectId,
	objectType,
	relationships,
}: ObjectFilesProps) {
	const { t } = useTranslation('objects')
	// Collect endpoint ids from `attached` relationships in either direction,
	// then let `useFiles` resolve them against the `files` table. We deliberately
	// do NOT filter by `sourceType`/`targetType === 'file'`: some legacy edges
	// were written with a specialised label (e.g. `'bet'`, `'insight'`) even when
	// the endpoint is a file, and the label-based filter would silently drop the
	// attachment. `type === 'attached'` is the semantic file-attach type; the
	// `files.list` query returns only rows that actually live in `files`, so
	// non-file endpoints self-filter out.
	const candidateFileIds = useMemo(() => {
		if (!relationships) return [] as string[]
		const ids = new Set<string>()
		for (const rel of relationships.asSource) {
			if (rel.type !== 'attached') continue
			if (rel.targetId !== objectId) ids.add(rel.targetId)
			if (rel.sourceId !== objectId) ids.add(rel.sourceId)
		}
		for (const rel of relationships.asTarget) {
			if (rel.type !== 'attached') continue
			if (rel.sourceId !== objectId) ids.add(rel.sourceId)
			if (rel.targetId !== objectId) ids.add(rel.targetId)
		}
		return [...ids]
	}, [relationships, objectId])

	const { data: files = [] } = useFiles(workspaceId, { ids: candidateFileIds })

	const { upload, isUploading } = useObjectFileAttachments({
		workspaceId,
		objectId,
		objectType,
	})

	// Names of files in flight. The attached row only exists once the file and
	// its edge are written, so these render as placeholder rows that read
	// "Uploading…" in the Modified slot until the batch settles.
	const [pendingNames, setPendingNames] = useState<string[]>([])
	const handleUpload = useCallback(
		async (incoming: File[]) => {
			const names = incoming.map((f) => f.name)
			setPendingNames((prev) => [...prev, ...names])
			try {
				await upload(incoming)
			} finally {
				setPendingNames((prev) => {
					const next = [...prev]
					for (const n of names) {
						const i = next.indexOf(n)
						if (i >= 0) next.splice(i, 1)
					}
					return next
				})
			}
		},
		[upload],
	)

	const canWrite = useCanWrite()
	const inputRef = useRef<HTMLInputElement>(null)
	const [isDragging, setIsDragging] = useState(false)
	const [visible, setVisible] = useState<Record<ToggleableProperty, boolean>>(DEFAULT_VISIBLE)

	// Per-actor visibility persistence under `object_type = "files"`. Reuses the
	// display-settings store from PR #486; `columnVisibility` is the only field
	// we write here.
	const displaySettingsQuery = useUserDisplaySettings(workspaceId, FILES_SETTINGS_SCOPE)
	const updateDisplaySettings = useUpdateUserDisplaySettings(workspaceId)
	// Pinning the stable mutate fn into a ref keeps the write-through effect's
	// deps from churning on every render — same trick the objects page uses to
	// avoid a write-every-debounce-cycle loop.
	const updateMutateRef = useRef(updateDisplaySettings.mutate)
	updateMutateRef.current = updateDisplaySettings.mutate
	const hydratedRef = useRef(false)

	useEffect(() => {
		if (hydratedRef.current) return
		if (!displaySettingsQuery.isSuccess) return
		hydratedRef.current = true
		const persisted = displaySettingsQuery.data
		const vis = persisted?.settings.columnVisibility
		if (!vis) return
		// Apply only the keys we own; fall back to current state for any property
		// not in the persisted blob so older saves (which only had created_at /
		// modified_at) still rehydrate cleanly without zeroing the new keys.
		setVisible((prev) => ({
			size: vis.size ?? prev.size,
			created_at: vis.created_at ?? prev.created_at,
			modified_at: vis.modified_at ?? prev.modified_at,
			kind: vis.kind ?? prev.kind,
			uploaded_by: vis.uploaded_by ?? prev.uploaded_by,
		}))
	}, [displaySettingsQuery.isSuccess, displaySettingsQuery.data])

	useEffect(() => {
		if (!hydratedRef.current) return
		const handle = setTimeout(() => {
			updateMutateRef.current({
				objectType: FILES_SETTINGS_SCOPE,
				settings: { columnVisibility: visible },
			})
		}, 500)
		return () => clearTimeout(handle)
	}, [visible])

	const handleFileChange = useCallback(
		(e: React.ChangeEvent<HTMLInputElement>) => {
			const picked = e.target.files
			if (picked?.length) handleUpload(Array.from(picked))
			e.target.value = ''
		},
		[handleUpload],
	)

	const handleDrop = useCallback(
		(e: React.DragEvent) => {
			e.preventDefault()
			setIsDragging(false)
			const dropped = e.dataTransfer.files
			if (canWrite && dropped?.length) handleUpload(Array.from(dropped))
		},
		[handleUpload, canWrite],
	)

	const toggleProperty = useCallback((id: ToggleableProperty, next: boolean) => {
		setVisible((prev) => ({ ...prev, [id]: next }))
		trackEvent('files_display_property_toggled', { property: id, enabled: next })
	}, [])

	const resetDefaults = useCallback(() => {
		setVisible(DEFAULT_VISIBLE)
	}, [])

	// Active = any toggleable property differs from its default. Powers the dot
	// indicator on the trigger so the operator can tell at a glance whether the
	// current view is the stock one.
	const hasActiveOverrides = useMemo(
		() => TOGGLEABLE_PROPERTIES.some(({ id }) => visible[id] !== DEFAULT_VISIBLE[id]),
		[visible],
	)

	// Resolve uploader actor IDs to display names. Only fetched while the column
	// is on so we don't churn the actors query for an off-by-default property.
	const actorsQuery = useActors(workspaceId, { enabled: visible.uploaded_by })
	const actorNameById = useMemo(() => {
		const map = new Map<string, string>()
		for (const a of actorsQuery.data ?? []) map.set(a.id, a.name)
		return map
	}, [actorsQuery.data])

	const hasFiles = files.length > 0
	const totalCount = files.length

	return (
		<div
			onDragOver={(e) => {
				e.preventDefault()
				if (canWrite && !isDragging) setIsDragging(true)
			}}
			onDragLeave={(e) => {
				// Moving over a child fires dragleave on the section; only clear when truly leaving.
				if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return
				setIsDragging(false)
			}}
			onDrop={handleDrop}
			className={cn('rounded-md transition-colors', isDragging && 'bg-accent/5 ring-2 ring-ring')}
		>
			<div className="mb-2 flex items-center gap-2 px-2">
				<h3 className="eyebrow">{t('detail.files.title')}</h3>
				<div className="flex-1" />
				<ResponsivePopover>
					<ResponsivePopoverTrigger asChild>
						<Button
							variant="ghost"
							size="sm"
							className="relative h-6 gap-1 px-1.5 text-muted-foreground"
							title={t('detail.files.fileProps')}
							aria-label={t('detail.files.fileProps')}
						>
							<Columns3 size={13} />
							<span className="hidden text-xs sm:inline">{t('detail.files.columns')}</span>
							{hasActiveOverrides && (
								<span
									aria-hidden="true"
									className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-primary"
								/>
							)}
						</Button>
					</ResponsivePopoverTrigger>
					<ResponsivePopoverContent
						align="end"
						accessibleTitle={t('detail.files.fileProps')}
						className="w-60 p-0"
					>
						<div className="px-3 pt-2.5 pb-1.5">
							<span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
								{t('detail.files.showProps')}
							</span>
						</div>
						<div className="flex flex-col gap-px p-1" role="menu">
							<MenuRow
								checked
								label={t('detail.files.filename')}
								hint={t('detail.files.always')}
								locked
							/>
							{TOGGLEABLE_PROPERTIES.map((prop) => (
								<MenuRow
									key={prop.id}
									checked={visible[prop.id]}
									label={t(`detail.files.prop.${prop.id}`, { defaultValue: prop.label })}
									onToggle={(next) => toggleProperty(prop.id, next)}
								/>
							))}
						</div>
						<div className="border-t border-border mt-1 p-1.5">
							<button
								type="button"
								onClick={resetDefaults}
								className="rounded-sm px-1.5 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
							>
								{t('detail.files.reset')}
							</button>
						</div>
					</ResponsivePopoverContent>
				</ResponsivePopover>
				<ViewerTooltip>
					<Button
						variant="ghost"
						size="icon"
						className="size-6 text-muted-foreground"
						title={t('detail.files.attach')}
						aria-label={t('detail.files.attach')}
						onClick={() => inputRef.current?.click()}
						disabled={isUploading || !canWrite}
					>
						{isUploading ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
					</Button>
				</ViewerTooltip>
			</div>

			{isDragging && (
				<p className="px-2 pb-1.5 text-xs font-medium text-foreground">{t('detail.files.drop')}</p>
			)}

			<input ref={inputRef} type="file" multiple className="hidden" onChange={handleFileChange} />

			{hasFiles || pendingNames.length > 0 ? (
				<ul className="flex flex-col gap-1 m-0 p-0 list-none">
					{pendingNames.map((name, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: names can repeat; the list is append/remove only
						<li key={`pending-${name}-${i}`}>
							<div className="flex items-center gap-2.5 rounded-[9px] p-2">
								<span
									aria-hidden="true"
									className="grid size-[26px] shrink-0 place-items-center rounded-[7px] bg-muted text-muted-foreground"
								>
									<FileIcon size={13} />
								</span>
								<span className="min-w-0 flex-1 leading-tight">
									<span className="block truncate text-[12.5px] font-semibold text-foreground">
										{name}
									</span>
									<span className="mt-px block text-[10.5px] text-muted-foreground">
										{t('detail.files.uploading')}
									</span>
								</span>
							</div>
						</li>
					))}
					{files.map((file) => (
						<FileRow
							key={file.id}
							workspaceId={workspaceId}
							file={file}
							visible={visible}
							uploaderName={actorNameById.get(file.createdBy)}
						/>
					))}
				</ul>
			) : (
				// Mockup 1495 — plain copy, not a dropzone. Attaching still runs
				// through the header's `+` (or a drag onto this whole section).
				<p className="px-2 py-0.5 text-xs text-muted-foreground">
					{isUploading ? t('detail.files.uploading') : t('detail.files.none')}
				</p>
			)}
		</div>
	)
}

interface MenuRowProps {
	checked: boolean
	label: string
	hint?: string
	locked?: boolean
	onToggle?: (next: boolean) => void
}

function MenuRow({ checked, label, hint, locked, onToggle }: MenuRowProps) {
	const interactive = !locked && onToggle
	return (
		<button
			type="button"
			role="menuitemcheckbox"
			aria-checked={checked}
			aria-disabled={locked ? true : undefined}
			onClick={interactive ? () => onToggle(!checked) : undefined}
			className={cn(
				'flex items-center gap-2 rounded-sm px-2 py-1.5 text-sm text-left min-h-8 transition-colors',
				interactive ? 'hover:bg-accent cursor-pointer' : 'cursor-default opacity-90',
			)}
		>
			<span
				className={cn(
					'inline-flex h-3.5 w-3.5 items-center justify-center shrink-0',
					checked ? 'text-foreground' : 'text-muted-foreground',
				)}
			>
				{checked ? <Check size={14} /> : null}
			</span>
			<span className="flex-1">{label}</span>
			{hint && <span className="text-[11px] text-muted-foreground">{hint}</span>}
		</button>
	)
}

interface FileRowProps {
	workspaceId: string
	file: FileListItem
	visible: Record<ToggleableProperty, boolean>
	uploaderName: string | undefined
}

function FileRow({ workspaceId, file, visible, uploaderName }: FileRowProps) {
	const { t } = useTranslation('objects')
	const metaCells: { key: ToggleableProperty; node: React.ReactNode }[] = []
	if (visible.kind) {
		metaCells.push({
			key: 'kind',
			node: <span className="whitespace-nowrap">{deriveKind(file)}</span>,
		})
	}
	if (visible.size) {
		metaCells.push({
			key: 'size',
			node: (
				<span className="font-mono tabular-nums whitespace-nowrap">
					{formatSize(file.sizeBytes)}
				</span>
			),
		})
	}
	if (visible.created_at) {
		metaCells.push({
			key: 'created_at',
			node: (
				<span className="tabular-nums whitespace-nowrap">
					{t('detail.files.prop.created_at')} <RelativeTime date={file.createdAt} />
				</span>
			),
		})
	}
	if (visible.modified_at) {
		metaCells.push({
			key: 'modified_at',
			node: (
				<span className="tabular-nums whitespace-nowrap">
					{t('detail.files.prop.modified_at')} <RelativeTime date={file.updatedAt} />
				</span>
			),
		})
	}
	if (visible.uploaded_by) {
		metaCells.push({
			key: 'uploaded_by',
			node: <span className="whitespace-nowrap">{uploaderName ?? '—'}</span>,
		})
	}

	return (
		<li>
			<Link
				to="/$workspaceId/files/$fileId"
				params={{ workspaceId, fileId: file.id }}
				target="_blank"
				rel="noopener noreferrer"
				className="flex items-center gap-2.5 rounded-[9px] p-2 transition-colors hover:bg-muted/60"
			>
				<span
					aria-hidden="true"
					className="grid size-[26px] shrink-0 place-items-center rounded-[7px] bg-muted text-muted-foreground"
				>
					<FileIcon size={13} />
				</span>
				<span className="min-w-0 flex-1 leading-tight">
					<span className="block truncate text-[12.5px] font-semibold text-foreground">
						{file.name}
					</span>
					{metaCells.length > 0 && (
						<span className="mt-px flex flex-wrap items-center gap-x-1.5 text-[10.5px] text-muted-foreground">
							{metaCells.map((cell, i) => (
								<span key={cell.key} className="inline-flex items-center gap-1.5">
									{i > 0 && (
										<span aria-hidden="true" className="opacity-50">
											·
										</span>
									)}
									{cell.node}
								</span>
							))}
						</span>
					)}
				</span>
			</Link>
		</li>
	)
}
