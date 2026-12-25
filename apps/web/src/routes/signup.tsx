import { EmailLinkSignIn } from '@/components/auth/email-link-sign-in'
import { SocialSignInButtons } from '@/components/auth/social-sign-in-buttons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useAuth } from '@/hooks/use-auth'
import { usePasskeysAvailable } from '@/hooks/use-passkeys'
import { trackEvent } from '@/lib/analytics'
import { api } from '@/lib/api'
import { createPasskeyForSignUp, isPasskeyCancelled } from '@/lib/passkey-client'
import {
	firstTouchFromPosthog,
	identifyForWorkspace,
	signupSourceFrom,
	utmSourceProps,
} from '@/lib/posthog'
import { safeInternalPath } from '@/lib/safe-redirect'
import { welcomeLandingPath } from '@/lib/welcome-landing'
import { buildSignupCaptureKnowledge } from '@maskin/shared'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'

export const Route = createFileRoute('/signup')({
	// Where to go after signing up, when a page sent the person here. Same value and check as /login.
	validateSearch: (search: Record<string, unknown>): { redirect?: string } => {
		// An explicit undefined, not a missing key: the router merges this result over the raw URL
		// search, so an unsafe value left out of the result would come back through the merge.
		const redirect = safeInternalPath(search.redirect)
		return { redirect: redirect ?? undefined }
	},
	head: () => ({
		meta: [
			{ title: 'Sign up for Maskin — Open-source AI-native workspace' },
			{
				name: 'description',
				content:
					'Create your free Maskin workspace. Open-source, MCP-native workspace where humans and agents ship bets together.',
			},
		],
	}),
	component: SignupPage,
})

function SignupPage() {
	const { signup } = useAuth()
	const { redirect } = Route.useSearch()
	const [name, setName] = useState('')
	const [organization, setOrganization] = useState('')
	const [role, setRole] = useState('')
	const [email, setEmail] = useState('')
	const [password, setPassword] = useState('')
	const [confirmPassword, setConfirmPassword] = useState('')
	const [error, setError] = useState('')
	const [loading, setLoading] = useState(false)
	// Flag passkey-sign-in: the one read on this page. Off, the page is as it was.
	const passkeysOn = usePasskeysAvailable()

	// Wide screens keep the cursor on Name. On a phone it stays off, so the keyboard does not
	// open on load and hide the other fields.
	const nameRef = useRef<HTMLInputElement>(null)
	useEffect(() => {
		if (window.matchMedia('(min-width: 768px)').matches) nameRef.current?.focus()
	}, [])

	const startedRef = useRef(false)
	useEffect(() => {
		if (startedRef.current) return
		startedRef.current = true
		trackEvent('signup_form_started', { ...utmSourceProps() })
	}, [])

	useEffect(() => {
		const url = new URL(window.location.href)
		const pendingPrompt = url.searchParams.get('pending_prompt')
		const anonId = url.searchParams.get('anon_id')
		if (!pendingPrompt && !anonId) return

		try {
			if (pendingPrompt) {
				console.info('[maskin] imported pending prompt from URL', {
					promptChars: pendingPrompt.length,
				})
				localStorage.setItem('maskin_pending_prompt', pendingPrompt)
			}
			if (anonId) {
				localStorage.setItem('maskin_anon_id', anonId)
			}
		} catch (err) {
			console.error('[maskin] failed to import landing params from URL', err)
		}

		url.searchParams.delete('pending_prompt')
		url.searchParams.delete('anon_id')
		window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
	}, [])

	const handleSubmit = async (e: React.SyntheticEvent, withPasskey = false) => {
		e.preventDefault()
		const trimmedName = name.trim()
		const trimmedOrg = organization.trim()
		const trimmedRole = role.trim()
		if (!trimmedName) {
			setError('Name is required')
			return
		}
		if (!trimmedOrg) {
			setError('Organization is required')
			return
		}
		if (!trimmedRole) {
			setError('Role is required')
			return
		}
		if (!email.trim()) {
			setError('Email is required')
			return
		}
		if (!withPasskey && password.length < 8) {
			setError('Password must be at least 8 characters')
			return
		}
		if (!withPasskey && password !== confirmPassword) {
			setError('Passwords do not match')
			return
		}
		setLoading(true)
		try {
			const anonId = localStorage.getItem('maskin_anon_id')
			// With a passkey the device makes it first, and the server hands back a one-time ticket
			// that stands in for the password.
			const passkeyTicket = withPasskey
				? await createPasskeyForSignUp({ email: email.trim(), name: trimmedName })
				: undefined
			const result = await signup({
				type: 'human',
				name: trimmedName,
				email: email.trim(),
				...(passkeyTicket ? { passkey_ticket: passkeyTicket } : { password }),
				card_step: true,
			})
			const actorId = result?.id
			const workspaceId = result?.workspace_id
			if (workspaceId) {
				try {
					const payload = buildSignupCaptureKnowledge({
						name: trimmedName,
						organization: trimmedOrg,
						role: trimmedRole,
					})
					// The welcome is shown on New Chat for web sign-ups, so the server
					// should not also put it on For You. Other clients leave this out.
					await api.objects.create(workspaceId, {
						...payload,
						metadata: { ...payload.metadata, welcome_in_chat: true },
					})
					console.info('[maskin] wrote signup capture knowledge', {
						workspaceId,
						actorId,
					})
				} catch (err) {
					console.error('[maskin] failed to write signup capture knowledge', err)
				}
			} else {
				console.warn('[maskin] no workspace_id returned from signup; skipping capture write')
			}
			if (!actorId) {
				console.error(
					'[maskin] signup succeeded but returned no actor id; skipping submitted event',
				)
			} else {
				trackEvent('signup_form_submitted', {
					user_id: actorId,
					completed: true,
					...utmSourceProps(),
				})
				// Identify before signup_completed so the signup lands on the person
				// the rest of the funnel reads from. A new account has the default
				// privacy settings, so it is identified in the clear.
				await identifyForWorkspace(actorId, false, {
					name: trimmedName,
					email: email.trim(),
					signupSource: signupSourceFrom(
						window.location.search,
						document.referrer,
						window.location.hostname,
						firstTouchFromPosthog(),
					),
				})
				trackEvent('signup_completed', {
					user_id: actorId,
					workspace_id: workspaceId,
					...utmSourceProps(),
				})
			}
			if (anonId) {
				api.landingEvents
					.emit([{ name: 'signup_complete', anonId, props: { fromGuest: true } }])
					.catch(() => console.error('[maskin] failed to emit signup_complete'))
			}
			// A return path (the Claude consent page) wins and is followed with a full
			// navigation, as login does, so the target's query string survives. Otherwise land in
			// the chat the Chief of Staff opened with its welcome. Without a workspace id there is
			// nowhere to point, so fall back to the index; if the chat could not be opened, New
			// Chat still has the Chief of Staff to talk to.
			if (redirect) {
				window.location.assign(redirect)
				return
			}
			let landing = '/'
			if (workspaceId) {
				// A workspace made through the card step waits for a card before anything runs,
				// so the card step opens instead of the welcome chat. The server decides (flag),
				// we only ask.
				const usage = await api.billing.usage(workspaceId).catch(() => null)
				landing =
					usage?.trial_state === 'awaiting_card'
						? `/start-trial/${workspaceId}`
						: await welcomeLandingPath(workspaceId)
			}
			window.location.assign(landing)
		} catch (err) {
			// Closing the device prompt is a choice, not a failure.
			if (!isPasskeyCancelled(err)) setError(err instanceof Error ? err.message : 'Signup failed')
		} finally {
			setLoading(false)
		}
	}

	return (
		<div className="flex min-h-screen items-center justify-center px-4">
			<div className="w-full max-w-sm space-y-6">
				<div className="text-center">
					<h1 className="text-2xl font-semibold tracking-tight">Create account</h1>
					<p className="mt-1 text-sm text-muted-foreground">Set up your workspace</p>
				</div>

				<SocialSignInButtons redirect={redirect} />

				<form onSubmit={handleSubmit} className="space-y-4">
					<div>
						<Label htmlFor="signup-name" className="mb-1 text-muted-foreground">
							Name
						</Label>
						<Input
							id="signup-name"
							autoComplete="name"
							ref={nameRef}
							type="text"
							value={name}
							onChange={(e) => {
								setName(e.target.value)
								setError('')
							}}
							placeholder="Your name"
						/>
					</div>

					<div>
						<Label htmlFor="signup-organization" className="mb-1 text-muted-foreground">
							Organization
						</Label>
						<Input
							id="signup-organization"
							autoComplete="organization"
							type="text"
							value={organization}
							onChange={(e) => {
								setOrganization(e.target.value)
								setError('')
							}}
							placeholder="Company name"
						/>
					</div>

					<div>
						<Label htmlFor="signup-role" className="mb-1 text-muted-foreground">
							Role
						</Label>
						<Input
							id="signup-role"
							autoComplete="organization-title"
							type="text"
							value={role}
							onChange={(e) => {
								setRole(e.target.value)
								setError('')
							}}
							placeholder="What you do"
						/>
					</div>

					<p className="-mt-2 text-xs text-muted-foreground">
						We use Organization and Role to prepare your first workspace. We may look up you and
						your organization from public sources.
					</p>

					<div>
						<Label htmlFor="signup-email" className="mb-1 text-muted-foreground">
							Email
						</Label>
						<Input
							id="signup-email"
							autoComplete="email"
							type="email"
							value={email}
							onChange={(e) => {
								setEmail(e.target.value)
								setError('')
							}}
							placeholder="you@example.com"
						/>
					</div>

					<div>
						<Label htmlFor="signup-password" className="mb-1 text-muted-foreground">
							Password
						</Label>
						<Input
							id="signup-password"
							autoComplete="new-password"
							type="password"
							value={password}
							onChange={(e) => {
								setPassword(e.target.value)
								setError('')
							}}
							placeholder="At least 8 characters"
						/>
					</div>

					<div>
						<Label htmlFor="signup-confirm-password" className="mb-1 text-muted-foreground">
							Confirm password
						</Label>
						<Input
							id="signup-confirm-password"
							autoComplete="new-password"
							type="password"
							value={confirmPassword}
							onChange={(e) => {
								setConfirmPassword(e.target.value)
								setError('')
							}}
							placeholder="Repeat your password"
						/>
					</div>

					{error && <p className="text-xs text-error">{error}</p>}

					<Button type="submit" disabled={loading} className="w-full">
						{loading ? 'Creating...' : 'Create account'}
					</Button>
					{passkeysOn && (
						<Button
							type="button"
							variant="outline"
							disabled={loading}
							className="w-full"
							onClick={(e) => handleSubmit(e, true)}
						>
							Sign up with a passkey instead
						</Button>
					)}
				</form>

				<EmailLinkSignIn />

				<p className="text-center text-xs text-muted-foreground">
					Already have an account?{' '}
					<Link to="/login" search={{ redirect }} className="text-primary hover:text-primary-hover">
						Sign in
					</Link>
				</p>
			</div>
		</div>
	)
}
