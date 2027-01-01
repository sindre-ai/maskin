import { accessLabel } from '@/components/integrations/action-group-rows'
import { ImportMcpDialog } from '@/components/integrations/import-mcp-dialog'
import { ProviderCard } from '@/components/integrations/provider-card'
import { ProviderLogo } from '@/components/integrations/provider-logo'
import { ToolServerAccess } from '@/components/integrations/tool-server-access'
import { ToolServerForm } from '@/components/integrations/tool-server-form'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { useCanWrite } from '@/hooks/use-can-write'
import {
	useCreateCustomMcpServer,
	useCustomMcpServer,
	useIntegrations,
	useRemoveCustomMcpServer,
	useUpdateCustomMcpServer,
} from '@/hooks/use-integrations'
import { ApiError, type CustomMcpServerSpec, type IntegrationResponse } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import i18n from '@/lib/i18n'
import { type IntegrationVendor, vendorForToolServer } from '@/lib/integration-catalog'
import { PILL_BUTTON } from '@/lib/pill-button'
import { useWorkspace } from '@/lib/workspace-context'
import { FileJson, Lock, Pencil, Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

function errorText(err: unknown): string {
	if (err instanceof ApiError) return err.message
	return err instanceof Error ? err.message : i18n.t('area:tools.section.error_generic')
}

/** The non-secret summary the server stores on the row: transport and where it points. */
function describeServer(row: IntegrationResponse): string {
	const summary = (row.config as { custom_mcp?: { transport?: string; target?: string } })
		.custom_mcp
	if (!summary) return i18n.t('area:tools.section.custom_server')
	return `${summary.transport === 'http' ? 'HTTP' : 'stdio'} · ${summary.target ?? ''}`
}

/**
 * Active custom MCP servers whose name matches the page search (all of them when it is empty).
 * With a vendor, only the servers that belong to that vendor's group.
 */
export function matchingToolServers(
	integrations: IntegrationResponse[] | undefined,
	needle: string,
	vendor?: IntegrationVendor,
): IntegrationResponse[] {
	return (integrations ?? []).filter(
		(i) =>
			i.provider === 'custom-mcp' &&
			i.status === 'active' &&
			(!vendor || vendorForToolServer(i.displayName) === vendor) &&
			(!needle ||
				(i.displayName ?? i18n.t('area:tools.server.default_name')).toLowerCase().includes(needle)),
	)
}

/** Whether the Maskin row shows for this page search. */
export function maskinRowMatches(needle: string): boolean {
	return !needle || 'maskin'.includes(needle)
}

/**
 * Custom tools: every MCP server the workspace's agents can use that is not a connected integration.
 * Maskin itself is always on, for every agent, and cannot be changed. The rest are added here
 * once and shared with chosen agents (or all of them), instead of being set up agent by agent.
 */
export function ToolsSection({
	workspaceId,
	query = '',
	showServers = true,
	vendor,
	adding: addingProp,
	onAddingChange,
}: {
	workspaceId: string
	/** The page search: servers whose name does not match are hidden, and the add card goes while searching. */
	query?: string
	/** False when a category chip other than All or Custom is picked. */
	showServers?: boolean
	/** A vendor pill is picked: only that vendor's servers, and no add card. */
	vendor?: IntegrationVendor
	/** Lets the page open the add form from its header button. Left out, the section owns it. */
	adding?: boolean
	onAddingChange?: (adding: boolean) => void
}) {
	const { t } = useTranslation('area')
	const { workspace } = useWorkspace()
	const canWrite = useCanWrite()
	const { data: integrations } = useIntegrations(workspaceId)
	const create = useCreateCustomMcpServer(workspaceId)
	const [addingOwn, setAddingOwn] = useState(false)
	const adding = addingProp ?? addingOwn
	const setAdding = onAddingChange ?? setAddingOwn
	const [editingId, setEditingId] = useState<string | null>(null)
	const [importOpen, setImportOpen] = useState(false)
	const [importError, setImportError] = useState<string | null>(null)
	// What gets focus back after a form closes: 'add' for the add button, else the server id whose
	// pencil opened the edit form. Both controls unmount while the form is open.
	const [focusReturn, setFocusReturn] = useState<string | null>(null)
	const addButtonRef = useRef<HTMLButtonElement>(null)

	useEffect(() => {
		if (focusReturn === 'add' && !adding) {
			addButtonRef.current?.focus()
			setFocusReturn(null)
		}
	}, [focusReturn, adding])

	const needle = query.trim().toLowerCase()
	const servers = matchingToolServers(integrations, needle, vendor)
	const me = getStoredActor()
	const isHuman = me?.type === 'human'

	const handleCreate = (name: string, server: CustomMcpServerSpec) => {
		if (!canWrite) return
		create.mutate(
			{ name, server },
			{
				onSuccess: () => {
					setFocusReturn('add')
					setAdding(false)
				},
			},
		)
	}

	const handleImport = async (imported: Record<string, CustomMcpServerSpec>) => {
		if (!canWrite) return
		setImportError(null)
		const failed: string[] = []
		for (const [name, server] of Object.entries(imported)) {
			try {
				await create.mutateAsync({ name, server })
			} catch (err) {
				failed.push(t('tools.section.import_failed', { name, error: errorText(err) }))
			}
		}
		if (failed.length === 0) setImportOpen(false)
		else setImportError(failed.join('\n'))
	}

	if (!showServers) return null

	return (
		<section aria-label={t('tools.section.aria')} className="space-y-3">
			{maskinRowMatches(needle) && (
				<ProviderCard
					logo={<ProviderLogo name="Maskin" />}
					name="Maskin"
					tone="available"
					actions={
						<span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
							<Lock className="h-3.5 w-3.5" aria-hidden="true" />
							{t('tools.section.always_on', { level: accessLabel('read_write') })}
						</span>
					}
				/>
			)}
			{servers.map((server) =>
				editingId === server.id ? (
					<EditServer
						key={server.id}
						workspaceId={workspaceId}
						row={server}
						onDone={() => {
							setFocusReturn(server.id)
							setEditingId(null)
						}}
					/>
				) : (
					<ServerRow
						key={server.id}
						row={server}
						workspaceId={workspaceId}
						onEdit={() => setEditingId(server.id)}
						restoreFocus={focusReturn === server.id}
						onFocusRestored={() => setFocusReturn(null)}
					/>
				),
			)}

			{adding && (
				<ToolServerForm
					saving={create.isPending}
					error={create.error ? errorText(create.error) : null}
					onSave={handleCreate}
					onCancel={() => {
						create.reset()
						setFocusReturn('add')
						setAdding(false)
					}}
				/>
			)}

			{isHuman && !adding && !needle && !vendor && (
				<div className="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-card p-[18px]">
					<ViewerTooltip className="min-w-0 flex-1 basis-60">
						<button
							ref={addButtonRef}
							type="button"
							disabled={!canWrite}
							onClick={() => setAdding(true)}
							className="flex min-h-11 w-full items-center gap-3.5 text-left disabled:opacity-60"
						>
							<span className="flex size-[38px] shrink-0 items-center justify-center rounded-[10px] bg-muted">
								<Plus className="size-4" aria-hidden="true" />
							</span>
							<span className="min-w-0">
								<span className="block text-base font-semibold text-foreground">
									{t('tools.section.add_title')}
								</span>
								<span className="block text-[13px] text-muted-foreground">
									{t('tools.section.add_hint')}
								</span>
							</span>
						</button>
					</ViewerTooltip>
					<ViewerTooltip>
						<Button
							size="sm"
							variant="outline"
							className={PILL_BUTTON}
							disabled={!canWrite}
							onClick={() => setImportOpen(true)}
						>
							<FileJson className="mr-1 h-3.5 w-3.5" />
							{t('tools.section.import_from_claude')}
						</Button>
					</ViewerTooltip>
				</div>
			)}

			<ImportMcpDialog
				open={importOpen}
				saving={create.isPending}
				error={importError}
				onClose={() => {
					setImportOpen(false)
					setImportError(null)
				}}
				onImport={handleImport}
			/>
		</section>
	)
}

function ServerRow({
	row,
	workspaceId,
	onEdit,
	restoreFocus,
	onFocusRestored,
}: {
	row: IntegrationResponse
	workspaceId: string
	onEdit: () => void
	/** The edit form for this row just closed: put focus back on the pencil that opened it. */
	restoreFocus: boolean
	onFocusRestored: () => void
}) {
	const { t } = useTranslation('area')
	const { workspace } = useWorkspace()
	const canWrite = useCanWrite()
	const remove = useRemoveCustomMcpServer(workspaceId)
	const [confirmDelete, setConfirmDelete] = useState(false)
	const binRef = useRef<HTMLButtonElement>(null)
	const cancelRef = useRef<HTMLButtonElement>(null)
	const returnFocus = useRef(false)
	const editButtonRef = useRef<HTMLButtonElement>(null)
	const me = getStoredActor()
	const canEdit =
		me?.type === 'human' &&
		(row.createdBy === me.id || workspace.role === 'owner' || workspace.role === 'admin')
	const name = row.displayName ?? t('tools.server.default_name')

	// The bin button and the confirm group replace each other, so focus is moved by hand:
	// to Cancel (the safe choice) when asking, back to the bin button when the ask is dropped.
	useEffect(() => {
		if (confirmDelete) cancelRef.current?.focus()
		else if (returnFocus.current) binRef.current?.focus()
		returnFocus.current = false
	}, [confirmDelete])

	const cancelDelete = () => {
		returnFocus.current = true
		setConfirmDelete(false)
	}

	useEffect(() => {
		if (!restoreFocus) return
		editButtonRef.current?.focus()
		onFocusRestored()
	}, [restoreFocus, onFocusRestored])

	return (
		<ProviderCard
			logo={<ProviderLogo name={name} />}
			name={name}
			subtitle={describeServer(row)}
			tone="connected"
			status={{ tone: 'ok', label: t('shared:status.active') }}
			// The pencil lives in the opened section, so the row comes back open to take focus.
			defaultOpen={restoreFocus}
			actions={
				canEdit &&
				(confirmDelete ? (
					<div
						className="flex shrink-0 items-center gap-1"
						onKeyDown={(e) => {
							if (e.key !== 'Escape') return
							e.stopPropagation()
							cancelDelete()
						}}
					>
						<ViewerTooltip>
							<Button
								size="sm"
								variant="destructive"
								disabled={remove.isPending || !canWrite}
								onClick={() => remove.mutate(row.id)}
							>
								{t('tools.action.remove')}
							</Button>
						</ViewerTooltip>
						<Button ref={cancelRef} size="sm" variant="ghost" onClick={cancelDelete}>
							{t('shared:action.cancel')}
						</Button>
					</div>
				) : (
					<div className="flex shrink-0 items-center gap-1">
						<ViewerTooltip>
							<Button
								ref={editButtonRef}
								size="icon"
								variant="ghost"
								className="text-muted-foreground"
								disabled={!canWrite}
								onClick={onEdit}
								aria-label={t('tools.section.edit_aria', { name })}
							>
								<Pencil className="h-3.5 w-3.5" />
							</Button>
						</ViewerTooltip>
						<ViewerTooltip>
							<Button
								ref={binRef}
								size="icon"
								variant="ghost"
								className="text-muted-foreground hover:text-error"
								disabled={!canWrite}
								onClick={() => setConfirmDelete(true)}
								aria-label={t('tools.section.remove_aria', { name })}
							>
								<Trash2 className="h-3.5 w-3.5" />
							</Button>
						</ViewerTooltip>
					</div>
				))
			}
			footer={<ToolServerAccess integration={row} workspaceId={workspaceId} />}
		/>
	)
}

function EditServer({
	row,
	workspaceId,
	onDone,
}: {
	row: IntegrationResponse
	workspaceId: string
	onDone: () => void
}) {
	const { t } = useTranslation('area')
	const { data, isLoading, error: loadError } = useCustomMcpServer(workspaceId, row.id)
	const update = useUpdateCustomMcpServer(workspaceId, row.id)

	if (isLoading) {
		return (
			<p className="rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground">
				{t('shared:state.loading')}
			</p>
		)
	}
	if (loadError || !data) {
		return (
			<div className="flex items-center gap-2 rounded-lg border border-border bg-card p-4">
				<p className="flex-1 text-xs text-error">{t('tools.section.load_failed')}</p>
				<Button size="sm" variant="ghost" onClick={onDone}>
					{t('shared:action.close')}
				</Button>
			</div>
		)
	}
	return (
		<ToolServerForm
			initialName={data.name}
			initialServer={data.server}
			saving={update.isPending}
			error={update.error ? errorText(update.error) : null}
			onSave={(name, server) => update.mutate({ name, server }, { onSuccess: onDone })}
			onCancel={() => {
				update.reset()
				onDone()
			}}
		/>
	)
}
