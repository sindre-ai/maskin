import { RouteError } from '@/components/shared/route-error'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/hooks/use-auth'
import { useNavigate } from '@tanstack/react-router'

/**
 * Shown by the workspace layout while the URL's workspace is not in the account's
 * list. Pending: the list is still loading. Error: the list could not load, so
 * we cannot tell whether the id is allowed. Otherwise the list loaded without the
 * id, so the account is not a member and must not sit on a placeholder forever.
 */
export function WorkspaceUnavailable({
	isPending,
	error,
	onRetry,
}: {
	isPending: boolean
	error: Error | null
	onRetry: () => void
}) {
	const navigate = useNavigate()
	const { logout } = useAuth()

	if (isPending) {
		return (
			<div className="flex min-h-screen items-center justify-center">
				<p className="text-sm text-muted-foreground">Loading workspace...</p>
			</div>
		)
	}

	if (error) {
		return (
			<div className="flex min-h-screen items-center justify-center">
				<RouteError error={error} onRetry={onRetry} />
			</div>
		)
	}

	return (
		<div className="flex min-h-screen items-center justify-center bg-background px-4 py-8">
			<div className="w-full max-w-sm text-center">
				<h1 className="text-[17px] font-bold text-foreground">
					You do not have access to this workspace
				</h1>
				<p className="mt-1 text-sm text-muted-foreground">
					This account is not a member of it. Ask the person who sent the link to invite you, or
					switch to a workspace you belong to.
				</p>
				<div className="mt-5 flex flex-col gap-2">
					{/* The app root lands on the last or first workspace, or offers to create one. */}
					<Button type="button" onClick={() => navigate({ to: '/' })}>
						Switch workspace
					</Button>
					<Button type="button" variant="ghost" onClick={logout}>
						Sign out
					</Button>
				</div>
			</div>
		</div>
	)
}
