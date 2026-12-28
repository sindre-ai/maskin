import { Button } from '@/components/ui/button'
import { useAskBillingOwner } from '@/hooks/use-billing'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useWorkspaceMembers } from '@/hooks/use-workspaces'
import type { MemberResponse } from '@/lib/api'
import { WorkspaceContext } from '@/lib/workspace-context'
import { useContext } from 'react'
import { toast } from 'sonner'

/**
 * True for a plain member behind the ask-billing-owner flag. Owners and admins can change the plan
 * themselves, and a viewer cannot write at all, so neither gets the button. Read once per banner.
 */
export function useCanAskBillingOwner(): boolean {
	const enabled = useFeatureFlag('ask-billing-owner')
	const role = useContext(WorkspaceContext)?.workspace.role
	return enabled && role === 'member'
}

/** The billing owner, or with none set the first owner, so the button can name a person. */
function ownerOf(members: MemberResponse[] | undefined, billingOwnerId: string | null) {
	if (!members) return null
	return (
		members.find((m) => m.actorId === billingOwnerId && m.type === 'human') ??
		members.find((m) => m.role === 'owner' && m.type === 'human') ??
		null
	)
}

/**
 * Stands in for the "Choose a plan" / "Change plan" button when the person cannot buy. One tap
 * tells the billing owner and the admins; a second tap in the same period changes nothing, so the
 * button turns into a plain "Asked" line once it has gone.
 */
export function AskBillingOwnerButton({ workspaceId }: { workspaceId: string }) {
	const billingOwnerId = useContext(WorkspaceContext)?.workspace.billingOwnerId ?? null
	const { data: members } = useWorkspaceMembers(workspaceId)
	const ask = useAskBillingOwner(workspaceId)
	const owner = ownerOf(members, billingOwnerId)
	const firstName = owner?.name.trim().split(/\s+/)[0]

	if (ask.isSuccess) {
		return (
			<output className="shrink-0 text-sm text-muted-foreground">
				{firstName ? `Asked ${firstName}` : 'Asked'}
			</output>
		)
	}
	return (
		<Button
			size="sm"
			variant="outline"
			className="shrink-0"
			disabled={ask.isPending}
			onClick={() =>
				ask.mutate(undefined, {
					onError: (err) => toast.error(err.message || 'Could not send the request'),
				})
			}
		>
			{ask.isPending ? 'Asking…' : firstName ? `Ask ${firstName}` : 'Ask the owner'}
		</Button>
	)
}
