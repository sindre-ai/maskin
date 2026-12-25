import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useAddPasskey, usePasskeys, useRemovePasskey } from '@/hooks/use-passkeys'
import { ApiError } from '@/lib/api'
import { cn } from '@/lib/cn'
import { isPasskeyAlreadyOnDevice, isPasskeyCancelled } from '@/lib/passkey-client'
import { toast } from 'sonner'

function formatDay(iso: string): string {
	return new Date(iso).toLocaleDateString(undefined, {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
	})
}

/**
 * Your passkeys, in the profile under the account facts. The caller shows it only when passkeys
 * are switched on (flag passkey-sign-in) and the browser supports them.
 */
export function PasskeysSection() {
	const { data: passkeys, isLoading } = usePasskeys(true)
	const add = useAddPasskey()
	const remove = useRemovePasskey()

	function handleAdd() {
		add.mutate(undefined, {
			onSuccess: () => toast.success('Passkey added'),
			onError: (err) => {
				if (isPasskeyCancelled(err)) return
				if (isPasskeyAlreadyOnDevice(err)) {
					toast.error('This device already has a passkey for your account')
					return
				}
				toast.error(err instanceof ApiError ? err.message : 'Could not add the passkey')
			},
		})
	}

	function handleRemove(id: string) {
		remove.mutate(id, {
			onSuccess: () => toast.success('Passkey removed'),
			onError: (err) =>
				toast.error(err instanceof ApiError ? err.message : 'Could not remove the passkey'),
		})
	}

	return (
		<div className="mt-3 border-t border-border pt-3.5">
			<div className="flex items-center justify-between gap-3">
				<div className="min-w-0">
					<p className="text-[13px] font-medium leading-tight">Passkeys</p>
					<p className="mt-0.5 text-xs text-muted-foreground">
						Sign in with your fingerprint, face or device lock, no password.
					</p>
				</div>
				<Button variant="ghost" onClick={handleAdd} disabled={add.isPending}>
					{add.isPending ? 'Adding...' : 'Add a passkey'}
				</Button>
			</div>
			{isLoading ? (
				<div className="flex justify-center py-3">
					<Spinner />
				</div>
			) : (
				<ul className="mt-2 flex flex-col">
					{(passkeys ?? []).map((p, i) => (
						<li
							key={p.id}
							className={cn('flex items-center gap-3 py-2.5', i > 0 && 'border-t border-border')}
						>
							<span className="min-w-0 flex-1">
								<span className="block truncate text-[13px] text-secondary-foreground">
									{p.label ?? 'Passkey'}
								</span>
								<span className="block text-xs text-muted-foreground">
									Added {formatDay(p.created_at)}
									{p.last_used_at ? `, last used ${formatDay(p.last_used_at)}` : ''}
								</span>
							</span>
							<Button
								variant="ghost"
								onClick={() => handleRemove(p.id)}
								disabled={remove.isPending}
								aria-label={`Remove passkey ${p.label ?? ''}`.trim()}
							>
								Remove
							</Button>
						</li>
					))}
				</ul>
			)}
		</div>
	)
}
