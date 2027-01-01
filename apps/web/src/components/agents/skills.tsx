import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
	ResponsivePopover,
	ResponsivePopoverContent,
	ResponsivePopoverTrigger,
} from '@/components/ui/responsive-popover'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
	useAgentSkillAttachments,
	useAttachSkill,
	useDetachSkill,
} from '@/hooks/use-agent-skill-attachments'
import { useCanWrite } from '@/hooks/use-can-write'
import { useDeleteSkill, useSaveSkill, useSkill, useSkills } from '@/hooks/use-skills'
import { useWorkspaceSkills } from '@/hooks/use-workspace-skills'
import type { AttachedWorkspaceSkill, SkillListItem, WorkspaceSkillListItem } from '@/lib/api'
import { cn } from '@/lib/cn'
import { errorSentence } from '@/lib/error-sentence'
import { useWorkspace } from '@/lib/workspace-context'
import { parseSkillMd } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import { Command } from 'cmdk'
import {
	BookOpen,
	Building2,
	Check,
	FileText,
	Library,
	type LucideIcon,
	Pencil,
	Plus,
	Trash2,
	User,
} from 'lucide-react'
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { toast } from 'sonner'

interface SkillsProps {
	actorId: string
	readOnly?: boolean
	/** Draw attached workspace skills above the attach control (the v2 order)
	 *  rather than below it. Defaults to the pre-v2 order. */
	attachedFirst?: boolean
}

export function Skills({ actorId, readOnly = false, attachedFirst = false }: SkillsProps) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const { data: skills, isLoading } = useSkills(actorId, workspaceId)
	const deleteSkill = useDeleteSkill(actorId, workspaceId)
	const canWrite = useCanWrite()

	const [addingSkill, setAddingSkill] = useState(false)
	const [editingSkill, setEditingSkill] = useState<string | null>(null)
	const [importOpen, setImportOpen] = useState(false)
	const rootRef = useRef<HTMLDivElement>(null)

	// The control that opened the form is gone while the form is open, so after
	// it closes, find its replacement by key and put focus back there.
	const closeForm = useCallback((trigger: string) => {
		setAddingSkill(false)
		setEditingSkill(null)
		requestAnimationFrame(() => {
			// Match by value rather than a selector string: jsdom has no CSS.escape.
			const triggers = rootRef.current?.querySelectorAll<HTMLElement>('[data-skill-trigger]')
			for (const el of triggers ?? []) {
				if (el.dataset.skillTrigger === trigger) {
					el.focus()
					break
				}
			}
		})
	}, [])

	const handleDelete = useCallback(
		(name: string) => {
			deleteSkill.mutate(name, {
				onError: (err) => toast.error(errorSentence(err, t('skills.deleteFailed', { name }))),
			})
		},
		[deleteSkill, t],
	)

	if (isLoading) {
		return <p className="text-xs text-muted-foreground">{t('skills.loading')}</p>
	}

	const skillList = skills ?? []

	return (
		<div ref={rootRef}>
			<WorkspaceSkillsSection
				actorId={actorId}
				workspaceId={workspaceId}
				readOnly={readOnly}
				attachedFirst={attachedFirst}
			/>

			<SkillsSectionHeader
				icon={User}
				label={t('skills.section.personal')}
				countLabel={t('skills.section.personalCount', { count: skillList.length })}
				count={skillList.length}
				className="mt-4"
			/>

			{skillList.length > 0 ? (
				<div className="space-y-2 mb-3">
					{skillList.map((skill) =>
						!readOnly && editingSkill === skill.name ? (
							<SkillForm
								key={skill.name}
								actorId={actorId}
								editingName={skill.name}
								onDone={() => closeForm(`edit:${skill.name}`)}
							/>
						) : (
							<SkillCard
								key={skill.name}
								skill={skill}
								onEdit={() => setEditingSkill(skill.name)}
								onDelete={() => handleDelete(skill.name)}
								readOnly={readOnly}
							/>
						),
					)}
				</div>
			) : (
				<p className="text-xs text-muted-foreground mb-3">
					{readOnly ? t('skills.empty.personalReadOnly') : t('skills.empty.personal')}
				</p>
			)}

			{!readOnly && (
				<>
					{addingSkill ? (
						<SkillForm actorId={actorId} onDone={() => closeForm('add')} />
					) : (
						<div className="flex flex-wrap items-center gap-2">
							<ViewerTooltip>
								<Button
									size="sm"
									variant="outline"
									disabled={!canWrite}
									data-skill-trigger="add"
									onClick={() => setAddingSkill(true)}
								>
									<Plus className="h-3.5 w-3.5 mr-1" />
									{t('skills.add')}
								</Button>
							</ViewerTooltip>
							<ViewerTooltip>
								<Button
									size="sm"
									variant="outline"
									disabled={!canWrite}
									onClick={() => setImportOpen(true)}
								>
									<FileText className="h-3.5 w-3.5 mr-1" />
									{t('skills.importButton')}
								</Button>
							</ViewerTooltip>
						</div>
					)}

					<ImportSkillDialog
						actorId={actorId}
						open={importOpen}
						onClose={() => setImportOpen(false)}
					/>
				</>
			)}
		</div>
	)
}

function WorkspaceSkillsSection({
	actorId,
	workspaceId,
	readOnly = false,
	attachedFirst = false,
}: {
	actorId: string
	workspaceId: string
	readOnly?: boolean
	attachedFirst?: boolean
}) {
	const { data: workspaceSkills, isLoading: isLoadingWorkspace } = useWorkspaceSkills(workspaceId)
	const { data: attachments, isLoading: isLoadingAttachments } = useAgentSkillAttachments(actorId)
	const attachSkill = useAttachSkill(actorId)
	const detachSkill = useDetachSkill(actorId)
	const canWrite = useCanWrite()
	const { t } = useTranslation('agents')

	const [open, setOpen] = useState(false)
	const [query, setQuery] = useState('')

	const isLoading = isLoadingWorkspace || isLoadingAttachments
	const available = [...(workspaceSkills ?? [])].sort((a, b) =>
		a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
	)
	const attached = attachments ?? []
	const attachedIds = new Set(attached.map((s) => s.id))
	// One definition, rendered in one of two places: v2 reads the list top-down
	// and puts the "attach another" control at the end of it (mockup 2450–2456),
	// while the pre-v2 order leads with the control. Rendering it twice would
	// duplicate every attached skill on screen.
	const attachedRows =
		!isLoading && attached.length > 0 ? (
			<div className={cn('space-y-2', !attachedFirst && 'mt-2')}>
				{attached.map((skill) => (
					<AttachedSkillRow
						key={skill.id}
						skill={skill}
						onRemove={() =>
							detachSkill.mutate(skill.id, {
								onError: (err) =>
									toast.error(errorSentence(err, t('skills.detachFailed', { name: skill.name }))),
							})
						}
						readOnly={readOnly}
					/>
				))}
			</div>
		) : null

	const showEmptyState = !isLoading && available.length === 0 && attached.length === 0

	const needle = query.trim().toLowerCase()
	const filtered = needle
		? available.filter(
				(s) =>
					s.name.toLowerCase().includes(needle) ||
					(s.description ?? '').toLowerCase().includes(needle),
			)
		: available

	const handleOpenChange = (next: boolean) => {
		setOpen(next)
		if (!next) setQuery('')
	}

	return (
		<div>
			<SkillsSectionHeader
				icon={Building2}
				label={t('skills.section.workspace')}
				countLabel={t('skills.section.workspaceCount', { count: attached.length })}
				count={isLoading ? undefined : attached.length}
			/>

			{isLoading && (
				<p className="text-xs text-muted-foreground">{t('skills.workspace.loading')}</p>
			)}

			{/* Read-only is how agent detail renders this block, so the section
			    cannot just fall silent when there is nothing attached (mockup 2482). */}
			{readOnly && !isLoading && attached.length === 0 && (
				<p className="text-xs text-muted-foreground">{t('skills.workspace.noneAttached')}</p>
			)}

			{showEmptyState && !readOnly && (
				<p className="text-xs text-muted-foreground">
					<Trans
						i18nKey="agents:skills.workspace.empty"
						components={{
							settingsLink: (
								<Link
									to="/$workspaceId/settings/skills"
									params={{ workspaceId }}
									search={{ sort: 'name', order: 'asc', skill: undefined }}
									className="text-primary underline underline-offset-2 hover:opacity-80"
								/>
							),
						}}
					/>
				</p>
			)}

			{attachedFirst && attachedRows}

			{!readOnly && !isLoading && available.length > 0 && (
				<ResponsivePopover open={open} onOpenChange={handleOpenChange}>
					<ViewerTooltip>
						<ResponsivePopoverTrigger asChild>
							<Button
								size="sm"
								variant="outline"
								aria-label={t('skills.workspace.attach')}
								aria-expanded={open}
								disabled={!canWrite}
							>
								<Plus className="h-3.5 w-3.5 mr-1" />
								{t('skills.workspace.attach')}
							</Button>
						</ResponsivePopoverTrigger>
					</ViewerTooltip>
					<ResponsivePopoverContent
						className="md:w-72 md:p-0"
						align="start"
						accessibleTitle={t('skills.workspace.attach')}
					>
						<Command shouldFilter={false}>
							<Command.Input
								value={query}
								onValueChange={setQuery}
								placeholder={t('skills.workspace.searchPlaceholder')}
								className="w-full border-b border-border bg-transparent px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none"
							/>
							<Command.List className="max-h-60 overflow-auto p-1">
								<Command.Empty className="py-4 text-center text-xs text-muted-foreground">
									{t('skills.workspace.noMatch')}
								</Command.Empty>
								{filtered.map((skill) => {
									const isAttached = attachedIds.has(skill.id)
									return (
										<Command.Item
											key={skill.id}
											value={`${skill.name} ${skill.description ?? ''}`}
											onSelect={() => {
												if (isAttached) {
													detachSkill.mutate(skill.id, {
														onError: (err) =>
															toast.error(
																errorSentence(err, t('skills.detachFailed', { name: skill.name })),
															),
													})
												} else {
													attachSkill.mutate(skill.id, {
														onError: (err) =>
															toast.error(
																errorSentence(err, t('skills.attachFailed', { name: skill.name })),
															),
													})
												}
												setOpen(false)
											}}
											className="flex items-center gap-2 rounded px-2 py-1.5 text-sm cursor-pointer data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
										>
											<Check
												className={`h-3.5 w-3.5 shrink-0 ${
													isAttached ? 'opacity-100' : 'opacity-0'
												}`}
											/>
											<div className="flex-1 min-w-0">
												<div className="flex items-center gap-1.5">
													<p className="text-sm font-medium truncate">{skill.name}</p>
													{skill.isFolder === true && (
														<FolderBadge fileCount={skill.fileCount ?? 0} />
													)}
												</div>
												{skill.description && (
													<p className="text-xs text-muted-foreground truncate">
														{skill.description}
													</p>
												)}
											</div>
										</Command.Item>
									)
								})}
							</Command.List>
						</Command>
					</ResponsivePopoverContent>
				</ResponsivePopover>
			)}

			{!attachedFirst && attachedRows}
		</div>
	)
}

function SkillsSectionHeader({
	icon: Icon,
	label,
	countLabel,
	count,
	className,
}: {
	icon: LucideIcon
	label: string
	countLabel: string
	count?: number
	className?: string
}) {
	return (
		<h3
			className={cn(
				'flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2',
				className,
			)}
		>
			<Icon className="h-3.5 w-3.5" aria-hidden="true" />
			<span>{label}</span>
			{count !== undefined && <span aria-label={countLabel}>· {count}</span>}
		</h3>
	)
}

function AttachedSkillRow({
	skill,
	onRemove,
	readOnly = false,
}: {
	skill: AttachedWorkspaceSkill | WorkspaceSkillListItem
	onRemove: () => void
	readOnly?: boolean
}) {
	const canWrite = useCanWrite()
	const { t } = useTranslation('agents')
	const isFolder = skill.isFolder === true
	const fileCount = skill.fileCount ?? 0
	return (
		<div className="flex items-center gap-3 overflow-hidden rounded-md border border-border bg-card px-3 py-2">
			<Library className="h-4 w-4 text-muted-foreground shrink-0" />
			<div className="flex-1 min-w-0">
				<div className="flex items-center gap-1.5">
					<p className="text-sm font-medium text-foreground truncate">{skill.name}</p>
					{isFolder && <FolderBadge fileCount={fileCount} />}
				</div>
				{skill.description && (
					<p className="text-xs text-muted-foreground truncate">{skill.description}</p>
				)}
			</div>
			{!readOnly && (
				<ViewerTooltip>
					<Button
						size="sm"
						variant="ghost"
						className="text-muted-foreground shrink-0"
						disabled={!canWrite}
						onClick={onRemove}
						aria-label={t('skills.row.removeLabel', { name: skill.name })}
					>
						{t('skills.row.remove')}
					</Button>
				</ViewerTooltip>
			)}
		</div>
	)
}

function FolderBadge({ fileCount }: { fileCount: number }) {
	const { t } = useTranslation('agents')
	return (
		<span
			className="inline-flex items-center gap-1 rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0"
			aria-label={t('skills.folder.label', { count: fileCount })}
		>
			<span aria-hidden="true">📁</span>
			<span>{t('skills.folder.files', { count: fileCount })}</span>
		</span>
	)
}

function SkillCard({
	skill,
	onEdit,
	onDelete,
	readOnly = false,
}: {
	skill: SkillListItem
	onEdit: () => void
	onDelete: () => void
	readOnly?: boolean
}) {
	const { t } = useTranslation('agents')
	const [confirmDelete, setConfirmDelete] = useState(false)
	const canWrite = useCanWrite()
	const deleteTriggerRef = useRef<HTMLButtonElement>(null)

	const cancelDelete = () => {
		setConfirmDelete(false)
		requestAnimationFrame(() => deleteTriggerRef.current?.focus())
	}

	return (
		<div className="flex items-center gap-3 overflow-hidden rounded-md border border-border bg-card px-3 py-2">
			<BookOpen className="h-4 w-4 text-muted-foreground shrink-0" />
			<div className="flex-1 min-w-0">
				<p className="text-sm font-medium text-foreground truncate">{skill.name}</p>
				{skill.description && (
					<p className="text-xs text-muted-foreground truncate">{skill.description}</p>
				)}
			</div>
			{!readOnly &&
				(confirmDelete ? (
					<div
						className="flex items-center gap-1 shrink-0"
						onKeyDown={(e) => {
							if (e.key === 'Escape') {
								e.stopPropagation()
								cancelDelete()
							}
						}}
					>
						<Button size="sm" variant="destructive" onClick={onDelete}>
							{t('shared:action.delete')}
						</Button>
						{/* Focus lands on the safe choice so Esc works at once and Enter cannot delete. */}
						<Button size="sm" variant="ghost" onClick={cancelDelete} autoFocus>
							{t('shared:action.cancel')}
						</Button>
					</div>
				) : (
					<div className="flex items-center gap-1 shrink-0">
						<ViewerTooltip>
							<Button
								size="icon"
								variant="ghost"
								className="text-muted-foreground"
								disabled={!canWrite}
								data-skill-trigger={`edit:${skill.name}`}
								onClick={onEdit}
								aria-label={t('skills.card.editLabel')}
							>
								<Pencil className="h-3.5 w-3.5" />
							</Button>
						</ViewerTooltip>
						<ViewerTooltip>
							<Button
								size="icon"
								variant="ghost"
								ref={deleteTriggerRef}
								className="text-muted-foreground hover:text-error"
								disabled={!canWrite}
								onClick={() => setConfirmDelete(true)}
								aria-label={t('skills.card.deleteLabel')}
							>
								<Trash2 className="h-3.5 w-3.5" />
							</Button>
						</ViewerTooltip>
					</div>
				))}
		</div>
	)
}

function SkillForm({
	actorId,
	editingName,
	onDone,
}: {
	actorId: string
	editingName?: string
	onDone: () => void
}) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const saveSkill = useSaveSkill(actorId, workspaceId)
	const { data: existing } = useSkill(actorId, editingName ?? null, workspaceId)

	const [name, setName] = useState(editingName ?? '')
	const [description, setDescription] = useState('')
	const [content, setContent] = useState('')
	const [showAdvanced, setShowAdvanced] = useState(false)

	// Advanced frontmatter fields
	const [disableModelInvocation, setDisableModelInvocation] = useState(false)
	const [allowedTools, setAllowedTools] = useState('')
	const [context, setContext] = useState<'none' | 'fork'>('none')
	const [agent, setAgent] = useState('')
	const [model, setModel] = useState('')

	// Load existing skill data when editing
	useEffect(() => {
		if (existing) {
			setDescription(existing.description)
			setContent(existing.content)
			const fm = existing.frontmatter ?? {}
			setDisableModelInvocation(!!fm.disable_model_invocation)
			setAllowedTools((fm.allowed_tools as string) ?? '')
			setContext(fm.context === 'fork' ? 'fork' : 'none')
			setAgent((fm.agent as string) ?? '')
			setModel((fm.model as string) ?? '')
			if (fm.disable_model_invocation || fm.allowed_tools || fm.context || fm.agent || fm.model) {
				setShowAdvanced(true)
			}
		}
	}, [existing])

	const canSave = name.trim() && description.trim()

	const handleSave = () => {
		if (!canSave) return

		const frontmatter: Record<string, unknown> = {}
		if (disableModelInvocation) frontmatter.disable_model_invocation = true
		if (allowedTools.trim()) frontmatter.allowed_tools = allowedTools.trim()
		if (context === 'fork') frontmatter.context = 'fork'
		if (agent.trim()) frontmatter.agent = agent.trim()
		if (model.trim()) frontmatter.model = model.trim()

		saveSkill.mutate(
			{
				skillName: name.trim(),
				data: {
					description: description.trim(),
					content,
					frontmatter: Object.keys(frontmatter).length > 0 ? frontmatter : undefined,
				},
			},
			{
				onSuccess: onDone,
				onError: (err) =>
					toast.error(errorSentence(err, t('skills.saveFailed', { name: name.trim() }))),
			},
		)
	}

	// Standard keys: Esc leaves the form, Enter in a single-line field saves.
	// A popover inside the form (the Context select) claims its own Esc first.
	const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		if (e.defaultPrevented) return
		if (e.key === 'Escape') {
			e.stopPropagation()
			onDone()
		} else if (
			e.key === 'Enter' &&
			!e.nativeEvent.isComposing &&
			e.target instanceof HTMLInputElement
		) {
			e.preventDefault()
			if (!saveSkill.isPending) handleSave()
		}
	}

	return (
		<div
			className="rounded-md border border-border bg-card p-3 space-y-2"
			onKeyDown={handleKeyDown}
		>
			<div className="flex gap-2">
				<div className="flex-1">
					<Label>{t('skills.form.name')}</Label>
					<Input
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder={t('skills.form.namePlaceholder')}
						className="h-8 text-sm"
						disabled={!!editingName}
					/>
				</div>
			</div>

			<div>
				<Label>{t('skills.form.description')}</Label>
				<Input
					value={description}
					onChange={(e) => setDescription(e.target.value)}
					placeholder={t('skills.form.descriptionPlaceholder')}
					className="h-8 text-sm"
				/>
			</div>

			<div>
				<Label>{t('skills.form.instructions')}</Label>
				<Textarea
					value={content}
					onChange={(e) => setContent(e.target.value)}
					placeholder={t('skills.form.instructionsPlaceholder')}
					className="min-h-[120px] font-mono text-sm"
				/>
			</div>

			{/* Advanced settings toggle */}
			<Button variant="ghost" size="sm" onClick={() => setShowAdvanced(!showAdvanced)}>
				{showAdvanced ? t('skills.form.hideAdvanced') : t('skills.form.showAdvanced')}
			</Button>

			{showAdvanced && (
				<div className="space-y-2 border-t border-border pt-2">
					<div className="flex items-center justify-between">
						<Label>{t('skills.form.manualOnly')}</Label>
						<Switch checked={disableModelInvocation} onCheckedChange={setDisableModelInvocation} />
					</div>

					<div>
						<Label>{t('skills.form.allowedTools')}</Label>
						<Input
							value={allowedTools}
							onChange={(e) => setAllowedTools(e.target.value)}
							placeholder={t('skills.form.allowedToolsPlaceholder')}
							className="h-8 text-sm"
						/>
					</div>

					<div className="flex gap-2">
						<div className="flex-1">
							<Label>{t('skills.form.context')}</Label>
							<Select value={context} onValueChange={(v) => setContext(v as 'none' | 'fork')}>
								<SelectTrigger>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="none">{t('skills.form.contextInline')}</SelectItem>
									<SelectItem value="fork">{t('skills.form.contextFork')}</SelectItem>
								</SelectContent>
							</Select>
						</div>
						{context === 'fork' && (
							<div className="flex-1">
								<Label>{t('skills.form.agentType')}</Label>
								<Input
									value={agent}
									onChange={(e) => setAgent(e.target.value)}
									placeholder={t('skills.form.agentTypePlaceholder')}
									className="h-8 text-sm"
								/>
							</div>
						)}
					</div>

					<div>
						<Label>{t('skills.form.modelOverride')}</Label>
						<Input
							value={model}
							onChange={(e) => setModel(e.target.value)}
							placeholder={t('skills.form.modelOverridePlaceholder')}
							className="h-8 text-sm"
						/>
					</div>
				</div>
			)}

			<div className="flex justify-end gap-2 pt-1">
				<Button size="sm" variant="ghost" onClick={onDone}>
					{t('shared:action.cancel')}
				</Button>
				<Button size="sm" onClick={handleSave} disabled={!canSave || saveSkill.isPending}>
					{saveSkill.isPending ? t('skills.form.saving') : t('shared:action.save')}
				</Button>
			</div>
		</div>
	)
}

function ImportSkillDialog({
	actorId,
	open,
	onClose,
}: {
	actorId: string
	open: boolean
	onClose: () => void
}) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const saveSkill = useSaveSkill(actorId, workspaceId)
	const [raw, setRaw] = useState('')
	const [error, setError] = useState<string | null>(null)

	const handleImport = () => {
		try {
			const parsed = parseSkillMd(raw)
			if (!parsed.name) {
				setError(t('skills.import.missingName'))
				return
			}

			const frontmatter = Object.fromEntries(
				Object.entries(parsed.frontmatter).filter(([, v]) => v !== undefined),
			)

			setError(null)
			saveSkill.mutate(
				{
					skillName: parsed.name,
					data: {
						description: parsed.description ?? '',
						content: parsed.content,
						frontmatter: Object.keys(frontmatter).length > 0 ? frontmatter : undefined,
					},
				},
				{
					onSuccess: () => {
						setRaw('')
						onClose()
					},
					onError: (err) =>
						setError(err instanceof Error ? err.message : t('skills.import.saveFailed')),
				},
			)
		} catch {
			setError(t('skills.import.invalid'))
		}
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(v) => {
				if (!v) {
					setRaw('')
					setError(null)
					onClose()
				}
			}}
		>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>{t('skills.importButton')}</DialogTitle>
					<DialogDescription>{t('skills.import.description')}</DialogDescription>
				</DialogHeader>
				<Textarea
					value={raw}
					onChange={(e) => setRaw(e.target.value)}
					placeholder={t('skills.import.placeholder')}
					className="min-h-[200px] font-mono text-sm"
				/>
				{error && <p className="text-xs text-error">{error}</p>}
				<div className="flex justify-end gap-2">
					<Button
						variant="ghost"
						onClick={() => {
							setRaw('')
							setError(null)
							onClose()
						}}
					>
						{t('shared:action.cancel')}
					</Button>
					<Button onClick={handleImport} disabled={!raw.trim() || saveSkill.isPending}>
						{saveSkill.isPending ? t('skills.import.pending') : t('skills.import.action')}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	)
}
