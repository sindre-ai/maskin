import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Spinner } from '@/components/ui/spinner'
import { useForkInstalledLoop } from '@/hooks/use-installed-loops'
import { useTranslation } from 'react-i18next'

interface ForkDialogProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	workspaceId: string
	installedLoopId: string
	loopName: string
	installedVersion: string
	pendingVersion?: string | null
}

export function ForkDialog({
	open,
	onOpenChange,
	workspaceId,
	installedLoopId,
	loopName,
	installedVersion,
	pendingVersion,
}: ForkDialogProps) {
	const { t } = useTranslation('agents')
	const fork = useForkInstalledLoop(workspaceId)
	const isForking = fork.isPending
	const hasPending = Boolean(pendingVersion && pendingVersion !== installedVersion)

	const body = hasPending
		? t('flow.fork.bodyPending', {
				name: loopName,
				version: installedVersion,
				pending: pendingVersion,
			})
		: t('flow.fork.body', { name: loopName, version: installedVersion })

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t('flow.fork.title')}</DialogTitle>
					<DialogDescription>{body}</DialogDescription>
				</DialogHeader>
				<p className="text-sm text-muted-foreground">{t('flow.fork.irreversible')}</p>
				<DialogFooter className="gap-2">
					<Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isForking}>
						{t('shared:action.cancel')}
					</Button>
					<Button
						onClick={() =>
							fork.mutate({ installedLoopId }, { onSuccess: () => onOpenChange(false) })
						}
						disabled={isForking}
					>
						{isForking ? (
							<>
								<Spinner className="h-3 w-3" />
								{t('flow.fork.forking')}
							</>
						) : (
							t('flow.fork.fork')
						)}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
