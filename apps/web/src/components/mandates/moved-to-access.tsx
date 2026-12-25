import { useWorkspace } from '@/lib/workspace-context'
import { Link } from '@tanstack/react-router'

/**
 * Stands where an old access control used to be once the access page is on. There is one place
 * to set what an agent may do, so the old screens point to it instead of repeating it.
 */
export function MovedToAccess({ className }: { className?: string }) {
	const { workspaceId } = useWorkspace()
	return (
		<p className={className ?? 'py-2 text-xs text-muted-foreground'}>
			What agents may do is set in one place.{' '}
			<Link
				to="/$workspaceId/settings/access"
				params={{ workspaceId }}
				className="text-foreground underline underline-offset-2"
			>
				Open Access
			</Link>
		</p>
	)
}
