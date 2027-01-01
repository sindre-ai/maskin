import { AgentSectionHeading } from '@/components/agents/agent-section-heading'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { useCanWrite } from '@/hooks/use-can-write'
import {
	useRemoveWorkspaceMember,
	useTransferBillingOwnership,
	useUpdateWorkspaceMemberRole,
} from '@/hooks/use-workspaces'
import { ApiError, type MemberResponse } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { useWorkspace } from '@/lib/workspace-context'
import { useNavigate } from '@tanstack/react-router'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

// 'owner' is intentionally absent: billing ownership moves through the Make billing owner
// button below (POST /workspaces/:id/transfer-ownership), which enforces the plan's ownership
// cap. The API rejects role='owner' here, so offering it would only ever 400.
const ROLE_OPTIONS = ['admin', 'member'] as const
const ROLE_KEYS = {
	admin: 'home.people.access.role.admin',
	member: 'home.people.access.role.member',
} as const

/** Role change and remove / leave, moved over from the old member pop-up unchanged. */
export function PersonAccess({
	member,
	name,
	firstName,
	isSelf,
}: {
	member: MemberResponse
	name: string
	firstName: string
	isSelf: boolean
}) {
	const { t } = useTranslation('leftovers')
	const { workspaceId, workspace } = useWorkspace()
	const canWrite = useCanWrite()
	const navigate = useNavigate()
	const updateRole = useUpdateWorkspaceMemberRole(workspaceId)
	const removeMember = useRemoveWorkspaceMember(workspaceId)
	const transfer = useTransferBillingOwnership(workspaceId)
	const [roleError, setRoleError] = useState<string | null>(null)
	const [confirming, setConfirming] = useState(false)
	const [confirmingTransfer, setConfirmingTransfer] = useState(false)
	const keepRef = useRef<HTMLButtonElement>(null)

	const isBillingOwner = workspace.billingOwnerId === member.actorId
	const removeLabel = isSelf ? t('home.people.access.leave') : t('home.people.access.removeFrom')
	const showRole = member.role !== 'owner' && !isSelf
	// Only the current billing owner can hand billing to another human member. The server
	// enforces the same and answers with the reason when it refuses (plan cap, not a member).
	const viewerIsBillingOwner =
		workspace.billingOwnerId !== null && workspace.billingOwnerId === getStoredActor()?.id
	const showMakeBillingOwner = viewerIsBillingOwner && !isSelf && member.type === 'human'

	const handleRoleChange = async (nextRole: string) => {
		if (!canWrite || nextRole === member.role) return
		setRoleError(null)
		try {
			await updateRole.mutateAsync({ actorId: member.actorId, role: nextRole })
		} catch (err) {
			setRoleError(err instanceof Error ? err.message : t('home.people.access.roleFailed'))
		}
	}

	const handleRemove = () =>
		removeMember.mutate(member.actorId, {
			onSuccess: () => navigate({ to: '/$workspaceId/settings/members', params: { workspaceId } }),
		})

	const handleTransfer = () =>
		transfer.mutate(member.actorId, { onSuccess: () => setConfirmingTransfer(false) })

	const removeError =
		removeMember.error instanceof ApiError && removeMember.error.code === 'CONFLICT'
			? t('home.people.access.billingOwnerConflict')
			: removeMember.error?.message

	const note = isBillingOwner
		? isSelf
			? t('home.people.access.noteBillingSelf')
			: t('home.people.access.noteBillingOther', { name })
		: isSelf
			? t('home.people.access.noteSelf')
			: t('home.people.access.noteOther', { firstName })

	// A viewer may still leave on their own; removing someone else is a write.
	const removeButton = (
		<Button
			type="button"
			variant="outline"
			size="sm"
			className={cn('text-error hover:text-error')}
			disabled={isBillingOwner || (!canWrite && !isSelf)}
			onClick={() => {
				setConfirming(true)
				// The button it replaces unmounts, so focus would fall to the page.
				requestAnimationFrame(() => keepRef.current?.focus())
			}}
		>
			{removeLabel}
		</Button>
	)

	return (
		<section aria-labelledby="person-access-heading" className="flex flex-col gap-3">
			<AgentSectionHeading id="person-access-heading" title={t('home.people.access.title')} />
			{showRole && (
				<div className="flex flex-col gap-1.5 px-1">
					<Label htmlFor="person-role">{t('home.people.access.roleLabel')}</Label>
					<ViewerTooltip className="flex w-full sm:w-60">
						<Select
							value={member.role}
							onValueChange={handleRoleChange}
							disabled={updateRole.isPending || !canWrite}
						>
							<SelectTrigger
								id="person-role"
								aria-label={t('home.people.access.roleFor', { name: member.name })}
								className="w-full sm:w-60"
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{ROLE_OPTIONS.map((role) => (
									<SelectItem key={role} value={role}>
										{t(ROLE_KEYS[role])}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</ViewerTooltip>
					{roleError && (
						<p className="text-sm text-error" role="alert">
							{roleError}
						</p>
					)}
				</div>
			)}
			{showMakeBillingOwner && (
				<div className="flex flex-col gap-2 px-1 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
					<p className="text-[15px] text-muted-foreground">
						{confirmingTransfer
							? t('home.people.access.transferConfirm', { name: firstName })
							: t('home.people.access.transferPrompt', { name: firstName })}
					</p>
					{confirmingTransfer ? (
						<div className="flex shrink-0 items-center gap-2">
							<Button size="sm" onClick={handleTransfer} disabled={transfer.isPending}>
								{transfer.isPending ? (
									<>
										<Spinner className="h-3 w-3" />
										{t('home.people.access.transferring')}
									</>
								) : (
									t('shared:action.confirm')
								)}
							</Button>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => {
									setConfirmingTransfer(false)
									transfer.reset()
								}}
								disabled={transfer.isPending}
							>
								{t('shared:action.cancel')}
							</Button>
						</div>
					) : (
						<ViewerTooltip>
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={!canWrite}
								onClick={() => setConfirmingTransfer(true)}
							>
								{t('home.people.access.makeBillingOwner')}
							</Button>
						</ViewerTooltip>
					)}
				</div>
			)}
			{confirmingTransfer && transfer.error && (
				<p className="px-1 text-sm text-error" role="alert">
					{transfer.error.message}
				</p>
			)}
			<div className="flex flex-col gap-2 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
				<p className="text-[15px] text-muted-foreground">{note}</p>
				{confirming ? (
					<div className="flex shrink-0 items-center gap-2">
						<Button
							variant="destructive"
							size="sm"
							onClick={handleRemove}
							disabled={removeMember.isPending}
						>
							{removeMember.isPending ? (
								<>
									<Spinner className="h-3 w-3" />
									{t('home.people.access.removing')}
								</>
							) : (
								t('home.people.access.remove')
							)}
						</Button>
						<Button
							ref={keepRef}
							variant="ghost"
							size="sm"
							onClick={() => {
								setConfirming(false)
								removeMember.reset()
							}}
							disabled={removeMember.isPending}
						>
							{t('home.people.access.keep')}
						</Button>
					</div>
				) : isSelf ? (
					removeButton
				) : (
					<ViewerTooltip>{removeButton}</ViewerTooltip>
				)}
			</div>
			{confirming && removeError && (
				<p className="px-1 text-sm text-error" role="alert">
					{removeError}
				</p>
			)}
		</section>
	)
}
