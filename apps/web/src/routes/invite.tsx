import { FormError } from '@/components/shared/form-error'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { ApiError, type InvitePreview, api } from '@/lib/api'
import { clearAuth, getApiKey, getStoredActor, setApiKey, setStoredActor } from '@/lib/auth'
import { useQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

export const Route = createFileRoute('/invite')({
	validateSearch: (search: Record<string, unknown>) => ({
		token: typeof search.token === 'string' ? search.token : '',
	}),
	head: () => ({ meta: [{ title: 'Accept your invite — Maskin' }] }),
	component: InvitePage,
})

// The invite email links to /invite?token=…; the token is the only credential
// on the page, so it is never rendered, logged or sent anywhere but the two
// /api/invites calls below.

type Outcome = 'idle' | 'joined' | 'full'

function InviteShell({ children }: { children: React.ReactNode }) {
	return (
		<div className="flex min-h-screen items-center justify-center px-4">
			<div className="w-full max-w-sm space-y-6">{children}</div>
		</div>
	)
}

function InviteHeading({ title, children }: { title: string; children?: React.ReactNode }) {
	return (
		<div className="text-center">
			<h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
			{children && <p className="mt-1 text-sm text-muted-foreground">{children}</p>}
		</div>
	)
}

// Hard navigation, as signup does: the stored key just changed, so drop every
// cached query (workspace list, flags) rather than reconcile them.
function enterWorkspace(workspaceId: string) {
	window.location.assign(`/${workspaceId}`)
}

function InvitePage() {
	const { t } = useTranslation('leftovers')
	const { token } = Route.useSearch()
	const preview = useQuery({
		queryKey: ['invites', 'preview', token],
		queryFn: () => api.invites.preview(token),
		enabled: token.length > 0,
		retry: false,
	})
	// Bumped after sign-out so the signed-in checks below re-read storage.
	const [, setAuthVersion] = useState(0)
	const [outcome, setOutcome] = useState<Outcome>('idle')

	if (token.length > 0 && preview.isLoading) {
		return (
			<InviteShell>
				<output className="flex flex-col items-center gap-3 py-8">
					<Spinner />
					<p className="text-sm text-muted-foreground">{t('entry.invite.loading')}</p>
				</output>
			</InviteShell>
		)
	}

	if (!preview.data) {
		const rateLimited = preview.error instanceof ApiError && preview.error.status === 429
		return (
			<InviteShell>
				<InviteHeading
					title={rateLimited ? t('entry.invite.rateLimitedTitle') : t('entry.invite.expiredTitle')}
				>
					{rateLimited ? t('entry.invite.rateLimited') : t('entry.invite.expired')}
				</InviteHeading>
			</InviteShell>
		)
	}

	const invite = preview.data

	if (outcome === 'joined') {
		return (
			<InviteShell>
				<output className="flex flex-col items-center gap-3">
					<InviteHeading title={t('entry.invite.joinedTitle')}>
						{t('entry.invite.joined', { workspace: invite.workspaceName })}
					</InviteHeading>
					<Spinner />
				</output>
			</InviteShell>
		)
	}

	if (outcome === 'full') {
		return (
			<InviteShell>
				<InviteHeading title={t('entry.invite.fullTitle', { workspace: invite.workspaceName })}>
					{t('entry.invite.full', { inviter: invite.inviterName })}
				</InviteHeading>
			</InviteShell>
		)
	}

	const apiKey = getApiKey()
	const actor = getStoredActor()
	const onJoined = (workspaceId: string) => {
		setOutcome('joined')
		enterWorkspace(workspaceId)
	}

	if (apiKey && actor) {
		const matches = (actor.email ?? '').toLowerCase() === invite.inviteEmail.toLowerCase()
		return (
			<AuthenticatedAccept
				token={token}
				invite={invite}
				actorEmail={actor.email ?? actor.name}
				matches={matches}
				onJoined={onJoined}
				onFull={() => setOutcome('full')}
				onSignedOut={() => setAuthVersion((v) => v + 1)}
			/>
		)
	}

	return (
		<SignedOutAccept
			token={token}
			invite={invite}
			onJoined={onJoined}
			onFull={() => setOutcome('full')}
		/>
	)
}

// Sub-branches 3 (signed in, email matches) and 4 (signed in, email differs).
function AuthenticatedAccept({
	token,
	invite,
	actorEmail,
	matches,
	onJoined,
	onFull,
	onSignedOut,
}: {
	token: string
	invite: InvitePreview
	actorEmail: string
	matches: boolean
	onJoined: (workspaceId: string) => void
	onFull: () => void
	onSignedOut: () => void
}) {
	const { t } = useTranslation('leftovers')
	const [error, setError] = useState('')
	const [loading, setLoading] = useState(false)

	const handleAccept = async () => {
		setLoading(true)
		setError('')
		try {
			const result = await api.invites.accept(token)
			onJoined(result.workspaceId)
		} catch (err) {
			if (err instanceof ApiError && err.status === 403 && err.code === 'SEAT_CAP_EXCEEDED') {
				onFull()
			} else if (err instanceof ApiError && err.status === 401) {
				// The stored key is stale. Drop it so the page falls back to the
				// signed-out branches instead of looping on the same 401.
				clearAuth()
				onSignedOut()
			} else {
				setError(err instanceof Error ? err.message : t('entry.invite.acceptFailed'))
			}
		} finally {
			setLoading(false)
		}
	}

	const handleSignOut = () => {
		clearAuth()
		onSignedOut()
	}

	return (
		<InviteShell>
			{matches ? (
				<InviteHeading title={t('entry.invite.joinTitle', { workspace: invite.workspaceName })}>
					<Trans
						i18nKey="entry.invite.invitedSignedInAs"
						ns="leftovers"
						values={{ inviter: invite.inviterName, email: actorEmail }}
						components={{ email: <span className="font-medium text-foreground" /> }}
					/>
				</InviteHeading>
			) : (
				<>
					<InviteHeading title={t('entry.invite.differentTitle')}>
						{t('entry.invite.invitedTo', {
							inviter: invite.inviterName,
							workspace: invite.workspaceName,
						})}
					</InviteHeading>
					<dl className="space-y-3 rounded-lg border border-border p-4 text-sm">
						<div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
							<dt className="text-muted-foreground">{t('entry.invite.inviteFor')}</dt>
							<dd className="min-w-0 break-all font-medium">{invite.inviteEmail}</dd>
						</div>
						<div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
							<dt className="text-muted-foreground">{t('entry.invite.signedInAs')}</dt>
							<dd className="min-w-0 break-all font-medium">{actorEmail}</dd>
						</div>
					</dl>
				</>
			)}
			{error && <FormError error={error} className="text-center" />}
			<div className="space-y-2">
				<Button
					type="button"
					className="h-auto w-full whitespace-normal py-2"
					onClick={handleAccept}
					disabled={loading}
				>
					<span className="break-all">
						{loading
							? t('entry.invite.joining')
							: matches
								? t('entry.invite.accept')
								: t('entry.invite.acceptAs', { email: actorEmail })}
					</span>
				</Button>
				{matches ? (
					<Button
						type="button"
						variant="ghost"
						className="w-full"
						onClick={() => window.location.assign('/')}
						disabled={loading}
					>
						{t('entry.invite.decline')}
					</Button>
				) : (
					<>
						<Button
							type="button"
							variant="outline"
							className="h-auto w-full whitespace-normal py-2"
							onClick={handleSignOut}
							disabled={loading}
						>
							<span className="break-all">
								{t('entry.invite.signOutToUse', { email: invite.inviteEmail })}
							</span>
						</Button>
						<p className="text-center text-xs text-muted-foreground">
							{t('entry.invite.signOutNote')}
						</p>
					</>
				)}
			</div>
		</InviteShell>
	)
}

// Sub-branch 1 (no account: create one) and 2 (has an account: sign in). The
// preview can't say which applies without leaking whether an account exists,
// so sign-up is the default and a 409 from accept flips to sign-in.
function SignedOutAccept({
	token,
	invite,
	onJoined,
	onFull,
}: {
	token: string
	invite: InvitePreview
	onJoined: (workspaceId: string) => void
	onFull: () => void
}) {
	const { t } = useTranslation('leftovers')
	const [mode, setMode] = useState<'signup' | 'signin'>('signup')
	const [notice, setNotice] = useState('')
	const [name, setName] = useState('')
	const [password, setPassword] = useState('')
	const [error, setError] = useState('')
	const [loading, setLoading] = useState(false)

	const switchMode = (next: 'signup' | 'signin', message = '') => {
		setMode(next)
		setNotice(message)
		setError('')
		setPassword('')
	}

	const handleError = (err: unknown) => {
		if (err instanceof ApiError && err.status === 403 && err.code === 'SEAT_CAP_EXCEEDED') {
			onFull()
		} else if (err instanceof ApiError && err.status === 409 && mode === 'signup') {
			switchMode('signin', t('entry.invite.haveAccount'))
		} else {
			setError(err instanceof Error ? err.message : t('entry.invite.error'))
		}
	}

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (password.length < 8) {
			setError(t('entry.invite.passwordShort'))
			return
		}
		setLoading(true)
		setError('')
		try {
			if (mode === 'signup') {
				const trimmedName = name.trim()
				const result = await api.invites.accept(token, {
					email: invite.inviteEmail,
					password,
					...(trimmedName ? { name: trimmedName } : {}),
				})
				if ('actor' in result) {
					setApiKey(result.actor.api_key)
					setStoredActor({
						id: result.actor.id,
						name: result.actor.name,
						type: result.actor.type,
						email: result.actor.email,
					})
				}
				onJoined(result.workspaceId)
			} else {
				const actor = await api.auth.login({ email: invite.inviteEmail, password })
				setApiKey(actor.api_key)
				setStoredActor({ id: actor.id, name: actor.name, type: actor.type, email: actor.email })
				try {
					const result = await api.invites.accept(token)
					onJoined(result.workspaceId)
				} catch (err) {
					// Signed in, but the accept itself failed: the Authorization
					// header now carries the key, so a retry needs no re-login.
					handleError(err)
				}
			}
		} catch (err) {
			handleError(err)
		} finally {
			setLoading(false)
		}
	}

	const signup = mode === 'signup'

	return (
		<InviteShell>
			<InviteHeading
				title={
					signup
						? t('entry.invite.signupTitle', { workspace: invite.workspaceName })
						: t('entry.invite.signinTitle')
				}
			>
				{signup
					? t('entry.invite.invited', { inviter: invite.inviterName })
					: t('entry.invite.invitedTo', {
							inviter: invite.inviterName,
							workspace: invite.workspaceName,
						})}
			</InviteHeading>
			<form onSubmit={handleSubmit} className="space-y-4">
				{notice && <p className="text-sm text-muted-foreground">{notice}</p>}
				<div>
					<Label htmlFor="invite-accept-email" className="mb-1 text-muted-foreground">
						{t('entry.invite.email')}
					</Label>
					<Input id="invite-accept-email" type="email" value={invite.inviteEmail} disabled />
					{signup && (
						<p className="mt-1 text-xs text-muted-foreground">{t('entry.invite.tiedToAddress')}</p>
					)}
				</div>
				{signup && (
					<div>
						<Label htmlFor="invite-accept-name" className="mb-1 text-muted-foreground">
							{t('entry.invite.name')}
						</Label>
						<Input
							id="invite-accept-name"
							type="text"
							value={name}
							onChange={(e) => setName(e.target.value)}
							placeholder="Ada Lovelace"
							autoFocus
						/>
					</div>
				)}
				<div>
					<Label htmlFor="invite-accept-password" className="mb-1 text-muted-foreground">
						{t('entry.invite.password')}
					</Label>
					<Input
						id="invite-accept-password"
						type="password"
						value={password}
						onChange={(e) => {
							setPassword(e.target.value)
							setError('')
						}}
						placeholder={
							signup
								? t('entry.invite.newPasswordPlaceholder')
								: t('entry.invite.passwordPlaceholder')
						}
						autoFocus={!signup}
					/>
				</div>
				{error && <FormError error={error} />}
				<Button type="submit" disabled={loading} className="w-full">
					{loading
						? signup
							? t('entry.invite.creating')
							: t('entry.invite.signingIn')
						: signup
							? t('entry.invite.createAndJoin')
							: t('entry.invite.signInAndJoin')}
				</Button>
			</form>
			<p className="text-center text-xs text-muted-foreground">
				{signup ? t('entry.invite.haveAccountQ') : t('entry.invite.noAccountQ')}{' '}
				<button
					type="button"
					className="text-primary hover:text-primary-hover"
					onClick={() => switchMode(signup ? 'signin' : 'signup')}
				>
					{signup ? t('entry.invite.signInInstead') : t('entry.invite.createOne')}
				</button>
			</p>
		</InviteShell>
	)
}
