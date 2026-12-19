import { AutonomyPage } from '@/components/mandates/autonomy-page'
import { RouteError } from '@/components/shared/route-error'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authed/$workspaceId/settings/autonomy')({
	component: SettingsAutonomyPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

/** The one page for the ladder. Behind the mandates-page flag until it graduates. */
function SettingsAutonomyPage() {
	const { workspaceId } = useWorkspace()
	const enabled = useFeatureFlag('mandates-page')
	useDocumentTitle('What agents may do alone')
	if (!enabled) return null
	return <AutonomyPage workspaceId={workspaceId} />
}
