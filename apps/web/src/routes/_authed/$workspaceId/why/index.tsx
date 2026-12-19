import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { RouteError } from '@/components/shared/route-error'
import { WhyList } from '@/components/why/why-list'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authed/$workspaceId/why/')({
	component: WhyListPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

/** Recent gate decisions. Behind the why-page flag until the page graduates. */
function WhyListPage() {
	const { workspaceId } = useWorkspace()
	const enabled = useFeatureFlag('why-page')
	useDocumentTitle('Why did this go out')
	if (!enabled) return null
	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col px-4 py-6">
			<SettingsPageTitle
				title="Why did this go out"
				subtitle="Every decision the gate made, with the record behind it."
			/>
			<WhyList workspaceId={workspaceId} />
		</div>
	)
}
