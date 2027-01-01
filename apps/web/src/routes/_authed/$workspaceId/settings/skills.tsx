import {
	DisplayPanel,
	type DisplayPanelColumn,
} from '@/components/objects/data-table/display-panel'
import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { EditLockToggle } from '@/components/shared/edit-lock-toggle'
import { EmptyState } from '@/components/shared/empty-state'
import { FormError } from '@/components/shared/form-error'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { PendingChangeCard } from '@/components/shared/pending-change-card'
import { PendingChangeBadge, PendingChangeCount } from '@/components/shared/pending-change-count'
import { RelativeTime } from '@/components/shared/relative-time'
import { RouteError } from '@/components/shared/route-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { Textarea } from '@/components/ui/textarea'
import { useCanWrite } from '@/hooks/use-can-write'
import {
	useCreateWorkspaceSkill,
	useDeleteWorkspaceSkill,
	useUpdateWorkspaceSkill,
	useUploadWorkspaceSkill,
	useWorkspaceSkill,
	useWorkspaceSkillFiles,
	useWorkspaceSkills,
} from '@/hooks/use-workspace-skills'
import { ApiError, type WorkspaceSkillListItem, api } from '@/lib/api'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { PILL_BUTTON } from '@/lib/pill-button'
import { useWorkspace } from '@/lib/workspace-context'
import { viewerReadOnlyMessage } from '@/lib/workspace-role'
import { parseSkillMd, skillNameSchema } from '@maskin/shared'
import { createFileRoute, useNavigate, useSearch } from '@tanstack/react-router'
import { zipSync } from 'fflate'
import {
	AlertTriangle,
	ChevronDown,
	ChevronRight,
	Download,
	FileUp,
	Folder,
	FolderUp,
	Lock,
	MoreHorizontal,
	Pencil,
	Plus,
	RefreshCw,
	Trash2,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

type SkillSort = 'name' | 'createdAt' | 'updatedAt'
type SkillOrder = 'asc' | 'desc'

const SKILL_SORT_IDS = new Set<SkillSort>(['name', 'createdAt', 'updatedAt'])

export const Route = createFileRoute('/_authed/$workspaceId/settings/skills')({
	component: SkillsPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
	// `skill` is the link an agent writes to send someone to one skill (?skill=release-gate):
	// it opens that skill's dialog. A name that matches no skill leaves the page as it is.
	validateSearch: (search: Record<string, unknown>) => ({
		skill: typeof search.skill === 'string' ? search.skill : undefined,
		sort:
			typeof search.sort === 'string' && SKILL_SORT_IDS.has(search.sort as SkillSort)
				? (search.sort as SkillSort)
				: ('name' as SkillSort),
		order:
			typeof search.order === 'string' && (search.order === 'asc' || search.order === 'desc')
				? (search.order as SkillOrder)
				: ('asc' as SkillOrder),
	}),
})

const SKILL_TEMPLATE = `---
name: my-skill
description: What this skill does and when to use it
---

Instructions for the agent...
`

const MAX_UPLOAD_RETRIES = 5

// Every attached skill adds its name and description to each session's skill index. The limit is
// soft: a longer description saves, with a warning. 500 characters is about 125 tokens, picked from
// a sample of the workspace's skills where about a third run longer.
export const SKILL_DESCRIPTION_SOFT_LIMIT = 500

// What one skill adds to a session's index: its name and description, at about 4 characters a token.
export function estimateSkillIndexTokens(name: string, description: string): number {
	return Math.ceil((name.length + description.length) / 4)
}

function descriptionOf(content: string): string {
	try {
		return parseSkillMd(content).description
	} catch {
		return ''
	}
}

// The drop-zone, file picker, and Replace bundle picker all accept the same
// set. Browsers vary on `.zip` MIME — Safari sends 'application/zip', Chrome
// sometimes sends 'application/x-zip-compressed', so we list both extension
// and MIME forms to keep the OS picker permissive.
const SKILL_UPLOAD_ACCEPT =
	'.md,.markdown,text/markdown,.zip,application/zip,application/x-zip-compressed'

// Mirrors apps/dev/src/lib/skill-bundles.ts (SKILL_BUNDLE_MAX_*). Not shared
// code — apps/web can't import from apps/dev — so this is a client-side
// pre-check that fails fast with a friendly message; the server enforces the
// real limits regardless.
const FOLDER_MAX_UNCOMPRESSED_BYTES = 10 * 1024 * 1024 // 10 MB
const FOLDER_MAX_ENTRY_BYTES = 5 * 1024 * 1024 // 5 MB
const FOLDER_MAX_ENTRIES = 500

type DialogState =
	| { kind: 'closed' }
	| { kind: 'create' }
	| { kind: 'edit'; name: string }
	| { kind: 'delete'; name: string }

type UploadSummary = { imported: number; failed: { name: string; reason: string }[] }

function SkillsPage() {
	const { t } = useTranslation('area')
	const { workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const navigate = useNavigate()
	const {
		sort,
		order,
		skill: linkedSkill,
	} = useSearch({ from: '/_authed/$workspaceId/settings/skills' })
	const { data: skills, isLoading } = useWorkspaceSkills(workspaceId)
	const [dialog, setDialog] = useState<DialogState>({ kind: 'closed' })
	const createMutation = useCreateWorkspaceSkill(workspaceId)
	const uploadMutation = useUploadWorkspaceSkill(workspaceId)
	const [isDragging, setIsDragging] = useState(false)
	const [isUploading, setIsUploading] = useState(false)
	const [summary, setSummary] = useState<UploadSummary | null>(null)
	const inputRef = useRef<HTMLInputElement>(null)
	const folderInputRef = useRef<HTMLInputElement>(null)

	const sortColumns = useMemo<DisplayPanelColumn[]>(
		() => [
			{ id: 'name', label: t('skills.list.columnName'), canHide: false },
			{ id: 'createdAt', label: t('skills.list.columnCreated'), canHide: false },
			{ id: 'updatedAt', label: t('skills.list.columnUpdated'), canHide: false },
		],
		[t],
	)

	// A link naming a skill opens it once the list has loaded. Once only, so closing the
	// dialog does not bring it back.
	const linkOpened = useRef(false)
	useEffect(() => {
		if (linkOpened.current || !linkedSkill || !skills) return
		linkOpened.current = true
		const wanted = linkedSkill.trim().toLowerCase()
		const match = skills.find((s) => s.name.toLowerCase() === wanted)
		if (match) setDialog({ kind: 'edit', name: match.name })
	}, [linkedSkill, skills])

	const rawList = skills ?? []
	const existingNames = rawList.map((s) => s.name)

	const list = useMemo(() => sortSkills(rawList, sort, order), [rawList, sort, order])

	const updateSort = useCallback(
		(updates: { sort?: SkillSort; order?: SkillOrder }) => {
			navigate({
				to: '/$workspaceId/settings/skills',
				params: { workspaceId },
				search: { sort, order, skill: undefined, ...updates },
				replace: true,
			})
		},
		[navigate, workspaceId, sort, order],
	)

	const handleFiles = useCallback(
		async (files: FileList | File[]) => {
			const fileList = Array.from(files).filter((f) => f.size > 0)
			if (fileList.length === 0) return

			setIsUploading(true)
			setSummary(null)

			// Track names claimed by in-flight .md uploads so two invalid files that
			// sanitise to the same base name get unique suffixes. Zip uploads go
			// through the multipart endpoint, which derives the name server-side.
			const claimed = new Set(existingNames)
			const result: UploadSummary = { imported: 0, failed: [] }

			const uploads = fileList.map(async (file) => {
				const isZip = /\.zip$/i.test(file.name)
				if (isZip) {
					try {
						// Server is the source of truth for is_folder / is_valid — the
						// row lands either way, malformed bundles surface via AlertTriangle
						// on the row instead of bouncing here.
						await uploadMutation.mutateAsync({ file })
						result.imported++
					} catch (err) {
						const reason =
							err instanceof ApiError || err instanceof Error
								? err.message
								: t('skills.list.uploadFailed')
						result.failed.push({ name: file.name, reason })
					}
					return
				}

				const text = await file.text()
				const { baseName, content } = toSkillUpload(text, file.name)
				let name = uniqueName(baseName, claimed)
				claimed.add(name)

				for (let attempt = 0; attempt < MAX_UPLOAD_RETRIES; attempt++) {
					try {
						await createMutation.mutateAsync({ name, content })
						result.imported++
						return
					} catch (err) {
						if (err instanceof ApiError && err.status === 409) {
							claimed.add(name)
							name = uniqueName(baseName, claimed)
							claimed.add(name)
							continue
						}
						const reason =
							err instanceof ApiError || err instanceof Error
								? err.message
								: t('skills.list.uploadFailed')
						result.failed.push({ name: file.name, reason })
						return
					}
				}
				result.failed.push({ name: file.name, reason: t('skills.list.nameCollisions') })
			})

			await Promise.allSettled(uploads)
			setIsUploading(false)
			setSummary(result)
		},
		[createMutation, uploadMutation, existingNames, t],
	)

	const openFilePicker = useCallback(() => inputRef.current?.click(), [])
	const openFolderPicker = useCallback(() => folderInputRef.current?.click(), [])

	const handleFileChange = useCallback(
		(e: React.ChangeEvent<HTMLInputElement>) => {
			if (e.target.files && e.target.files.length > 0) {
				void handleFiles(e.target.files)
			}
			e.target.value = ''
		},
		[handleFiles],
	)

	const handleFolderChange = useCallback(
		async (e: React.ChangeEvent<HTMLInputElement>) => {
			const files = e.target.files ? Array.from(e.target.files) : []
			e.target.value = ''
			if (files.length === 0) return

			setIsUploading(true)
			setSummary(null)
			const result = await zipFolderFiles(files)
			if ('error' in result) {
				setIsUploading(false)
				const folderName = files[0].webkitRelativePath.split('/')[0] || files[0].name
				setSummary({ imported: 0, failed: [{ name: folderName, reason: result.error }] })
				return
			}
			// handleFiles owns isUploading/summary from here — it routes the zipped
			// folder through the same multipart path a hand-zipped .zip takes.
			await handleFiles([result.file])
		},
		[handleFiles],
	)

	const dropHandlers = {
		onDragOver: (e: React.DragEvent) => {
			e.preventDefault()
			setIsDragging(true)
		},
		onDragLeave: () => setIsDragging(false),
		onDrop: (e: React.DragEvent) => {
			e.preventDefault()
			setIsDragging(false)
			if (canWrite && e.dataTransfer.files.length > 0) {
				void handleFiles(e.dataTransfer.files)
			}
		},
	}

	const headerActions = (
		<div className="flex flex-wrap items-center gap-2">
			<DisplayPanel
				columns={sortColumns}
				sort={sort}
				onSortChange={(value) => updateSort({ sort: value as SkillSort })}
				order={order}
				onOrderChange={(value) => updateSort({ order: value })}
				showView={false}
			/>
			<ImportSkillButton
				onImportFile={openFilePicker}
				onImportFolder={openFolderPicker}
				disabled={isUploading}
			/>
			<ViewerTooltip>
				<Button
					size="sm"
					className={PILL_BUTTON}
					disabled={!canWrite}
					onClick={() => setDialog({ kind: 'create' })}
				>
					<Plus size={14} className="mr-1" />
					{t('skills.list.create')}
				</Button>
			</ViewerTooltip>
		</div>
	)

	return (
		<div className="max-w-[760px]">
			<SettingsPageTitle title={t('skills.list.title')} />
			<div className="mb-2 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
				<h2 className="min-w-0 px-2 text-[15px] font-semibold text-foreground">
					{t('skills.list.workspaceSkills')}
				</h2>
				{headerActions}
			</div>

			{isLoading ? (
				<ListSkeleton />
			) : list.length === 0 ? (
				<div
					{...dropHandlers}
					className={cn(
						'rounded-lg border-2 border-dashed transition-colors',
						isDragging ? 'border-brand bg-brand-subtle' : 'border-border',
						isUploading && 'pointer-events-none opacity-50',
					)}
				>
					<EmptyState
						title={
							isUploading
								? t('skills.list.uploading')
								: isDragging
									? t('skills.list.dropToImport')
									: t('skills.list.empty')
						}
						description={t('skills.list.emptyDescription')}
						action={
							<div className="flex flex-wrap items-center gap-2">
								<ImportSkillButton
									onImportFile={openFilePicker}
									onImportFolder={openFolderPicker}
									disabled={isUploading}
								/>
								<ViewerTooltip>
									<Button
										size="sm"
										disabled={!canWrite}
										onClick={() => setDialog({ kind: 'create' })}
									>
										<Plus size={14} className="mr-1" />
										{t('skills.list.create')}
									</Button>
								</ViewerTooltip>
							</div>
						}
					/>
				</div>
			) : (
				<div className="space-y-3">
					<PendingChangeCount kind="skill" />
					<div className="divide-y divide-border-subtle border-y border-border-subtle">
						{list.map((skill) => (
							<SkillRow
								key={skill.id}
								skill={skill}
								workspaceId={workspaceId}
								onEdit={() => setDialog({ kind: 'edit', name: skill.name })}
								onDelete={() => setDialog({ kind: 'delete', name: skill.name })}
							/>
						))}
					</div>
				</div>
			)}

			{summary && (summary.imported > 0 || summary.failed.length > 0) && (
				<div className="mt-3 text-xs text-muted-foreground">
					{summary.imported > 0 && (
						<span>{t('skills.list.imported', { count: summary.imported })}</span>
					)}
					{summary.failed.length > 0 && (
						<span className="ml-1 text-error">
							{t('skills.list.failed', {
								failed: summary.failed.length,
								reason: summary.failed[0]?.reason,
							})}
						</span>
					)}
				</div>
			)}

			<input
				ref={inputRef}
				type="file"
				accept={SKILL_UPLOAD_ACCEPT}
				multiple
				className="hidden"
				onChange={handleFileChange}
			/>
			<input
				ref={folderInputRef}
				type="file"
				// @ts-expect-error — webkitdirectory is a non-standard but universally
				// supported attribute (Chrome, Firefox, Safari, Edge) with no React/DOM
				// typing; it's not part of the `accept`-based file filtering above.
				webkitdirectory=""
				multiple
				className="hidden"
				onChange={handleFolderChange}
			/>

			{(dialog.kind === 'create' || dialog.kind === 'edit') && (
				<SkillDialog
					workspaceId={workspaceId}
					editingName={dialog.kind === 'edit' ? dialog.name : null}
					onClose={() => setDialog({ kind: 'closed' })}
				/>
			)}

			{dialog.kind === 'delete' && (
				<DeleteSkillDialog
					workspaceId={workspaceId}
					name={dialog.name}
					onClose={() => setDialog({ kind: 'closed' })}
				/>
			)}
		</div>
	)
}

function ImportSkillButton({
	onImportFile,
	onImportFolder,
	disabled,
}: {
	onImportFile: () => void
	onImportFolder: () => void
	disabled: boolean
}) {
	const { t } = useTranslation('area')
	const canWrite = useCanWrite()
	return (
		<DropdownMenu>
			<ViewerTooltip>
				<DropdownMenuTrigger asChild>
					<Button
						variant="outline"
						size="sm"
						className={PILL_BUTTON}
						disabled={disabled || !canWrite}
					>
						<FileUp size={14} className="mr-1" />
						{t('skills.import.button')}
						<ChevronDown size={14} className="ml-1" />
					</Button>
				</DropdownMenuTrigger>
			</ViewerTooltip>
			<DropdownMenuContent align="start">
				<DropdownMenuItem onClick={onImportFile}>
					<FileUp size={14} className="mr-2" />
					{t('skills.import.fromFile')}
				</DropdownMenuItem>
				<DropdownMenuItem onClick={onImportFolder}>
					<FolderUp size={14} className="mr-2" />
					{t('skills.import.fromFolder')}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

function SkillRow({
	skill,
	workspaceId,
	onEdit,
	onDelete,
}: {
	skill: WorkspaceSkillListItem
	workspaceId: string
	onEdit: () => void
	onDelete: () => void
}) {
	const { t } = useTranslation('area')
	const canWrite = useCanWrite()
	const [expanded, setExpanded] = useState(false)
	const replaceInputRef = useRef<HTMLInputElement>(null)
	const replaceFolderInputRef = useRef<HTMLInputElement>(null)
	const uploadMutation = useUploadWorkspaceSkill(workspaceId)
	const [downloading, setDownloading] = useState(false)
	const [downloadError, setDownloadError] = useState<string | null>(null)
	const [replaceError, setReplaceError] = useState<string | null>(null)

	const handleRowClick = () => {
		if (skill.isFolder) {
			setExpanded((v) => !v)
		} else {
			onEdit()
		}
	}

	const handleReplaceClick = (e: React.MouseEvent) => {
		e.stopPropagation()
		replaceInputRef.current?.click()
	}

	const handleReplaceFolderClick = (e: React.MouseEvent) => {
		e.stopPropagation()
		replaceFolderInputRef.current?.click()
	}

	const handleReplaceFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0]
		e.target.value = ''
		if (!file) return
		setReplaceError(null)
		try {
			await uploadMutation.mutateAsync({ file, skillId: skill.id })
		} catch (err) {
			setReplaceError(err instanceof Error ? err.message : t('skills.row.replaceFailed'))
			// Row stays expanded so the user sees the error next to the controls.
		}
	}

	const handleReplaceFolder = async (e: React.ChangeEvent<HTMLInputElement>) => {
		const files = e.target.files ? Array.from(e.target.files) : []
		e.target.value = ''
		if (files.length === 0) return
		setReplaceError(null)
		const result = await zipFolderFiles(files)
		if ('error' in result) {
			setReplaceError(result.error)
			return
		}
		try {
			await uploadMutation.mutateAsync({ file: result.file, skillId: skill.id })
		} catch (err) {
			setReplaceError(err instanceof Error ? err.message : t('skills.row.replaceFailed'))
		}
	}

	const handleDownload = async (e: React.MouseEvent) => {
		e.stopPropagation()
		setDownloadError(null)
		setDownloading(true)
		try {
			const { blob, filename } = await api.workspaceSkills.download(workspaceId, skill.id)
			triggerBlobDownload(blob, filename)
		} catch (err) {
			setDownloadError(err instanceof Error ? err.message : t('skills.row.downloadFailed'))
		} finally {
			setDownloading(false)
		}
	}

	return (
		<div className="transition-colors">
			<div className="flex items-center pr-2 transition-colors hover:bg-secondary/60">
				<button
					type="button"
					onClick={handleRowClick}
					aria-expanded={skill.isFolder ? expanded : undefined}
					className="flex min-w-0 flex-1 items-center gap-3 rounded-md py-3 pl-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					{skill.isFolder && (
						<ChevronRight
							size={14}
							className={cn(
								'shrink-0 text-muted-foreground transition-transform',
								expanded && 'rotate-90',
							)}
							aria-hidden="true"
						/>
					)}
					<span className="block flex-1 min-w-0">
						<span className="flex items-center gap-2 flex-wrap">
							{!skill.isValid && (
								<span
									className="shrink-0 text-warning"
									title={t('skills.row.invalidTitle')}
									aria-label={t('skills.row.invalidLabel')}
								>
									<AlertTriangle size={14} />
								</span>
							)}
							<span className="truncate text-[15px] font-medium text-foreground">{skill.name}</span>
							{skill.edit_locked === true && (
								<Lock
									size={12}
									className="shrink-0 text-muted-foreground"
									aria-label={t('skills.row.lockedAria')}
								/>
							)}
							<PendingChangeBadge kind="skill" id={skill.id} />
							{skill.isFolder && (
								<span
									className="shrink-0 inline-flex items-center gap-1 rounded-md bg-card px-1.5 py-0.5 text-xs text-muted-foreground"
									title={t('skills.row.filesInBundle', { count: skill.fileCount ?? 0 })}
								>
									<Folder size={12} aria-hidden="true" />
									{t('skills.row.fileCount', { count: skill.fileCount ?? 0 })}
								</span>
							)}
						</span>
						{skill.description ? (
							<span className="block truncate text-[13px] text-muted-foreground">
								{skill.description}
							</span>
						) : !skill.isValid ? (
							<span className="block truncate text-xs text-warning">
								{skill.isFolder ? t('skills.row.missingSkillMd') : t('skills.row.notLoaded')}
							</span>
						) : null}
					</span>
					<span
						className="shrink-0 text-xs text-muted-foreground"
						title={t('skills.row.costTitle')}
					>
						{t('skills.row.costTokens', {
							tokens: estimateSkillIndexTokens(skill.name, skill.description ?? ''),
						})}
					</span>
					<RelativeTime date={skill.updatedAt} className="text-xs text-muted-foreground shrink-0" />
				</button>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							size="icon"
							className="text-muted-foreground"
							aria-label={t('skills.row.actionsFor', { name: skill.name })}
							onClick={(e) => e.stopPropagation()}
						>
							<MoreHorizontal size={16} />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
						{/* A disabled menu item ignores the pointer, so its explanation hangs off a wrapper. */}
						<div title={canWrite ? undefined : viewerReadOnlyMessage()}>
							<DropdownMenuItem onClick={onEdit} disabled={!canWrite}>
								<Pencil size={14} className="mr-2" />
								{t('shared:action.edit')}
							</DropdownMenuItem>
							<DropdownMenuItem
								onClick={onDelete}
								disabled={!canWrite}
								className="text-error focus:text-error"
							>
								<Trash2 size={14} className="mr-2" />
								{t('shared:action.delete')}
							</DropdownMenuItem>
						</div>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>

			{skill.isFolder && expanded && (
				<div className="border-t border-border px-4 py-3 space-y-3">
					<FolderFileTree
						workspaceId={workspaceId}
						skillId={skill.id}
						expectedCount={skill.fileCount ?? 0}
					/>
					<div className="flex flex-wrap items-center gap-2">
						<Button
							variant="outline"
							size="sm"
							onClick={handleDownload}
							disabled={downloading || uploadMutation.isPending}
							aria-label={t('skills.row.downloadAria', { name: skill.name })}
						>
							<Download size={14} className="mr-1" />
							{downloading ? t('skills.row.preparing') : t('skills.row.downloadZip')}
						</Button>
						<ViewerTooltip>
							<Button
								variant="outline"
								size="sm"
								onClick={handleReplaceClick}
								disabled={!canWrite || uploadMutation.isPending}
								aria-label={t('skills.row.replaceAria', { name: skill.name })}
							>
								<RefreshCw size={14} className="mr-1" />
								{uploadMutation.isPending
									? t('skills.row.uploading')
									: t('skills.row.replaceBundle')}
							</Button>
						</ViewerTooltip>
						<ViewerTooltip>
							<Button
								variant="outline"
								size="sm"
								onClick={handleReplaceFolderClick}
								disabled={!canWrite || uploadMutation.isPending}
								aria-label={t('skills.row.replaceFolderAria', { name: skill.name })}
							>
								<FolderUp size={14} className="mr-1" />
								{uploadMutation.isPending
									? t('skills.row.uploading')
									: t('skills.row.replaceFolder')}
							</Button>
						</ViewerTooltip>
						<input
							ref={replaceInputRef}
							type="file"
							accept=".zip,application/zip,application/x-zip-compressed"
							className="hidden"
							onChange={handleReplaceFile}
						/>
						<input
							ref={replaceFolderInputRef}
							type="file"
							// @ts-expect-error — webkitdirectory has no React/DOM typing; see the
							// page-level folder input above for the same suppression.
							webkitdirectory=""
							multiple
							className="hidden"
							onChange={handleReplaceFolder}
						/>
					</div>
					{downloadError && <p className="text-xs text-error">{downloadError}</p>}
					{replaceError && <p className="text-xs text-error">{replaceError}</p>}
				</div>
			)}
		</div>
	)
}

function FolderFileTree({
	workspaceId,
	skillId,
	expectedCount,
}: {
	workspaceId: string
	skillId: string
	expectedCount: number
}) {
	const { t } = useTranslation('area')
	const { data, isLoading, error } = useWorkspaceSkillFiles(workspaceId, skillId, true)

	if (isLoading) {
		return (
			<p className="text-xs text-muted-foreground">
				{t('skills.files.loading', { count: expectedCount })}
			</p>
		)
	}
	if (error) {
		return (
			<p className="text-xs text-error">
				{error instanceof Error ? error.message : t('skills.files.loadFailed')}
			</p>
		)
	}
	if (!data || data.length === 0) {
		return <p className="text-xs text-muted-foreground">{t('skills.files.none')}</p>
	}

	return (
		<ul className="space-y-1" aria-label={t('skills.files.listLabel')}>
			{data.map((file) => (
				<li key={file.relativePath} className="flex items-center justify-between gap-2 font-mono">
					<span className="text-foreground text-xs truncate">{file.relativePath}</span>
					<span className="text-muted-foreground text-xs shrink-0">
						{formatSize(file.sizeBytes)}
					</span>
				</li>
			))}
		</ul>
	)
}

function SkillDialog({
	workspaceId,
	editingName,
	onClose,
}: {
	workspaceId: string
	editingName: string | null
	onClose: () => void
}) {
	const { t } = useTranslation('area')
	const isEdit = editingName !== null
	const existing = useWorkspaceSkill(workspaceId, editingName)
	const createMutation = useCreateWorkspaceSkill(workspaceId)
	const updateMutation = useUpdateWorkspaceSkill(workspaceId)
	// A viewer can open a skill to read it; the fields and Save stay off.
	const canWrite = useCanWrite()

	const [name, setName] = useState(editingName ?? '')
	const [content, setContent] = useState(isEdit ? '' : SKILL_TEMPLATE)
	const [error, setError] = useState<string | null>(null)

	// Follows the stored text only when it changes (the first load, or an approval applying a
	// waiting change), so switching Lock does not wipe what is being typed.
	const storedContent = existing.data?.content
	useEffect(() => {
		if (storedContent !== undefined) {
			setContent(storedContent)
		}
	}, [storedContent])

	const pending = createMutation.isPending || updateMutation.isPending
	const descriptionLength = descriptionOf(content).length
	const loadingExisting = isEdit && existing.isLoading
	const canSave =
		canWrite && !pending && !loadingExisting && name.trim().length > 0 && content.trim().length > 0

	const handleSave = (e?: React.FormEvent) => {
		e?.preventDefault()
		if (!canSave) return
		setError(null)
		const trimmedName = name.trim()

		const nameResult = skillNameSchema.safeParse(trimmedName)
		if (!nameResult.success) {
			setError(nameResult.error.issues[0]?.message ?? t('skills.dialog.invalidName'))
			return
		}

		const onError = (err: unknown) => {
			if (err instanceof ApiError) {
				setError(err.message)
			} else if (err instanceof Error) {
				setError(err.message)
			} else {
				setError(t('skills.dialog.saveFailed'))
			}
		}

		if (isEdit && editingName) {
			const renamed = trimmedName !== editingName
			updateMutation.mutate(
				{
					name: editingName,
					data: renamed ? { name: trimmedName, content } : { content },
					newName: renamed ? trimmedName : undefined,
				},
				{ onSuccess: () => onClose(), onError },
			)
		} else {
			createMutation.mutate({ name: trimmedName, content }, { onSuccess: () => onClose(), onError })
		}
	}

	return (
		<ResponsiveDialog open onOpenChange={(v) => !v && onClose()}>
			<ResponsiveDialogContent className="sm:max-w-2xl">
				<form onSubmit={handleSave} className="contents">
					<ResponsiveDialogHeader>
						<ResponsiveDialogTitle>
							{isEdit ? t('skills.dialog.editTitle') : t('skills.list.create')}
						</ResponsiveDialogTitle>
						<ResponsiveDialogDescription>
							{t('skills.dialog.description')}
						</ResponsiveDialogDescription>
					</ResponsiveDialogHeader>

					<div className="space-y-3 flex-1 min-h-0 overflow-y-auto">
						{isEdit && editingName && existing.data && (
							<>
								<EditLockToggle
									itemLabel="skill"
									locked={existing.data.edit_locked === true}
									pending={updateMutation.isPending}
									onChange={(next) =>
										updateMutation.mutate(
											{ name: editingName, data: { edit_locked: next } },
											{ onError: () => setError(t('skills.lockFailed', { name: editingName })) },
										)
									}
								/>
								<PendingChangeCard
									kind="skill"
									id={existing.data.id}
									locked={existing.data.edit_locked === true}
								/>
							</>
						)}
						<div>
							<Label htmlFor="skill-name">{t('skills.dialog.name')}</Label>
							<Input
								id="skill-name"
								value={name}
								onChange={(e) => setName(e.target.value)}
								placeholder={t('skills.dialog.namePlaceholder')}
								autoFocus={!isEdit}
								readOnly={!canWrite}
							/>
						</div>
						<div>
							<Label htmlFor="skill-content">SKILL.md</Label>
							<Textarea
								id="skill-content"
								value={content}
								onChange={(e) => setContent(e.target.value)}
								placeholder={SKILL_TEMPLATE}
								className="min-h-[280px] font-mono text-sm"
								disabled={loadingExisting}
								readOnly={!canWrite}
							/>
							{descriptionLength > SKILL_DESCRIPTION_SOFT_LIMIT && (
								<output className="mt-1 block text-xs text-warning">
									{t('skills.dialog.descriptionTooLong', {
										length: descriptionLength,
										limit: SKILL_DESCRIPTION_SOFT_LIMIT,
									})}
								</output>
							)}
							{isEdit && (
								<p className="mt-1 text-xs text-muted-foreground">
									{t('skills.dialog.frontmatterNote')}
								</p>
							)}
						</div>
						<FormError error={error ?? undefined} />
					</div>

					<ResponsiveDialogFooter>
						<Button type="button" variant="ghost" onClick={onClose} disabled={pending}>
							{t('shared:action.cancel')}
						</Button>
						<ViewerTooltip>
							<Button type="submit" disabled={!canSave}>
								{pending ? t('skills.dialog.saving') : t('shared:action.save')}
							</Button>
						</ViewerTooltip>
					</ResponsiveDialogFooter>
				</form>
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}

function DeleteSkillDialog({
	workspaceId,
	name,
	onClose,
}: {
	workspaceId: string
	name: string
	onClose: () => void
}) {
	const { t } = useTranslation('area')
	const deleteMutation = useDeleteWorkspaceSkill(workspaceId)
	const [error, setError] = useState<string | null>(null)

	const handleDelete = () => {
		setError(null)
		deleteMutation.mutate(name, {
			onSuccess: () => onClose(),
			onError: (err) => {
				if (err instanceof ApiError) setError(err.message)
				else if (err instanceof Error) setError(err.message)
				else setError(t('skills.delete.failed'))
			},
		})
	}

	return (
		<Dialog open onOpenChange={(v) => !v && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t('skills.delete.title')}</DialogTitle>
					<DialogDescription>
						<Trans
							t={t}
							i18nKey="skills.delete.description"
							values={{ name }}
							components={{ mono: <span className="font-mono text-foreground" /> }}
						/>
					</DialogDescription>
				</DialogHeader>
				<FormError error={error ?? undefined} />
				<DialogFooter>
					<Button variant="ghost" onClick={onClose} disabled={deleteMutation.isPending}>
						{t('shared:action.cancel')}
					</Button>
					<Button variant="destructive" onClick={handleDelete} disabled={deleteMutation.isPending}>
						{deleteMutation.isPending ? t('skills.delete.deleting') : t('shared:action.delete')}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}

// ── Helpers ────────────────────────────────────────────────────────────────

export function sortSkills(
	skills: WorkspaceSkillListItem[],
	sort: SkillSort,
	order: SkillOrder,
): WorkspaceSkillListItem[] {
	const dir = order === 'asc' ? 1 : -1
	return [...skills].sort((a, b) => {
		if (sort === 'name') {
			return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) * dir
		}
		// createdAt / updatedAt are ISO strings — lexicographic compare matches chronological order.
		const av = a[sort]
		const bv = b[sort]
		if (av === bv) return 0
		return (av < bv ? -1 : 1) * dir
	})
}

export function toSkillUpload(
	text: string,
	fileName: string,
): { baseName: string; content: string } {
	try {
		const parsed = parseSkillMd(text)
		if (skillNameSchema.safeParse(parsed.name).success) {
			return { baseName: parsed.name, content: text }
		}
	} catch {
		// Fall through to filename-derived name.
	}
	return { baseName: deriveNameFromFileName(fileName), content: text }
}

export function deriveNameFromFileName(fileName: string): string {
	const withoutExt = fileName.replace(/\.(md|markdown)$/i, '')
	const sanitised = withoutExt
		.toLowerCase()
		.replace(/[\s_]+/g, '-')
		.replace(/[^a-z0-9-]/g, '')
		.replace(/-+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 64)
	return sanitised.length > 0 ? sanitised : 'imported-skill'
}

export function uniqueName(base: string, taken: Set<string>): string {
	if (!taken.has(base)) return base
	for (let i = 2; i < 1000; i++) {
		const candidate = `${base}-${i}`.slice(0, 64)
		if (!taken.has(candidate)) return candidate
	}
	return `${base}-${Date.now()}`.slice(0, 64)
}

// FileReader rather than File.prototype.arrayBuffer()/.text() — the older
// callback API has the widest support across browsers and DOM
// implementations (notably, jsdom's Blob/File implementation doesn't
// implement the newer promise-returning methods at all).
function readFileAsUint8Array(file: File): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader()
		reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
		reader.onerror = () =>
			reject(
				reader.error ?? new Error(i18n.t('area:skills.folder.readFailed', { name: file.name })),
			)
		reader.readAsArrayBuffer(file)
	})
}

// Zips a `webkitdirectory`-selected FileList into a single .zip File, using
// each file's folder-relative path as its zip entry name. The server already
// strips a single top-level wrapper directory (see extractSkillBundle), so
// zipping the files exactly as `webkitRelativePath` reports them — root
// folder name included — lands as a valid wrapped bundle.
export async function zipFolderFiles(files: File[]): Promise<{ file: File } | { error: string }> {
	const nonEmpty = files.filter((f) => f.size > 0)
	if (nonEmpty.length === 0) return { error: i18n.t('area:skills.folder.empty') }
	if (nonEmpty.length > FOLDER_MAX_ENTRIES) {
		return {
			error: i18n.t('area:skills.folder.tooManyFiles', {
				found: nonEmpty.length,
				limit: FOLDER_MAX_ENTRIES,
			}),
		}
	}

	const entries: Record<string, Uint8Array> = {}
	let totalBytes = 0
	for (const file of nonEmpty) {
		const path = file.webkitRelativePath || file.name
		if (file.size > FOLDER_MAX_ENTRY_BYTES) {
			return {
				error: i18n.t('area:skills.folder.entryTooLarge', {
					path,
					size: formatSize(file.size),
					limit: formatSize(FOLDER_MAX_ENTRY_BYTES),
				}),
			}
		}
		totalBytes += file.size
		if (totalBytes > FOLDER_MAX_UNCOMPRESSED_BYTES) {
			return {
				error: i18n.t('area:skills.folder.tooLarge', {
					limit: formatSize(FOLDER_MAX_UNCOMPRESSED_BYTES),
				}),
			}
		}
		entries[path] = await readFileAsUint8Array(file)
	}

	const rootName = (nonEmpty[0].webkitRelativePath || nonEmpty[0].name).split('/')[0] || 'skill'
	const zipped = zipSync(entries)
	return { file: new File([zipped], `${rootName}.zip`, { type: 'application/zip' }) }
}

export function formatSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return '—'
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function triggerBlobDownload(blob: Blob, filename: string): void {
	const url = URL.createObjectURL(blob)
	const a = document.createElement('a')
	a.href = url
	a.download = filename
	document.body.appendChild(a)
	a.click()
	document.body.removeChild(a)
	URL.revokeObjectURL(url)
}
