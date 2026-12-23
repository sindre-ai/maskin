import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { RouteError } from '@/components/shared/route-error'
import { WhyChain } from '@/components/why/why-chain'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authed/$workspaceId/why/$entityId')({
	component: WhyPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

/** The Why page of one item. Behind the why-page flag until the page graduates. */
function WhyPage() {
	const { workspaceId } = useWorkspace()
	const { entityId } = Route.useParams()
	const enabled = useFeatureFlag('why-page')
	useDocumentTitle('Why did this go out')
	if (!enabled) return null
	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col px-4 py-6">
			<SettingsPageTitle
				title="Why did this go out"
				subtitle="What started it, which rule applied, the checks, who decided and the result."
			/>
			<WhyChain workspaceId={workspaceId} entityId={entityId} />
		</div>
	)
}
