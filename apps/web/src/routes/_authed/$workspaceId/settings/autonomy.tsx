import { AutonomyPage } from '@/components/mandates/autonomy-page'
import { RouteError } from '@/components/shared/route-error'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useWorkspace } from '@/lib/workspace-context'
import { Navigate, createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authed/$workspaceId/settings/autonomy')({
	component: SettingsAutonomyPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

/**
 * The Autonomy page. Once the access page is on, this route sends everyone there.
 */
function SettingsAutonomyPage() {
	const { workspaceId } = useWorkspace()
	const accessPage = useFeatureFlag('access-page')
	useDocumentTitle('What agents may do alone')
	if (accessPage) {
		return <Navigate to="/$workspaceId/settings/access" params={{ workspaceId }} replace />
	}
	return <AutonomyPage workspaceId={workspaceId} />
}
