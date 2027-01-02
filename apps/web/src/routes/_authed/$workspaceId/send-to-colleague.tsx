import { SendToColleague } from '@/components/foryou/send-to-colleague'
import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { EmptyState } from '@/components/shared/empty-state'
import { RouteError } from '@/components/shared/route-error'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const Route = createFileRoute('/_authed/$workspaceId/send-to-colleague')({
	validateSearch: (search: Record<string, unknown>) => ({
		conversation:
			typeof search.conversation === 'string' && UUID.test(search.conversation)
				? search.conversation
				: '',
	}),
	component: SendToColleaguePage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

/**
 * Where the link on a first-routine result card and chat lands. Behind the send-to-colleague flag
 * until the card graduates: with the flag off the page is not there.
 */
function SendToColleaguePage() {
	const { workspace, workspaceId } = useWorkspace()
	const { conversation } = Route.useSearch()
	const enabled = useFeatureFlag('send-to-colleague')
	useDocumentTitle('Send this to a colleague')
	if (!enabled) return null
	if (!conversation) {
		return (
			<EmptyState
				title="Nothing to send"
				description="Open the result and use the link under it."
			/>
		)
	}
	return (
		<div className="mx-auto flex w-full max-w-xl flex-col gap-4 px-4 py-6">
			<SettingsPageTitle
				title="Send this to a colleague"
				subtitle="They get an email invite and open this result when they join."
			/>
			<SendToColleague
				workspaceId={workspaceId}
				workspaceName={workspace?.name ?? ''}
				conversationId={conversation}
			/>
		</div>
	)
}
