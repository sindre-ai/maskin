import { InviteMemberDialog } from '@/components/settings/invite-member-dialog'
import { PendingInviteRow } from '@/components/settings/pending-invite-row'
import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { EmptyState } from '@/components/shared/empty-state'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { RouteError } from '@/components/shared/route-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { useCanWrite } from '@/hooks/use-can-write'
import { useResendInvite, useRevokeInvite, useWorkspaceInvites } from '@/hooks/use-invites'
import {
	useRemoveWorkspaceMember,
	useUpdateWorkspaceMemberRole,
	useWorkspaceMembers,
} from '@/hooks/use-workspaces'
import type { MemberResponse, PendingInviteListItem } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { errorSentence } from '@/lib/error-sentence'
import { personMessageLink } from '@/lib/person-message-link'
import { PILL_BUTTON } from '@/lib/pill-button'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { Bot, MessageSquare, Plus, Trash2, UserPlus } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

export const Route = createFileRoute('/_authed/$workspaceId/settings/members')({
	component: MembersPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

// Deliberately excludes 'owner'. The backend body schema is
// z.enum(['admin','member']) — ownership is claimed through
// POST /{id}/transfer-ownership, which enforces the plan's ownership cap.
const ROLE_OPTIONS = ['admin', 'member'] as const

function MembersPage() {
	const { t } = useTranslation('area')
	const { workspaceId, workspace } = useWorkspace()
	const canWrite = useCanWrite()
	const { data: allMembers, isLoading } = useWorkspaceMembers(workspaceId)
	// Connected integrations hold a 'system' member row so they can act in the
	// workspace; this list is people and agents only.
	const members = allMembers?.filter((member) => member.type !== 'system')
	const { data: pendingInvites } = useWorkspaceInvites(workspaceId)
	const resendInvite = useResendInvite(workspaceId)
	const revokeInvite = useRevokeInvite(workspaceId)
	const updateRole = useUpdateWorkspaceMemberRole(workspaceId)
	const removeMember = useRemoveWorkspaceMember(workspaceId)
	const navigate = useNavigate()
	const currentActorId = getStoredActor()?.id
	const [showInviteDialog, setShowInviteDialog] = useState(false)
	const [pendingRemoval, setPendingRemoval] = useState<MemberResponse | null>(null)
	const [removeError, setRemoveError] = useState<string | null>(null)
	const [roleError, setRoleError] = useState<string | null>(null)
	const [pendingRevoke, setPendingRevoke] = useState<PendingInviteListItem | null>(null)
	const [revokeError, setRevokeError] = useState<string | null>(null)

	const handleResend = async (invite: PendingInviteListItem) => {
		try {
			await resendInvite.mutateAsync(invite.id)
			toast.success(t('access.members.resent', { email: invite.email }))
		} catch (err) {
			toast.error(errorSentence(err, t('access.members.resendFailed')))
		}
	}

	const handleRevoke = async () => {
		if (!pendingRevoke) return
		setRevokeError(null)
		try {
			await revokeInvite.mutateAsync(pendingRevoke.id)
			setPendingRevoke(null)
		} catch (err) {
			setRevokeError(err instanceof Error ? err.message : t('access.members.revokeFailed'))
		}
	}

	const handleCreateAgent = () => {
		navigate({
			to: '/$workspaceId/agents/$agentId',
			params: { workspaceId, agentId: crypto.randomUUID() },
		})
	}

	const handleRoleChange = async (member: MemberResponse, nextRole: string) => {
		if (nextRole === member.role) return
		setRoleError(null)
		try {
			await updateRole.mutateAsync({ actorId: member.actorId, role: nextRole })
		} catch (err) {
			setRoleError(err instanceof Error ? err.message : t('access.members.roleFailed'))
		}
	}

	const handleRemove = async () => {
		if (!pendingRemoval) return
		setRemoveError(null)
		try {
			await removeMember.mutateAsync(pendingRemoval.actorId)
			setPendingRemoval(null)
		} catch (err) {
			setRemoveError(err instanceof Error ? err.message : t('access.members.removeFailed'))
		}
	}

	return (
		<div className="max-w-[760px]">
			<SettingsPageTitle title={t('access.members.title')} />
			<h2 className="px-2 pb-1.5 text-[15px] font-semibold text-foreground">
				{t('access.members.people')}
			</h2>

			{roleError && (
				<p className="mb-3 text-sm text-error" role="alert">
					{roleError}
				</p>
			)}

			{isLoading ? (
				<ListSkeleton />
			) : !members?.length ? (
				<EmptyState
					title={t('access.members.empty.title')}
					description={t('access.members.empty.description')}
				/>
			) : (
				<div className="flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
					{members.map((member) => {
						const isOwner = member.role === 'owner'
						return (
							<div
								key={member.actorId}
								className="flex flex-wrap items-center gap-3 px-2 py-3 transition-colors hover:bg-secondary/60 lg:flex-nowrap"
							>
								<button
									type="button"
									className="flex min-w-[8rem] flex-1 items-center gap-3 text-left"
									onClick={() => {
										if (member.type === 'agent') {
											navigate({
												to: '/$workspaceId/agents/$agentId',
												params: { workspaceId, agentId: member.actorId },
											})
										} else {
											navigate({
												to: '/$workspaceId/people/$actorId',
												params: { workspaceId, actorId: member.actorId },
											})
										}
									}}
								>
									<ActorAvatar name={member.name} type={member.type} size="md" />
									<span className="min-w-0 flex-1">
										<span className="block truncate text-[15px] font-semibold">{member.name}</span>
										<span className="block truncate text-[13px] capitalize text-muted-foreground">
											{t(`access.members.type.${member.type}`, { defaultValue: member.type })}
										</span>
									</span>
								</button>
								{isOwner ? (
									// The owner's role is not editable here, and `ROLE_OPTIONS` deliberately
									// excludes 'owner', so a Select would render a blank trigger with no
									// matching item. Both mutations are backend-400s for this row anyway
									// (role change wants transfer-ownership; removal wants the billing
									// owner moved first), so render the role and drop the remove control
									// rather than offer two buttons that can only fail.
									<span className="shrink-0 px-3 text-[13.5px] font-semibold capitalize text-muted-foreground">
										{t(`access.role.${member.role}`, { defaultValue: member.role })}
									</span>
								) : (
									<ViewerTooltip>
										<Select
											value={member.role}
											onValueChange={(value) => handleRoleChange(member, value)}
											disabled={updateRole.isPending || !canWrite}
										>
											<SelectTrigger
												size="pill"
												aria-label={t('access.members.roleFor', { name: member.name })}
											>
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												{ROLE_OPTIONS.map((role) => (
													<SelectItem key={role} value={role}>
														{t(`access.role.${role}`)}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									</ViewerTooltip>
								)}
								{member.type === 'human' && member.actorId !== currentActorId && (
									<ViewerTooltip>
										<Button
											variant="ghost"
											size="icon"
											className="shrink-0"
											aria-label={t('access.members.message', { name: member.name })}
											title={t('access.members.message', { name: member.name })}
											disabled={!canWrite}
											onClick={() =>
												navigate(
													personMessageLink(
														workspaceId,
														{ id: member.actorId, name: member.name },
														'person_message_row',
													),
												)
											}
										>
											<MessageSquare size={14} />
										</Button>
									</ViewerTooltip>
								)}
								<ViewerTooltip>
									<Button
										variant="ghost"
										size="icon"
										className={cn('shrink-0', isOwner && 'invisible')}
										aria-label={t('access.members.removeName', { name: member.name })}
										disabled={isOwner || !canWrite}
										onClick={() => {
											setRemoveError(null)
											setPendingRemoval(member)
										}}
									>
										<Trash2 size={14} />
									</Button>
								</ViewerTooltip>
							</div>
						)
					})}
				</div>
			)}

			<div className="mt-5 flex px-2">
				<DropdownMenu>
					<ViewerTooltip className="inline-flex">
						<DropdownMenuTrigger asChild>
							<Button className={PILL_BUTTON} disabled={!canWrite}>
								<Plus size={14} className="mr-1" />
								{t('access.members.add')}
							</Button>
						</DropdownMenuTrigger>
					</ViewerTooltip>
					<DropdownMenuContent align="start">
						<DropdownMenuItem onClick={() => setShowInviteDialog(true)}>
							<UserPlus size={14} className="mr-2" />
							{t('access.members.invite')}
						</DropdownMenuItem>
						<DropdownMenuItem onClick={handleCreateAgent}>
							<Bot size={14} className="mr-2" />
							{t('access.members.createAgent')}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>

			{!!pendingInvites?.length && (
				<section className="mt-6" aria-label={t('access.members.pendingInvites')}>
					<h3 className="mb-1 px-2 text-[15px] font-semibold text-foreground">
						{t('access.members.pending', { number: pendingInvites.length })}
					</h3>
					<div className="flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
						{pendingInvites.map((invite) => (
							<PendingInviteRow
								key={invite.id}
								invite={invite}
								onResend={handleResend}
								onRevoke={(i) => {
									setRevokeError(null)
									setPendingRevoke(i)
								}}
								resending={resendInvite.isPending && resendInvite.variables === invite.id}
							/>
						))}
					</div>
				</section>
			)}

			<InviteMemberDialog
				open={showInviteDialog}
				onOpenChange={setShowInviteDialog}
				workspaceId={workspaceId}
				workspaceName={workspace.name}
			/>

			<Dialog
				open={!!pendingRemoval}
				onOpenChange={(open) => {
					if (!open) {
						setPendingRemoval(null)
						setRemoveError(null)
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('access.members.removeTitle')}</DialogTitle>
						<DialogDescription>
							{t('access.members.removeConfirm', { name: pendingRemoval?.name ?? '' })}
						</DialogDescription>
					</DialogHeader>
					{removeError && (
						<p className="text-sm text-error" role="alert">
							{removeError}
						</p>
					)}
					<DialogFooter>
						<Button type="button" variant="ghost" onClick={() => setPendingRemoval(null)}>
							{t('shared:action.cancel')}
						</Button>
						<Button
							type="button"
							variant="destructive"
							onClick={handleRemove}
							disabled={removeMember.isPending}
						>
							{t('access.members.remove')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog
				open={!!pendingRevoke}
				onOpenChange={(open) => {
					if (!open) {
						setPendingRevoke(null)
						setRevokeError(null)
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('access.members.revokeTitle')}</DialogTitle>
						<DialogDescription>
							{t('access.members.revokeConfirm', { email: pendingRevoke?.email ?? '' })}
						</DialogDescription>
					</DialogHeader>
					{revokeError && (
						<p className="text-sm text-error" role="alert">
							{revokeError}
						</p>
					)}
					<DialogFooter>
						<Button type="button" variant="ghost" onClick={() => setPendingRevoke(null)}>
							{t('access.members.keepInvite')}
						</Button>
						<Button
							type="button"
							variant="destructive"
							onClick={handleRevoke}
							disabled={revokeInvite.isPending}
						>
							{t('access.members.revoke')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	)
}
