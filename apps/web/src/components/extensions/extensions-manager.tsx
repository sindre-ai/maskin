import { ExtensionRemovalDialog } from '@/components/extensions/extension-removal-dialog'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useCanWrite } from '@/hooks/use-can-write'
import { useCustomExtensions } from '@/hooks/use-custom-extensions'
import { useEnabledModules } from '@/hooks/use-enabled-modules'
import { useUpdateWorkspace } from '@/hooks/use-workspaces'
import { errorSentence } from '@/lib/error-sentence'
import { useWorkspace } from '@/lib/workspace-context'
import { getAllWebModules, getWebModule, mergeModuleDefaultSettings } from '@maskin/module-sdk'
import { Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

interface PendingRemoval {
	affectedTypes: string[]
	// Runs AFTER the dialog has irreversibly deleted or retyped objects, so it
	// must be awaitable: if this settings write fails the dialog has to surface
	// it and stay open. A fire-and-forget `mutate` here would leave the user
	// looking at an unchanged toggle with their objects already gone.
	commit: () => Promise<void>
}

/**
 * Lists built-in and custom extensions with an enable/disable toggle whose
 * state is persisted to workspace settings. Shared by the General settings
 * section and the dedicated Extensions section so the toggle logic lives in
 * exactly one place.
 */
export function ExtensionsManager() {
	const { t } = useTranslation('area')
	const { workspace, workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const updateWorkspace = useUpdateWorkspace(workspaceId)
	const settings = workspace.settings as Record<string, unknown>
	const enabledModules = useEnabledModules()
	const allModules = getAllWebModules()
	const customExtensions = useCustomExtensions()
	const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(null)

	const enableModule = (moduleId: string) => {
		const next = [...enabledModules, moduleId]
		// Same merge the backend runs when a workspace is created with this module
		// already enabled, so enabling later lands in an identical state.
		const mergedSettings = mergeModuleDefaultSettings({ ...settings, enabled_modules: next }, [
			getWebModule(moduleId)?.defaultSettings,
		])

		updateWorkspace.mutate(
			{ settings: mergedSettings },
			{
				onError: (err) => toast.error(errorSentence(err, t('extensions.manager.updateAllFailed'))),
			},
		)
	}

	const disableModule = async (moduleId: string) => {
		const next = enabledModules.filter((m) => m !== moduleId)
		await updateWorkspace.mutateAsync({ settings: { ...settings, enabled_modules: next } })
	}

	const handleToggle = (moduleId: string, enabled: boolean) => {
		if (!canWrite) return
		if (enabled) {
			enableModule(moduleId)
			return
		}
		const mod = getWebModule(moduleId)
		const moduleTypes = mod?.objectTypeTabs.map((t) => t.value) ?? []
		setPendingRemoval({
			affectedTypes: moduleTypes,
			commit: () => disableModule(moduleId),
		})
	}

	const persistCustomExtensionEnabled = async (extId: string, enabled: boolean) => {
		const customExts = {
			...((settings?.custom_extensions as Record<string, unknown>) ?? {}),
		}
		const existing = customExts[extId] as Record<string, unknown>
		customExts[extId] = { ...existing, enabled }

		await updateWorkspace.mutateAsync({ settings: { ...settings, custom_extensions: customExts } })
	}

	const handleToggleCustomExtension = (extId: string, enabled: boolean) => {
		if (!canWrite) return
		if (enabled) {
			// Direct toggle with nothing destructive before it, so a toast is enough.
			persistCustomExtensionEnabled(extId, true).catch(() =>
				toast.error(t('extensions.manager.updateFailed')),
			)
			return
		}
		const ext = customExtensions.find((e) => e.id === extId)
		setPendingRemoval({
			affectedTypes: ext?.types ?? [],
			commit: () => persistCustomExtensionEnabled(extId, false),
		})
	}

	const persistDeleteCustomExtension = async (extId: string, types: string[]) => {
		const statuses = { ...((settings?.statuses as Record<string, string[]>) ?? {}) }
		const displayNames = { ...((settings?.display_names as Record<string, string>) ?? {}) }
		const fieldDefs = {
			...((settings?.field_definitions as Record<string, unknown[]>) ?? {}),
		}
		const customExts = {
			...((settings?.custom_extensions as Record<string, unknown>) ?? {}),
		}

		for (const type of types) {
			delete statuses[type]
			delete displayNames[type]
			delete fieldDefs[type]
		}
		delete customExts[extId]

		await updateWorkspace.mutateAsync({
			settings: {
				...settings,
				statuses,
				display_names: displayNames,
				field_definitions: fieldDefs,
				custom_extensions: customExts,
			},
		})
	}

	const handleDeleteCustomExtension = (extId: string, types: string[]) => {
		if (!canWrite) return
		setPendingRemoval({
			affectedTypes: types,
			commit: () => persistDeleteCustomExtension(extId, types),
		})
	}

	return (
		<>
			<div className="space-y-2">
				{allModules.map((mod) => {
					const isEnabled = enabledModules.includes(mod.id)
					return (
						<div
							key={mod.id}
							className="flex items-center justify-between gap-4 rounded-xl border border-border bg-card p-3"
						>
							<div className="min-w-0">
								<span className="block truncate text-[13px] font-semibold">{mod.name}</span>
								{mod.objectTypeTabs.length > 0 && (
									<span className="block truncate text-xs text-muted-foreground">
										{mod.objectTypeTabs.map((t) => t.label).join(', ')}
									</span>
								)}
							</div>
							<ViewerTooltip>
								<Switch
									checked={isEnabled}
									onCheckedChange={(checked) => handleToggle(mod.id, !!checked)}
									disabled={!canWrite}
									aria-label={mod.name}
								/>
							</ViewerTooltip>
						</div>
					)
				})}
				{customExtensions.map((ext) => (
					<div
						key={ext.id}
						className="flex items-center justify-between gap-4 rounded-xl border border-border bg-card p-3"
					>
						<div className="min-w-0">
							<span className="block truncate text-[13px] font-semibold">{ext.name}</span>
							{ext.tabs.length > 0 && (
								<span className="block truncate text-xs text-muted-foreground">
									{ext.tabs.map((t) => t.label).join(', ')}
								</span>
							)}
						</div>
						<div className="flex shrink-0 items-center gap-2">
							<ViewerTooltip>
								<Button
									variant="ghost"
									size="icon"
									aria-label={t('extensions.manager.delete', { name: ext.name })}
									onClick={() => handleDeleteCustomExtension(ext.id, ext.types)}
									disabled={!canWrite}
									className="text-muted-foreground hover:text-error"
								>
									<Trash2 size={15} />
								</Button>
							</ViewerTooltip>
							<ViewerTooltip>
								<Switch
									checked={ext.enabled}
									onCheckedChange={(checked) => handleToggleCustomExtension(ext.id, !!checked)}
									disabled={!canWrite}
									aria-label={ext.name}
								/>
							</ViewerTooltip>
						</div>
					</div>
				))}
			</div>

			{pendingRemoval && (
				<ExtensionRemovalDialog
					open={true}
					onOpenChange={(open) => {
						if (!open) setPendingRemoval(null)
					}}
					affectedTypes={pendingRemoval.affectedTypes}
					workspaceId={workspaceId}
					settings={settings}
					onConfirmed={async () => {
						// Not caught here: ExtensionRemovalDialog awaits this, and on a
						// rejection reports it and stays open rather than closing on a
						// half-applied removal.
						await pendingRemoval.commit()
						setPendingRemoval(null)
					}}
				/>
			)}
		</>
	)
}
