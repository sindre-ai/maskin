import { FormError } from '@/components/shared/form-error'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { useCreateWorkspace } from '@/hooks/use-workspaces'
import { ApiError } from '@/lib/api'
import i18n from '@/lib/i18n'
import { workspaceAwaitsCard } from '@/lib/welcome-landing'
import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

/**
 * The cap rejection is a plan limit, not a fault: a trial actor may own exactly
 * one workspace (OWNERSHIP_CAPS in @maskin/shared), so "try again" is the one
 * thing that cannot work. Surface the server's own sentence for it and point at
 * the plan; keep the generic retry line for everything else.
 */
export function createErrorMessage(error: unknown): string | undefined {
	if (!error) return undefined
	if (error instanceof ApiError && error.code === 'OWNERSHIP_CAP_EXCEEDED') {
		return i18n.t('entry.newWorkspace.capReached', { ns: 'leftovers', message: error.message })
	}
	return i18n.t('entry.newWorkspace.failed', { ns: 'leftovers' })
}

/**
 * "New workspace" from the sidebar's workspace menu (mockup line 62).
 *
 * A name is all the API needs — the create route seeds the default agent crew
 * and the owner membership itself — so the dialog asks for exactly that and
 * then drops the caller into the new workspace.
 */
export function NewWorkspaceDialog({
	open,
	onOpenChange,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
}) {
	const { t } = useTranslation('leftovers')
	const [name, setName] = useState('')
	const navigate = useNavigate()
	const createMutation = useCreateWorkspace()
	const trimmed = name.trim()
	const error = createMutation.error

	function handleOpenChange(next: boolean) {
		if (!next) {
			setName('')
			createMutation.reset()
		}
		onOpenChange(next)
	}

	function handleSubmit(e: React.FormEvent) {
		e.preventDefault()
		if (!trimmed || createMutation.isPending) return
		createMutation.mutate(
			{ name: trimmed },
			{
				onSuccess: (workspace) => {
					handleOpenChange(false)
					if (workspaceAwaitsCard(workspace)) {
						navigate({ to: '/start-trial/$workspaceId', params: { workspaceId: workspace.id } })
						return
					}
					navigate({ to: '/$workspaceId', params: { workspaceId: workspace.id } })
				},
			},
		)
	}

	return (
		<ResponsiveDialog open={open} onOpenChange={handleOpenChange}>
			<ResponsiveDialogContent className="sm:max-w-md">
				<form onSubmit={handleSubmit}>
					<ResponsiveDialogHeader>
						<ResponsiveDialogTitle>{t('entry.newWorkspace.title')}</ResponsiveDialogTitle>
						<ResponsiveDialogDescription>
							{t('entry.newWorkspace.description')}
						</ResponsiveDialogDescription>
					</ResponsiveDialogHeader>
					<div className="mt-4 grid gap-2">
						<Label htmlFor="new-workspace-name">{t('entry.newWorkspace.name')}</Label>
						<Input
							id="new-workspace-name"
							value={name}
							onChange={(e) => setName(e.target.value)}
							placeholder={t('entry.newWorkspace.placeholder')}
							className="max-md:h-11"
							autoFocus
						/>
						<FormError error={createErrorMessage(error)} />
					</div>
					<ResponsiveDialogFooter className="mt-5">
						<Button
							type="button"
							variant="ghost"
							size="lg"
							className="md:h-10 md:px-4"
							onClick={() => handleOpenChange(false)}
						>
							{t('entry.newWorkspace.cancel')}
						</Button>
						<Button
							type="submit"
							size="lg"
							className="md:h-10 md:px-4"
							disabled={!trimmed || createMutation.isPending}
						>
							{createMutation.isPending
								? t('entry.newWorkspace.creating')
								: t('entry.newWorkspace.create')}
						</Button>
					</ResponsiveDialogFooter>
				</form>
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}
