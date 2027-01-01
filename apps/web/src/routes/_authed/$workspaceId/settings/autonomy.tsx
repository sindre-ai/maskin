import { AutonomyPage } from '@/components/mandates/autonomy-page'
import { RouteError } from '@/components/shared/route-error'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/settings/autonomy')({
	component: SettingsAutonomyPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

/** The one page for the ladder. */
function SettingsAutonomyPage() {
	const { t } = useTranslation('area')
	const { workspaceId } = useWorkspace()
	useDocumentTitle(t('autonomy.page.title'))
	return <AutonomyPage workspaceId={workspaceId} />
}
