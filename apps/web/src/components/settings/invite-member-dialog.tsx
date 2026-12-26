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
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { useCanWrite } from '@/hooks/use-can-write'
import { useCreateInvite } from '@/hooks/use-invites'
import { ApiError } from '@/lib/api'
import { inviteRoleLabel, isValidInviteEmail } from '@/lib/invite-format'
import { PILL_BUTTON } from '@/lib/pill-button'
import { Link } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { toast } from 'sonner'

// Owner is deliberately absent: ownership moves through transfer-ownership,
// never through an invite.
const INVITE_ROLES = ['member', 'viewer'] as const
type InviteRole = (typeof INVITE_ROLES)[number]

interface InviteError {
	message: string
	// Seat-cap rejections point at billing instead of just reporting the limit.
	upgrade?: boolean
}

/** "about 4 hours" / "about 1 minute" from a Retry-After seconds value, or null when there is none. */
function retryAfterText(seconds: number | undefined, t: TFunction): string | null {
	if (!seconds || seconds <= 0) return null
	const hours = Math.round(seconds / 3600)
	if (hours >= 1) return t('access.invite.about.hours', { count: hours })
	const minutes = Math.max(1, Math.round(seconds / 60))
	return t('access.invite.about.minutes', { count: minutes })
}

function toInviteError(err: unknown, email: string, t: TFunction): InviteError {
	if (err instanceof ApiError) {
		if (err.status === 409) {
			return { message: t('access.invite.alreadyMember', { email }) }
		}
		if (err.status === 429) {
			const wait = retryAfterText(err.retryAfter, t)
			return {
				message: wait ? t('access.invite.limitWait', { wait }) : t('access.invite.limitLater'),
			}
		}
		if (err.status === 403 && err.code === 'SEAT_CAP_EXCEEDED') {
			return { message: t('access.invite.atCapacity'), upgrade: true }
		}
		return { message: err.message }
	}
	return { message: err instanceof Error ? err.message : t('access.invite.failed') }
}

export function InviteMemberDialog({
	open,
	onOpenChange,
	workspaceId,
	workspaceName,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	workspaceId: string
	workspaceName: string
}) {
	const { t } = useTranslation('area')
	const canWrite = useCanWrite()
	const createInvite = useCreateInvite(workspaceId)
	const [email, setEmail] = useState('')
	const [role, setRole] = useState<InviteRole>('member')
	const [touched, setTouched] = useState(false)
	const [error, setError] = useState<InviteError | null>(null)

	const trimmed = email.trim()
	const emailInvalid = touched && trimmed.length > 0 && !isValidInviteEmail(trimmed)

	const reset = () => {
		setEmail('')
		setRole('member')
		setTouched(false)
		setError(null)
	}

	const handleOpenChange = (next: boolean) => {
		if (createInvite.isPending) return
		if (!next) reset()
		onOpenChange(next)
	}

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (!canWrite) return
		if (!isValidInviteEmail(trimmed)) {
			setTouched(true)
			return
		}
		setError(null)
		try {
			const result = await createInvite.mutateAsync({ email: trimmed, role })
			toast.success(t('access.invite.sent', { email: result.invite.email }))
			reset()
			onOpenChange(false)
		} catch (err) {
			setError(toInviteError(err, trimmed, t))
		}
	}

	return (
		<ResponsiveDialog open={open} onOpenChange={handleOpenChange}>
			<ResponsiveDialogContent>
				<ResponsiveDialogHeader>
					<ResponsiveDialogTitle>{t('access.members.invite')}</ResponsiveDialogTitle>
					<ResponsiveDialogDescription>
						<Trans
							t={t}
							i18nKey="access.invite.willJoin"
							values={{ workspace: workspaceName }}
							components={{ name: <span className="font-medium text-foreground" /> }}
						/>
					</ResponsiveDialogDescription>
				</ResponsiveDialogHeader>
				<form onSubmit={handleSubmit} className="space-y-4" noValidate>
					<div>
						<Label
							htmlFor="invite-email"
							className="mb-1 text-[13px] font-semibold text-foreground"
						>
							{t('access.invite.email')}
						</Label>
						<Input
							id="invite-email"
							type="email"
							value={email}
							onChange={(e) => {
								setEmail(e.target.value)
								setError(null)
							}}
							onBlur={() => setTouched(true)}
							placeholder={t('access.invite.emailPlaceholder')}
							autoComplete="off"
							autoFocus
							disabled={createInvite.isPending}
							aria-invalid={emailInvalid || undefined}
							aria-describedby={emailInvalid ? 'invite-email-error' : undefined}
						/>
						{emailInvalid && (
							<div id="invite-email-error">
								<FormError error={t('access.invite.emailInvalid')} />
							</div>
						)}
					</div>
					<div>
						<Label htmlFor="invite-role" className="mb-1 text-[13px] font-semibold text-foreground">
							{t('access.invite.role')}
						</Label>
						<Select
							value={role}
							onValueChange={(value) => setRole(value as InviteRole)}
							disabled={createInvite.isPending}
						>
							<SelectTrigger
								id="invite-role"
								className="w-full"
								aria-label={t('access.invite.roleForNew')}
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{INVITE_ROLES.map((r) => (
									<SelectItem key={r} value={r}>
										{t(`access.inviteRole.${r}`, { defaultValue: inviteRoleLabel(r) })}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<p className="mt-1 text-xs text-muted-foreground">{t('access.invite.roleHelp')}</p>
					</div>
					{error && (
						<div role="alert">
							<FormError error={error.message} />
							{error.upgrade && (
								<p className="mt-1 text-xs text-error">
									<Link
										to="/$workspaceId/settings/billing"
										params={{ workspaceId }}
										className="underline"
										onClick={() => handleOpenChange(false)}
									>
										{t('access.invite.upgrade')}
									</Link>
								</p>
							)}
						</div>
					)}
					<ResponsiveDialogFooter>
						<Button
							type="button"
							variant="ghost"
							className={PILL_BUTTON}
							onClick={() => handleOpenChange(false)}
							disabled={createInvite.isPending}
						>
							{t('shared:action.cancel')}
						</Button>
						<Button
							type="submit"
							className={PILL_BUTTON}
							disabled={!isValidInviteEmail(trimmed) || createInvite.isPending || !canWrite}
						>
							{createInvite.isPending ? t('access.invite.sending') : t('access.invite.send')}
						</Button>
					</ResponsiveDialogFooter>
				</form>
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}
