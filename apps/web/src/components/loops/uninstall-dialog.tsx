import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Spinner } from '@/components/ui/spinner'
import { useUninstallLoop } from '@/hooks/use-installed-loops'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

interface UninstallDialogProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	workspaceId: string
	// Required for loop uninstall; omit when providing onConfirm.
	installedLoopId?: string
	loopName: string
	isLocked: boolean
	// Override the internal loop-uninstall mutation (e.g. for individual items).
	onConfirm?: (keepItems: boolean) => void
	confirmPending?: boolean
	// Called after a loop uninstall succeeds, with the choice made. Lets the flow page leave
	// when the flow itself was deleted along with its parts.
	onRemoved?: (keepItems: boolean) => void
}

export function UninstallDialog({
	open,
	onOpenChange,
	workspaceId,
	installedLoopId,
	loopName,
	isLocked,
	onConfirm,
	confirmPending,
	onRemoved,
}: UninstallDialogProps) {
	const { t } = useTranslation('agents')
	const uninstall = useUninstallLoop(workspaceId)
	const [keepItems, setKeepItems] = useState(false)

	const isPending = onConfirm ? (confirmPending ?? false) : uninstall.isPending

	const handleConfirm = () => {
		if (onConfirm) {
			onConfirm(keepItems)
			return
		}
		if (!installedLoopId) return
		uninstall.mutate(
			{ installedLoopId, keepProvisionedItems: keepItems },
			{
				onSuccess: () => {
					onOpenChange(false)
					onRemoved?.(keepItems)
				},
			},
		)
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t('flow.uninstall.title', { name: loopName })}</DialogTitle>
					<DialogDescription>
						{isLocked ? t('flow.uninstall.descriptionLocked') : t('flow.uninstall.description')}
					</DialogDescription>
				</DialogHeader>

				<RadioGroup
					value={keepItems ? 'keep' : 'remove'}
					onValueChange={(v) => setKeepItems(v === 'keep')}
					className="space-y-3"
				>
					<div className="flex items-start gap-3">
						<RadioGroupItem value="remove" id="remove-all" className="mt-0.5" />
						<Label htmlFor="remove-all" className="cursor-pointer font-normal leading-snug">
							<span className="font-medium">{t('flow.uninstall.removeAll')}</span>
							<br />
							<span className="text-xs text-muted-foreground">
								{t('flow.uninstall.removeAllHint')}
							</span>
						</Label>
					</div>
					<div className="flex items-start gap-3">
						<RadioGroupItem value="keep" id="keep-items" className="mt-0.5" />
						<Label htmlFor="keep-items" className="cursor-pointer font-normal leading-snug">
							<span className="font-medium">{t('flow.uninstall.keep')}</span>
							<br />
							<span className="text-xs text-muted-foreground">
								{isLocked ? t('flow.uninstall.keepHintLocked') : t('flow.uninstall.keepHint')}
							</span>
						</Label>
					</div>
				</RadioGroup>

				<DialogFooter className="gap-2">
					<Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isPending}>
						{t('shared:action.cancel')}
					</Button>
					<Button variant="destructive" onClick={handleConfirm} disabled={isPending}>
						{isPending ? (
							<>
								<Spinner className="h-3 w-3" />
								{t('flow.uninstall.removing')}
							</>
						) : (
							t('flow.uninstall.remove')
						)}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
