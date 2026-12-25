import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { trackEvent } from '@/lib/analytics'
import { type ActorWithKey, ApiError, api } from '@/lib/api'
import { setApiKey, setStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { PILL_BUTTON } from '@/lib/pill-button'
import {
	firstTouchFromPosthog,
	identifyForWorkspace,
	signupSourceFrom,
	utmSourceProps,
} from '@/lib/posthog'
import { welcomeLandingPath } from '@/lib/welcome-landing'
import { buildSignupCaptureKnowledge } from '@maskin/shared'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'

export const Route = createFileRoute('/link-sign-in')({
	validateSearch: (search: Record<string, unknown>) => ({
		// Left out when absent, so clearing it from the address leaves no empty "?token=" behind.
		token: typeof search.token === 'string' && search.token ? search.token : undefined,
	}),
	head: () => ({
		meta: [
			{ title: 'Signing you in — Maskin' },
			// Nothing on this page should hand the URL, and so the token, to another site.
			{ name: 'referrer', content: 'no-referrer' },
		],
	}),
	component: LinkSignInPage,
})

// The email links to /link-sign-in?token=…. The token is the only credential on the page: it is kept
// in state, dropped from the address bar right after load, and only ever sent to the verify call.
// The link is used from this page by a script call, never by loading the address, so a mail
// scanner that only fetches the page does not use it up.

type Stage = 'checking' | 'details' | 'invalid' | 'failed'

function isSignedIn(result: ActorWithKey | { status: 'needs_details' }): result is ActorWithKey {
	return 'api_key' in result
}

function LinkSignInPage() {
	const { token: urlToken } = Route.useSearch()
	const [token] = useState(urlToken ?? '')
	const navigate = useNavigate()
	const [stage, setStage] = useState<Stage>(token ? 'checking' : 'invalid')
	const [name, setName] = useState('')
	const [organization, setOrganization] = useState('')
	const [role, setRole] = useState('')
	const [error, setError] = useState('')
	const [loading, setLoading] = useState(false)

	useEffect(() => {
		if (urlToken) {
			void navigate({ to: '/link-sign-in', search: { token: undefined }, replace: true })
		}
	}, [urlToken, navigate])

	// Strict mode runs effects twice in development; the link may be used once.
	const startedRef = useRef(false)

	const finish = async (result: ActorWithKey, details?: { organization: string; role: string }) => {
		setApiKey(result.api_key)
		setStoredActor({ id: result.id, name: result.name, type: result.type, email: result.email })
		const workspaceId = result.workspace_id
		// A new account made through this page: same capture, events and landing as the sign-up form.
		if (details && workspaceId) {
			try {
				const payload = buildSignupCaptureKnowledge({
					name: result.name,
					organization: details.organization,
					role: details.role,
				})
				await api.objects.create(workspaceId, {
					...payload,
					metadata: { ...payload.metadata, welcome_in_chat: true },
				})
			} catch (err) {
				console.error('[maskin] failed to write signup capture knowledge', err)
			}
			trackEvent('signup_form_submitted', {
				user_id: result.id,
				completed: true,
				...utmSourceProps(),
			})
			await identifyForWorkspace(result.id, false, {
				name: result.name,
				email: result.email ?? '',
				signupSource: signupSourceFrom(
					window.location.search,
					document.referrer,
					window.location.hostname,
					firstTouchFromPosthog(),
				),
			})
			trackEvent('signup_completed', {
				user_id: result.id,
				workspace_id: workspaceId,
				...utmSourceProps(),
			})
			const usage = await api.billing.usage(workspaceId).catch(() => null)
			window.location.assign(
				usage?.trial_state === 'awaiting_card'
					? `/start-trial/${workspaceId}`
					: await welcomeLandingPath(workspaceId),
			)
			return
		}
		window.location.assign('/')
	}

	const verify = async (extra?: { name: string }) => {
		try {
			const result = await api.auth.verifySignInLink({ token, card_step: true, ...extra })
			if (!isSignedIn(result)) {
				setStage('details')
				return
			}
			await finish(
				result,
				extra ? { organization: organization.trim(), role: role.trim() } : undefined,
			)
		} catch (err) {
			setStage(err instanceof ApiError && err.status === 400 ? 'invalid' : 'failed')
			if (err instanceof ApiError && err.status === 400) setError(err.message)
		}
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once for the token the page loaded with
	useEffect(() => {
		if (!token || startedRef.current) return
		startedRef.current = true
		void verify()
	}, [token])

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (!name.trim()) return setError('Name is required')
		if (!organization.trim()) return setError('Organization is required')
		if (!role.trim()) return setError('Role is required')
		setLoading(true)
		await verify({ name: name.trim() })
		setLoading(false)
	}

	return (
		<div className="flex min-h-screen items-center justify-center px-4">
			<div className="w-full max-w-sm space-y-6">
				{stage === 'checking' && (
					<p className="text-center text-sm text-muted-foreground">Signing you in...</p>
				)}

				{stage === 'details' && (
					<>
						<div className="text-center">
							<h1 className="text-2xl font-semibold tracking-tight">One last step</h1>
							<p className="mt-1 text-sm text-muted-foreground">
								Tell us who you are and we'll set up your workspace.
							</p>
						</div>
						<form onSubmit={handleSubmit} className="space-y-4">
							<div>
								<Label htmlFor="link-name" className="mb-1 text-muted-foreground">
									Name
								</Label>
								<Input
									id="link-name"
									autoComplete="name"
									value={name}
									onChange={(e) => {
										setName(e.target.value)
										setError('')
									}}
									placeholder="Your name"
									autoFocus
								/>
							</div>
							<div>
								<Label htmlFor="link-organization" className="mb-1 text-muted-foreground">
									Organization
								</Label>
								<Input
									id="link-organization"
									autoComplete="organization"
									value={organization}
									onChange={(e) => {
										setOrganization(e.target.value)
										setError('')
									}}
									placeholder="Company name"
								/>
							</div>
							<div>
								<Label htmlFor="link-role" className="mb-1 text-muted-foreground">
									Role
								</Label>
								<Input
									id="link-role"
									autoComplete="organization-title"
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
							{error && <p className="text-xs text-error">{error}</p>}
							<Button type="submit" disabled={loading} className={cn(PILL_BUTTON, 'w-full')}>
								{loading ? 'Creating...' : 'Create account'}
							</Button>
						</form>
					</>
				)}

				{stage === 'invalid' && (
					<div className="space-y-2 text-center">
						<h1 className="text-[26px] font-bold tracking-tight">This link didn't work</h1>
						<p className="text-sm text-muted-foreground">
							{error || 'This sign-in link is invalid, has been used or has expired.'} Ask for a new
							one.
						</p>
					</div>
				)}

				{stage === 'failed' && (
					<p className="text-center text-sm text-muted-foreground">
						Something went wrong. Try the link again in a few minutes.
					</p>
				)}

				{(stage === 'invalid' || stage === 'failed') && (
					<p className="text-center text-xs text-muted-foreground">
						<Link to="/login" search={{}} className="text-primary hover:text-primary-hover">
							Back to sign in
						</Link>
					</p>
				)}
			</div>
		</div>
	)
}
