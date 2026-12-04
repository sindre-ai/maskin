import { useIntegrationReadme } from '@/hooks/use-integrations'
import { cn } from '@/lib/cn'
import { ChevronRight } from 'lucide-react'
import { useState } from 'react'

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
				Readme
			</button>
			{open && (
				<div className="mt-2 space-y-2 text-[13px] text-muted-foreground">
					{isLoading && <p>Reading the tool list…</p>}
					{isError && <p>Could not load the readme. Try again in a moment.</p>}
					{data && (
						<>
							<p>
								Owner: <span className="text-foreground">{data.owner?.name ?? 'not set'}</span>
							</p>
							<p>
								Default agent access:{' '}
								<span className="text-foreground">
									{
										{ read: 'Read', read_write: 'Read and write', none: 'None' }[
											data.defaultAgentAccess
										]
									}
								</span>
							</p>
							{tools.length > 0 ? (
								<>
									<p>
										{tools.length} tools, {tools.filter((t) => t.kind === 'read').length} read and{' '}
										{tools.filter((t) => t.kind === 'write').length} write.
									</p>
									<ul className="max-h-72 space-y-1.5 overflow-y-auto">
										{tools.map((t) => (
											<li key={t.name}>
												<span className="font-mono text-[12px] text-foreground">{t.name}</span>
												<span className="ml-1.5 rounded-full bg-muted px-2 py-0.5 text-[11px]">
													{t.kind}
												</span>
												{t.description && (
													<p className="line-clamp-2">{t.description.split('\n')[0]}</p>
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
