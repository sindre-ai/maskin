import { DecisionTrailList } from '@/components/decision-trail/decision-trail-list'
import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { RouteError } from '@/components/shared/route-error'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authed/$workspaceId/decision-trail')({
	component: DecisionTrailPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

/** Every decision with who decided and how it went, and the export. Behind the decision-trail flag. */
function DecisionTrailPage() {
	const { workspaceId } = useWorkspace()
	const enabled = useFeatureFlag('decision-trail')
	useDocumentTitle('Decision record')
	if (!enabled) return null
	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col px-4 py-6">
			<SettingsPageTitle
				title="Decision record"
				subtitle="Every decision with who decided, how it went and what followed."
			/>
			<DecisionTrailList workspaceId={workspaceId} />
		</div>
	)
}
