import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { RouteError } from '@/components/shared/route-error'
import { WhyList } from '@/components/why/why-list'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/why/')({
	component: WhyListPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

/** Recent gate decisions. Behind the why-page flag until the page graduates. */
function WhyListPage() {
	const { t } = useTranslation('leftovers')
	const { workspaceId } = useWorkspace()
	const enabled = useFeatureFlag('why-page')
	useDocumentTitle(t('home.why.title'))
	if (!enabled) return null
	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col px-4 py-6">
			<SettingsPageTitle title={t('home.why.title')} subtitle={t('home.why.listSubtitle')} />
			<WhyList workspaceId={workspaceId} />
		</div>
	)
}
