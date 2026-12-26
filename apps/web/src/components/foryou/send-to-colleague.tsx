import { toInviteError } from '@/components/settings/invite-member-dialog'
import { FormError } from '@/components/shared/form-error'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useCanWrite } from '@/hooks/use-can-write'
import { useCreateResultInvite } from '@/hooks/use-invites'
import { isValidInviteEmail } from '@/lib/invite-format'
import { PILL_BUTTON } from '@/lib/pill-button'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'

// Said before anything is sent, in the same words as the card and the chat (the server writes
// those, see services/first-routine-result.ts). The live invite has no per-result share, so a
// viewer who joins sees the whole workspace. The owner is told that first.
export const SEND_TO_COLLEAGUE_WARNING =
	'They join as a viewer and see the whole workspace, not only this result.'

/**
 * Send this to a colleague: one email address and one button. It sends the email invite as a
 * viewer (never member or admin: the endpoint takes no role) and names the chat that holds the
 * result, so the colleague can open it after they join.
 */
export function SendToColleague({
	workspaceId,
	workspaceName,
	conversationId,
}: {
	workspaceId: string
	workspaceName: string
	conversationId: string
}) {
	const canWrite = useCanWrite()
	const send = useCreateResultInvite(workspaceId)
	const [email, setEmail] = useState('')
	const [touched, setTouched] = useState(false)
	const [error, setError] = useState<ReturnType<typeof toInviteError> | null>(null)
	const [sentTo, setSentTo] = useState<string | null>(null)

	const trimmed = email.trim()
	const emailInvalid = touched && trimmed.length > 0 && !isValidInviteEmail(trimmed)

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (!canWrite) return
		if (!isValidInviteEmail(trimmed)) {
			setTouched(true)
			return
		}
		setError(null)
		try {
			const result = await send.mutateAsync({ email: trimmed, conversationId })
			setSentTo(result.invite.email)
		} catch (err) {
			setError(toInviteError(err, trimmed))
		}
	}

	if (sentTo) {
		return (
			<div className="flex flex-col gap-4" data-testid="send-to-colleague-sent">
				<p className="text-[15px] text-foreground">
					We emailed <span className="font-semibold">{sentTo}</span>. When they open the link and
					join, the result is the first thing they see.
				</p>
				<div>
					<Button asChild variant="outline" className={PILL_BUTTON}>
						<Link to="/$workspaceId/chats/$conversationId" params={{ workspaceId, conversationId }}>
							Back to the result
						</Link>
					</Button>
				</div>
			</div>
		)
	}

	return (
		<form onSubmit={handleSubmit} className="flex flex-col gap-4" noValidate>
			<p className="text-[15px] text-foreground">
				We email your colleague an invite to <span className="font-semibold">{workspaceName}</span>.
			</p>
			<p
				className="rounded-xl border border-border bg-muted px-4 py-3 text-[14px] text-foreground"
				data-testid="send-to-colleague-warning"
			>
				{SEND_TO_COLLEAGUE_WARNING} They can read but not change anything.
			</p>
			<div>
				<Label htmlFor="colleague-email" className="mb-1 text-[13px] font-semibold text-foreground">
					Their email address
				</Label>
				<Input
					id="colleague-email"
					type="email"
					value={email}
					onChange={(e) => {
						setEmail(e.target.value)
						setError(null)
					}}
					onBlur={() => setTouched(true)}
					placeholder="colleague@company.com"
					autoComplete="off"
					autoFocus
					disabled={send.isPending}
					aria-invalid={emailInvalid || undefined}
					aria-describedby={emailInvalid ? 'colleague-email-error' : undefined}
				/>
				{emailInvalid && (
					<div id="colleague-email-error">
						<FormError error="Enter a valid email address." />
					</div>
				)}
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
							>
								Upgrade to add more.
							</Link>
						</p>
					)}
				</div>
			)}
			<div>
				<Button
					type="submit"
					className={PILL_BUTTON}
					disabled={!isValidInviteEmail(trimmed) || send.isPending || !canWrite}
				>
					{send.isPending ? 'Sending…' : 'Send this to a colleague'}
				</Button>
			</div>
		</form>
	)
}
