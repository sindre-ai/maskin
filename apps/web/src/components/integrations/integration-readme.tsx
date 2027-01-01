import { useIntegrationReadme } from '@/hooks/use-integrations'
import { cn } from '@/lib/cn'
import { ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

/**
 * The readme under a connected integration: owner, default agent access and its tools. It is
 * built on the server from what the provider's own tool server lists, so nothing is written
 * per provider. It asks the provider only once opened.
 */
export function IntegrationReadme({
	workspaceId,
	integrationId,
}: {
	workspaceId: string
	integrationId: string
}) {
	const { t } = useTranslation('area')
	const [open, setOpen] = useState(false)
	const { data, isLoading, isError } = useIntegrationReadme(workspaceId, integrationId, open)
	const tools = data?.tools ?? []
	return (
		<div className="border-t border-border-subtle pt-3">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				aria-expanded={open}
				className="flex items-center gap-1 text-[13px] font-semibold text-foreground"
			>
				<ChevronRight
					aria-hidden="true"
					className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-90')}
				/>
				{t('integrations.readme.title')}
			</button>
			{open && (
				<div className="mt-2 space-y-2 text-[13px] text-muted-foreground">
					{isLoading && <p>{t('integrations.readme.loading')}</p>}
					{isError && <p>{t('integrations.readme.error')}</p>}
					{data && (
						<>
							<p>
								<Trans
									t={t}
									i18nKey="integrations.readme.owner"
									values={{ name: data.owner?.name ?? t('integrations.readme.ownerNotSet') }}
									components={{ value: <span className="text-foreground" /> }}
								/>
							</p>
							<p>
								<Trans
									t={t}
									i18nKey="integrations.readme.defaultAccess"
									values={{ level: t(`integrations.readme.access.${data.defaultAgentAccess}`) }}
									components={{ value: <span className="text-foreground" /> }}
								/>
							</p>
							{tools.length > 0 ? (
								<>
									<p>
										{t('integrations.readme.tools', {
											total: tools.length,
											read: tools.filter((tool) => tool.kind === 'read').length,
											write: tools.filter((tool) => tool.kind === 'write').length,
										})}
									</p>
									<ul className="max-h-72 space-y-1.5 overflow-y-auto">
										{tools.map((tool) => (
											<li key={tool.name}>
												<span className="font-mono text-[12px] text-foreground">{tool.name}</span>
												<span className="ml-1.5 rounded-full bg-muted px-2 py-0.5 text-[11px]">
													{t(`integrations.readme.kind.${tool.kind}`)}
												</span>
												{tool.description && (
													<p className="line-clamp-2">{tool.description.split('\n')[0]}</p>
												)}
											</li>
										))}
									</ul>
								</>
							) : (
								data.note && <p>{data.note}</p>
							)}
						</>
					)}
				</div>
			)}
		</div>
	)
}
