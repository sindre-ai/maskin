import { McpDialog } from '@/components/extensions/mcp-dialog'
import { formFromMcpConfig, mcpToolCount } from '@/components/extensions/mcp-form'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { MaskedSecret } from '@/components/ui/masked-secret'
import { useCanWrite } from '@/hooks/use-can-write'
import type { ExtensionMcpConfig, ExtensionResponse, VendorRecipe } from '@/lib/api'
import { cn } from '@/lib/cn'
import { mcpRemoteUrl } from '@maskin/shared'
import { AlertTriangle } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

/** MCP half of the detail page: add button when empty, saved summary with Edit when wired. */
export function McpSection({
	ext,
	workspaceId,
	recipes,
}: { ext: ExtensionResponse; workspaceId: string; recipes: VendorRecipe[] }) {
	const { t } = useTranslation('area')
	const canWrite = useCanWrite()
	const [open, setOpen] = useState(false)
	const [dialogKey, setDialogKey] = useState(0)
	const [initialUrl, setInitialUrl] = useState<string | undefined>()
	const cfg = ext.mcpConfig as ExtensionMcpConfig | null
	const recipe = recipes.find((r) => r.slug === ext.slug && r.mcpConfig)
	const recipeUrl = recipe?.mcpConfig
		? mcpRemoteUrl(recipe.mcpConfig.server as { type: string; command?: string; args?: string[] })
		: null

	const openDialog = (url?: string) => {
		if (!canWrite) return
		setInitialUrl(url)
		setDialogKey((k) => k + 1)
		setOpen(true)
	}

	return (
		<section className="rounded-xl border border-border bg-card p-4" aria-labelledby="mcp-heading">
			<div className="flex items-start justify-between gap-3">
				<div>
					<div className="flex items-center gap-2">
						<h2 id="mcp-heading" className="text-[13px] font-bold">
							{t('extensions.mcp.title')}
						</h2>
						{cfg && (
							<Badge variant={ext.mcpLastError ? 'outline' : 'live'}>
								{ext.mcpLastError
									? t('extensions.mcp.notAttachedBadge')
									: t('extensions.mcp.onBadge', { count: mcpToolCount(ext) })}
							</Badge>
						)}
					</div>
					<p className="text-xs text-muted-foreground">{t('extensions.mcp.description')}</p>
				</div>
				{cfg ? (
					<ViewerTooltip>
						<Button variant="secondary" size="sm" disabled={!canWrite} onClick={() => openDialog()}>
							{t('shared:action.edit')}
						</Button>
					</ViewerTooltip>
				) : (
					<ViewerTooltip>
						<Button
							size="sm"
							disabled={!canWrite}
							onClick={() => openDialog(recipeUrl ?? undefined)}
						>
							{recipe
								? t('extensions.mcp.addFromRecipe', { name: recipe.displayName })
								: t('extensions.mcp.add')}
						</Button>
					</ViewerTooltip>
				)}
			</div>

			{ext.mcpLastError && (
				<div
					role="alert"
					className="mt-3 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
				>
					<AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
					<p className="flex-1">
						{t('extensions.mcp.notAttached', { error: ext.mcpLastError })}{' '}
						<ViewerTooltip>
							<button
								type="button"
								className="underline disabled:cursor-not-allowed disabled:no-underline"
								disabled={!canWrite}
								onClick={() => openDialog()}
							>
								{t('extensions.mcp.fix')}
							</button>
						</ViewerTooltip>
					</p>
				</div>
			)}

			{cfg && (
				<div className="mt-4 grid gap-3">
					<div className="grid gap-1.5">
						<span className="text-xs text-muted-foreground">{t('extensions.mcp.serverUrl')}</span>
						<code className="block min-w-0 break-all rounded-md border border-border bg-muted px-3 py-2 font-mono text-xs">
							{formFromMcpConfig(ext).serverUrl}
						</code>
					</div>
					{cfg.server.type === 'stdio' && cfg.server.envFromCredential && (
						<div className="grid gap-1.5">
							<span className="text-xs text-muted-foreground">{t('extensions.mcp.apiKey')}</span>
							{ext.hasMcpKey ? (
								<MaskedSecret aria-label={t('extensions.mcp.apiKeyHidden')} />
							) : (
								<p className="text-xs text-warning">{t('extensions.mcp.noKey')}</p>
							)}
						</div>
					)}
					<ul className="flex flex-wrap gap-1.5" aria-label={t('extensions.mcp.tools')}>
						{cfg.tools.map((tool) => (
							<li
								key={tool.name}
								className={cn(
									'rounded-md border px-1.5 py-0.5 font-mono text-[11px]',
									tool.kind === 'write'
										? 'border-warning/40 bg-warning/10 text-warning'
										: 'border-border text-muted-foreground',
								)}
							>
								{tool.name}
								<span className="sr-only">
									{' '}
									({tool.kind === 'write' ? t('extensions.tool.write') : t('extensions.tool.read')})
								</span>
							</li>
						))}
					</ul>
				</div>
			)}

			{open && (
				<McpDialog
					key={dialogKey}
					ext={ext}
					workspaceId={workspaceId}
					initialUrl={initialUrl}
					open={open}
					onOpenChange={setOpen}
				/>
			)}
		</section>
	)
}
