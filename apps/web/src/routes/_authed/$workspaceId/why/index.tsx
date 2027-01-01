import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { RouteError } from '@/components/shared/route-error'
import { WhyList } from '@/components/why/why-list'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/why/')({
	component: WhyListPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

/** Recent gate decisions. */
function WhyListPage() {
	const { t } = useTranslation('leftovers')
	const { workspaceId } = useWorkspace()
	useDocumentTitle(t('home.why.title'))
	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col px-4 py-6">
			<SettingsPageTitle title={t('home.why.title')} subtitle={t('home.why.listSubtitle')} />
			<WhyList workspaceId={workspaceId} />
		</div>
	)
}
