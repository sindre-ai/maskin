import { DeleteAccountDialog } from '@/components/profile/delete-account-dialog'
import { FormError } from '@/components/shared/form-error'
import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { useCanWrite } from '@/hooks/use-can-write'
import {
	removeDeletedWorkspaceQueries,
	useDeleteWorkspace,
	useWorkspaceDeletionPreview,
	useWorkspaces,
} from '@/hooks/use-workspaces'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { toast } from 'sonner'

export function DeleteWorkspaceDialog({
	workspaceId,
	workspaceName,
	open,
	onOpenChange,
}: {
	workspaceId: string
	workspaceName: string
	open: boolean
	onOpenChange: (open: boolean) => void
}) {
	const { t } = useTranslation('area')
	const navigate = useNavigate()
	const canWrite = useCanWrite()
	const queryClient = useQueryClient()
	const { data: workspaces } = useWorkspaces()
	// Deleting the only workspace leaves the person with nothing to open, so we offer to delete the
	// account too. Caches stay alive until that prompt is done: this page is still mounted behind it.
	const isLastWorkspace = workspaces?.length === 1 && workspaces[0].id === workspaceId
	const preview = useWorkspaceDeletionPreview(workspaceId, open)
	const deleteWorkspace = useDeleteWorkspace(workspaceId, { deferCleanup: isLastWorkspace })
	const [confirmName, setConfirmName] = useState('')
	const [step, setStep] = useState<'confirm' | 'no-workspaces-left'>('confirm')
	const [accountOpen, setAccountOpen] = useState(false)

	const canDelete = preview.data?.can_delete === true
	const nameMatches = confirmName === workspaceName

	const handleOpenChange = (next: boolean) => {
		if (deleteWorkspace.isPending) return
		if (step === 'no-workspaces-left') {
			if (!next) finishWithoutAccountDeletion()
			return
		}
		if (!next) {
			setConfirmName('')
			deleteWorkspace.reset()
		}
		onOpenChange(next)
	}

	const finishWithoutAccountDeletion = () => {
		removeDeletedWorkspaceQueries(queryClient, workspaceId)
		setStep('confirm')
		setAccountOpen(false)
		onOpenChange(false)
		// Lands on the index route, which has no workspace to open (see report).
		navigate({ to: '/' })
	}

	const handleDelete = (e?: React.FormEvent) => {
		e?.preventDefault()
		if (!canWrite || !canDelete || !nameMatches || deleteWorkspace.isPending) return
		// The delete runs on in the background: hide the dialog now and report through a toast.
		const toastId = `delete-workspace-${workspaceId}`
		toast.loading(t('access.deleteWorkspace.deleting', { name: workspaceName }), { id: toastId })
		deleteWorkspace.mutate(confirmName, {
			onSuccess: () => {
				toast.success(t('access.deleteWorkspace.deleted', { name: workspaceName }), { id: toastId })
				if (isLastWorkspace) {
					setStep('no-workspaces-left')
					return
				}
				// The index route lands on the last-opened remaining workspace.
				navigate({ to: '/' })
			},
			onError: () => {
				// Bring the dialog back so the error shows next to the confirm field.
				toast.error(t('access.deleteWorkspace.notDeleted', { name: workspaceName }), {
					id: toastId,
				})
			},
		})
	}

	const hidden = deleteWorkspace.isPending

	if (accountOpen) {
		return (
			<DeleteAccountDialog
				open
				onOpenChange={(next) => {
					if (!next) finishWithoutAccountDeletion()
				}}
			/>
		)
	}

	if (step === 'no-workspaces-left') {
		return (
			<Dialog open={open} onOpenChange={handleOpenChange}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('access.deleteWorkspace.noneLeft')}</DialogTitle>
						<DialogDescription>{t('access.deleteWorkspace.noneLeftDescription')}</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="outline" onClick={finishWithoutAccountDeletion}>
							{t('access.deleteWorkspace.notNow')}
						</Button>
						<Button variant="destructive" onClick={() => setAccountOpen(true)}>
							{t('access.deleteWorkspace.deleteAccount')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		)
	}

	return (
		<Dialog open={open && !hidden} onOpenChange={handleOpenChange}>
			<DialogContent>
				<form onSubmit={handleDelete} className="contents">
					<DialogHeader>
						<DialogTitle>{t('access.deleteWorkspace.title', { name: workspaceName })}</DialogTitle>
						<DialogDescription>{t('access.deleteWorkspace.description')}</DialogDescription>
					</DialogHeader>

					{isLastWorkspace && (
						<p className="text-sm text-muted-foreground">
							{t('access.deleteWorkspace.onlyWorkspace')}
						</p>
					)}

					{preview.isLoading && (
						<div className="flex justify-center py-4">
							<Spinner />
						</div>
					)}
					{preview.isError && <FormError error={t('access.deleteWorkspace.checkFailed')} />}

					{preview.data && (
						<div className="space-y-3">
							{preview.data.other_members > 0 && (
								<p className="text-sm text-muted-foreground">
									{t('access.deleteWorkspace.otherMembers', {
										count: preview.data.other_members,
									})}
								</p>
							)}
							{preview.data.blockers.length > 0 && (
								<ul className="space-y-1 rounded-md border border-border bg-card p-3 text-sm">
									{preview.data.blockers.map((blocker) => (
										<li key={blocker.code} className="text-error">
											{blocker.message}
										</li>
									))}
								</ul>
							)}
							{canDelete && (
								<div>
									<Label htmlFor="delete-workspace-confirm" className="mb-1">
										<Trans
											t={t}
											i18nKey="access.deleteWorkspace.typeToConfirm"
											values={{ name: workspaceName }}
											components={{ name: <span className="font-mono font-semibold" /> }}
										/>
									</Label>
									<Input
										id="delete-workspace-confirm"
										value={confirmName}
										onChange={(e) => setConfirmName(e.target.value)}
										autoComplete="off"
									/>
								</div>
							)}
						</div>
					)}

					<FormError error={deleteWorkspace.isError ? deleteWorkspace.error.message : undefined} />

					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => handleOpenChange(false)}
							disabled={deleteWorkspace.isPending}
						>
							{t('shared:action.cancel')}
						</Button>
						<Button
							type="submit"
							variant="destructive"
							disabled={!canWrite || !canDelete || !nameMatches || deleteWorkspace.isPending}
						>
							{deleteWorkspace.isPending
								? t('access.deleteWorkspace.deletingShort')
								: t('access.deleteWorkspace.delete')}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
}
