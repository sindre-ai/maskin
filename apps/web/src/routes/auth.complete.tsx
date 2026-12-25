import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useAuth } from '@/hooks/use-auth'
import { trackEvent } from '@/lib/analytics'
import { type SocialPending, api } from '@/lib/api'
import { identifyForWorkspace, utmSourceProps } from '@/lib/posthog'
import { welcomeLandingPath } from '@/lib/welcome-landing'
import { buildSignupCaptureKnowledge } from '@maskin/shared'
import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'

// Where a provider sign-in (Continue with Google, and the other providers later) ends. The server
// has already parked who the person is in a one-time cookie. A returning person is signed in here
// with no screen of their own. A first-time person answers one short step, organization and role,
// then gets the account and workspace.
export const Route = createFileRoute('/auth/complete')({
	component: AuthCompletePage,
})

// A full navigation, like the other sign-in endings, so the login page starts clean.
function backToLogin(reason: string) {
	window.location.assign(`/login?social_error=${encodeURIComponent(reason)}`)
}

function AuthCompletePage() {
	const { completeSocial } = useAuth()
	const [pending, setPending] = useState<SocialPending | null>(null)
	const [organization, setOrganization] = useState('')
	const [role, setRole] = useState('')
	const [error, setError] = useState('')
	const [loading, setLoading] = useState(false)
	const startedRef = useRef(false)

	useEffect(() => {
		if (startedRef.current) return
		startedRef.current = true
		api.auth
			.socialPending()
			.then(async (found) => {
				if (found.kind === 'signup') {
					setPending(found)
					return
				}
				try {
					await completeSocial({})
					window.location.assign(found.redirect ?? '/')
				} catch {
					backToLogin('failed')
				}
			})
			.catch(() => backToLogin('expired'))
	}, [completeSocial])

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		const trimmedOrg = organization.trim()
		const trimmedRole = role.trim()
		if (!trimmedOrg) {
			setError('Organization is required')
			return
		}
		if (!trimmedRole) {
			setError('Role is required')
			return
		}
		if (!pending) return
		setLoading(true)
		try {
			const result = await completeSocial({
				organization: trimmedOrg,
				role: trimmedRole,
				card_step: true,
			})
			const workspaceId = result.workspace_id
			if (workspaceId) {
				try {
					const payload = buildSignupCaptureKnowledge({
						name: result.name,
						organization: trimmedOrg,
						role: trimmedRole,
					})
					// The welcome is shown on New Chat for web sign-ups, so the server should not also
					// put it on For You.
					await api.objects.create(workspaceId, {
						...payload,
						metadata: { ...payload.metadata, welcome_in_chat: true },
					})
				} catch (err) {
					console.error('[maskin] failed to write signup capture knowledge', err)
				}
			}
			trackEvent('signup_form_submitted', {
				user_id: result.id,
				completed: true,
				method: pending.provider,
				...utmSourceProps(),
			})
			await identifyForWorkspace(result.id, false, { name: result.name, email: result.email })
			trackEvent('signup_completed', {
				user_id: result.id,
				workspace_id: workspaceId,
				method: pending.provider,
				...utmSourceProps(),
			})
			if (pending.redirect) {
				window.location.assign(pending.redirect)
				return
			}
			let landing = '/'
			if (workspaceId) {
				const usage = await api.billing.usage(workspaceId).catch(() => null)
				landing =
					usage?.trial_state === 'awaiting_card'
						? `/start-trial/${workspaceId}`
						: await welcomeLandingPath(workspaceId)
			}
			window.location.assign(landing)
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Sign-up failed')
		} finally {
			setLoading(false)
		}
	}

	if (!pending) {
		return (
			<div className="flex min-h-screen items-center justify-center px-4">
				<p className="text-sm text-muted-foreground">Signing you in...</p>
			</div>
		)
	}

	return (
		<div className="flex min-h-screen items-center justify-center px-4">
			<div className="w-full max-w-sm space-y-6">
				<div className="text-center">
					<h1 className="text-2xl font-semibold tracking-tight">
						{pending.name ? `Welcome, ${pending.name}` : 'Welcome'}
					</h1>
					<p className="mt-1 text-sm text-muted-foreground">
						One more step to set up your workspace
					</p>
				</div>

				<form onSubmit={handleSubmit} className="space-y-4">
					<div>
						<Label htmlFor="complete-organization" className="mb-1 text-muted-foreground">
							Organization
						</Label>
						<Input
							id="complete-organization"
							autoComplete="organization"
							type="text"
							value={organization}
							onChange={(e) => {
								setOrganization(e.target.value)
								setError('')
							}}
							placeholder="Company name"
							autoFocus
						/>
					</div>

					<div>
						<Label htmlFor="complete-role" className="mb-1 text-muted-foreground">
							Role
						</Label>
						<Input
							id="complete-role"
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

					{error && <p className="text-xs text-error">{error}</p>}

					<Button type="submit" disabled={loading} className="w-full">
						{loading ? 'Creating...' : 'Create workspace'}
					</Button>
				</form>
			</div>
		</div>
	)
}
