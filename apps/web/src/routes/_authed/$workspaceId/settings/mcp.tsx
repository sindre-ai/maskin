import { McpConnectionSection } from '@/components/settings/mcp-connection'
import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { RouteError } from '@/components/shared/route-error'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/settings/mcp')({
	component: McpPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function McpPage() {
	const { t } = useTranslation('area')
	const { workspaceId } = useWorkspace()

	return (
		<div className="max-w-[760px]">
			<SettingsPageTitle title={t('tools.mcp.page_title')} />
			<div className="px-2">
				<McpConnectionSection workspaceId={workspaceId} />
			</div>
		</div>
	)
}
