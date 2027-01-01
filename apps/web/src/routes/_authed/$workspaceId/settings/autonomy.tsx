import { AutonomyPage } from '@/components/mandates/autonomy-page'
import { RouteError } from '@/components/shared/route-error'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authed/$workspaceId/settings/autonomy')({
	component: SettingsAutonomyPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

/** The one page for the ladder. */
function SettingsAutonomyPage() {
	const { workspaceId } = useWorkspace()
	useDocumentTitle('What agents may do alone')
	return <AutonomyPage workspaceId={workspaceId} />
}
