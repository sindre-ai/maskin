import { PageHeader } from '@/components/layout/page-header'
import { ProfileView } from '@/components/profile/profile-view'
import { EmptyState } from '@/components/shared/empty-state'
import { RouteError } from '@/components/shared/route-error'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { getStoredActor } from '@/lib/auth'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/profile')({
	component: ProfilePage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function ProfilePage() {
	const { t } = useTranslation('leftovers')
	useDocumentTitle(t('home.profilePage.title'))
	const { workspace, workspaceId } = useWorkspace()
	const actor = getStoredActor()

	return (
		<div className="flex flex-col gap-4">
			<PageHeader title={t('home.profilePage.title')} subtitle={actor?.name} />
			{actor ? (
				<ProfileView
					actorId={actor.id}
					workspaceId={workspaceId}
					workspaceName={workspace?.name ?? ''}
				/>
			) : (
				<EmptyState
					title={t('home.profilePage.notSignedIn')}
					description={t('home.profilePage.signInAgain')}
				/>
			)}
		</div>
	)
}
