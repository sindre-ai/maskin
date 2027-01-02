import { AccessPage } from '@/components/mandates/access-page'
import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { RouteError } from '@/components/shared/route-error'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'

interface AccessSearch {
	tab?: 'tools'
	tool?: string
}

export const Route = createFileRoute('/_authed/$workspaceId/settings/access')({
	component: SettingsAccessPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
	// The Tools tab and one tool open from a link, for example from Settings, Integrations.
	validateSearch: (search: Record<string, unknown>): AccessSearch => ({
		tab: search.tab === 'tools' ? 'tools' : undefined,
		tool: typeof search.tool === 'string' && search.tool ? search.tool : undefined,
	}),
})

/** The one access page. Behind the access-page flag until it graduates. */
function SettingsAccessPage() {
	const { workspaceId } = useWorkspace()
	const { tab, tool } = Route.useSearch()
	const enabled = useFeatureFlag('access-page')
	useDocumentTitle('What agents may do alone')
	if (!enabled) return null
	return (
		<div className="max-w-[760px]">
			<SettingsPageTitle title="Access" />
			<div className="px-2">
				<AccessPage
					workspaceId={workspaceId}
					initialTab={tab ?? (tool ? 'tools' : undefined)}
					initialTool={tool}
				/>
			</div>
		</div>
	)
}
