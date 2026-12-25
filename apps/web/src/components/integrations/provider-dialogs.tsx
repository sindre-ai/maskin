import { EmptyState } from '@/components/shared/empty-state'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useCanWrite } from '@/hooks/use-can-write'
import {
	useCompleteIntegration,
	useConnectDeepdots,
	useConnectIntegration,
	useConnectMeta,
	useConnectWordPress,
	useDeleteOAuthApp,
	useLinkGithubInstallation,
	useLinkableGithubInstallations,
	useOAuthApp,
	useSaveOAuthApp,
} from '@/hooks/use-integrations'
import type { ProviderInfo } from '@/lib/api'
import { Check, Copy, Plus } from 'lucide-react'
import { useState } from 'react'

export function ApiKeyDialog({
	workspaceId,
	provider,
	apiKey,
	onApiKeyChange,
	onClose,
	returnTo,
}: {
	workspaceId: string
	provider: ProviderInfo | null
	apiKey: string
	onApiKeyChange: (value: string) => void
	onClose: () => void
	/** Where to land once the key is saved; absent means stay on the current page. */
	returnTo?: string
}) {
	const connect = useConnectIntegration(workspaceId)
	const canWrite = useCanWrite()
	const [projectId, setProjectId] = useState('')
	const takesProject = provider?.name === 'posthog'
	const projectIdInvalid =
		takesProject && projectId.trim() !== '' && !/^\d{1,12}$/.test(projectId.trim())

	const open = !!provider
	const handleConnect = () => {
		if (!provider || !canWrite || projectIdInvalid) return
		connect.mutate(
			{
				provider: provider.name,
				apiKey,
				projectId: takesProject && projectId.trim() ? projectId.trim() : undefined,
				returnTo,
			},
			{
				onSuccess: () => {
					setProjectId('')
					onClose()
				},
			},
		)
	}

	return (
		<Dialog open={open} onOpenChange={(next) => !next && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Connect {provider?.displayName}</DialogTitle>
					<DialogDescription>
						Enter your {provider?.displayName} API key to store it for this workspace only.
					</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-4"
					onSubmit={(e) => {
						e.preventDefault()
						if (apiKey.trim() && !connect.isPending) handleConnect()
					}}
				>
					<div className="space-y-2">
						<Label htmlFor="provider-api-key">API key</Label>
						<Input
							id="provider-api-key"
							type="password"
							value={apiKey}
							onChange={(e) => onApiKeyChange(e.target.value)}
							placeholder="Paste your API key"
						/>
					</div>
					{takesProject && (
						<div className="space-y-2">
							<Label htmlFor="provider-project-id">Project id (optional)</Label>
							<Input
								id="provider-project-id"
								inputMode="numeric"
								value={projectId}
								onChange={(e) => setProjectId(e.target.value)}
								placeholder="For example 12345"
								aria-invalid={projectIdInvalid}
							/>
							<p className="text-xs text-muted-foreground">
								{projectIdInvalid
									? 'The project id is a number, like 12345.'
									: 'Agents start in this project. Leave it empty to use the one PostHog picks. You can find the number in the PostHog address after /project/.'}
							</p>
						</div>
					)}
					<div className="flex justify-end gap-2">
						<Button
							type="button"
							variant="ghost"
							onClick={() => {
								setProjectId('')
								onClose()
							}}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={!apiKey.trim() || connect.isPending || !canWrite || projectIdInvalid}
						>
							Connect
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	)
}

// Deepdots signs in with an email and password, so the form takes both. Maskin signs in once
// and refuses a wrong password on the spot, so what is stored always worked.
export function DeepdotsConnectDialog({
	workspaceId,
	open,
	onClose,
}: {
	workspaceId: string
	open: boolean
	onClose: () => void
}) {
	const connect = useConnectDeepdots(workspaceId)
	const canWrite = useCanWrite()
	const [email, setEmail] = useState('')
	const [password, setPassword] = useState('')

	const close = () => {
		setEmail('')
		setPassword('')
		connect.reset()
		onClose()
	}
	const handleConnect = () => {
		if (!canWrite) return
		connect.mutate({ email: email.trim(), password }, { onSuccess: close })
	}

	return (
		<Dialog open={open} onOpenChange={(next) => !next && close()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Connect Deepdots</DialogTitle>
					<DialogDescription>
						Enter the Deepdots email and password. Maskin signs in now to check them and keeps the
						sign-in alive. We suggest a Deepdots user made only for Maskin, with read rights.
					</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-3"
					onSubmit={(e) => {
						e.preventDefault()
						if (email.trim() && password) handleConnect()
					}}
				>
					<div className="space-y-2">
						<Label htmlFor="deepdots-email">Email</Label>
						<Input
							id="deepdots-email"
							type="email"
							autoComplete="off"
							value={email}
							onChange={(e) => setEmail(e.target.value)}
							placeholder="name@company.com"
						/>
					</div>
					<div className="space-y-2">
						<Label htmlFor="deepdots-password">Password</Label>
						<Input
							id="deepdots-password"
							type="password"
							autoComplete="new-password"
							value={password}
							onChange={(e) => setPassword(e.target.value)}
						/>
					</div>
					{connect.isError && (
						<p role="alert" className="text-sm text-destructive">
							{connect.error.message}
						</p>
					)}
					<div className="flex justify-end gap-2">
						<Button type="button" variant="ghost" onClick={close}>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={!email.trim() || !password || connect.isPending || !canWrite}
						>
							{connect.isPending ? 'Checking…' : 'Connect'}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	)
}

// Meta connects from the app id and secret of the Meta app we own and two system user tokens (one
// for posting and messages, one admin token used only to manage people and assets). Maskin asks
// Meta about both tokens on the spot and refuses a wrong one. Once saved, the dialog shows the
// callback address and verify token to paste into the Meta app, so customer messages come in.
export function MetaConnectDialog({
	workspaceId,
	open,
	onClose,
}: {
	workspaceId: string
	open: boolean
	onClose: () => void
}) {
	const connect = useConnectMeta(workspaceId)
	const canWrite = useCanWrite()
	const [appId, setAppId] = useState('')
	const [appSecret, setAppSecret] = useState('')
	const [systemToken, setSystemToken] = useState('')
	const [adminToken, setAdminToken] = useState('')
	const [copied, setCopied] = useState<'url' | 'token' | null>(null)

	const close = () => {
		setAppId('')
		setAppSecret('')
		setSystemToken('')
		setAdminToken('')
		setCopied(null)
		connect.reset()
		onClose()
	}
	const ready = appId.trim() && appSecret.trim() && systemToken.trim() && adminToken.trim()
	const handleConnect = () => {
		if (!canWrite || !ready) return
		connect.mutate({
			app_id: appId.trim(),
			app_secret: appSecret.trim(),
			system_token: systemToken.trim(),
			admin_token: adminToken.trim(),
		})
	}
	const copy = async (which: 'url' | 'token', value: string) => {
		await navigator.clipboard.writeText(value)
		setCopied(which)
		setTimeout(() => setCopied(null), 1500)
	}
	const done = connect.isSuccess ? connect.data : null

	return (
		<Dialog open={open} onOpenChange={(next) => !next && close()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Connect Meta</DialogTitle>
					<DialogDescription>
						{done
							? 'Meta is connected. In the Meta app, open Webhooks and paste the callback address and verify token below, then subscribe to messages and comments.'
							: 'Enter the app id and secret of our Meta app, and two system user tokens: one for posting and messages, one admin token that is only used to manage people and assets. Maskin checks both with Meta before saving.'}
					</DialogDescription>
				</DialogHeader>
				{done ? (
					<div className="space-y-3">
						<div className="space-y-2">
							<Label htmlFor="meta-callback">Callback address</Label>
							<div className="flex gap-2">
								<Input id="meta-callback" readOnly value={done.webhook_url ?? ''} />
								<Button
									type="button"
									variant="outline"
									onClick={() => copy('url', done.webhook_url ?? '')}
								>
									{copied === 'url' ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
								</Button>
							</div>
						</div>
						<div className="space-y-2">
							<Label htmlFor="meta-verify">Verify token</Label>
							<div className="flex gap-2">
								<Input id="meta-verify" readOnly value={done.verify_token ?? ''} />
								<Button
									type="button"
									variant="outline"
									onClick={() => copy('token', done.verify_token ?? '')}
								>
									{copied === 'token' ? (
										<Check className="h-4 w-4" />
									) : (
										<Copy className="h-4 w-4" />
									)}
								</Button>
							</div>
						</div>
						{done.tokens?.map((t) => (
							<p key={t.kind} className="text-sm text-muted-foreground">
								{t.kind === 'system' ? 'System user token' : 'Admin system user token'}:{' '}
								{t.days_left === null ? 'does not expire' : `expires in ${t.days_left} days`}.
								Maskin warns 14 days before.
							</p>
						))}
						<div className="flex justify-end">
							<Button type="button" onClick={close}>
								Done
							</Button>
						</div>
					</div>
				) : (
					<form
						className="space-y-3"
						onSubmit={(e) => {
							e.preventDefault()
							handleConnect()
						}}
					>
						<div className="space-y-2">
							<Label htmlFor="meta-app-id">App id</Label>
							<Input
								id="meta-app-id"
								autoComplete="off"
								value={appId}
								onChange={(e) => setAppId(e.target.value)}
							/>
						</div>
						<div className="space-y-2">
							<Label htmlFor="meta-app-secret">App secret</Label>
							<Input
								id="meta-app-secret"
								type="password"
								autoComplete="new-password"
								value={appSecret}
								onChange={(e) => setAppSecret(e.target.value)}
							/>
						</div>
						<div className="space-y-2">
							<Label htmlFor="meta-system-token">System user token</Label>
							<Input
								id="meta-system-token"
								type="password"
								autoComplete="new-password"
								value={systemToken}
								onChange={(e) => setSystemToken(e.target.value)}
							/>
						</div>
						<div className="space-y-2">
							<Label htmlFor="meta-admin-token">Admin system user token</Label>
							<Input
								id="meta-admin-token"
								type="password"
								autoComplete="new-password"
								value={adminToken}
								onChange={(e) => setAdminToken(e.target.value)}
							/>
						</div>
						{connect.isError && (
							<p role="alert" className="text-sm text-destructive">
								{connect.error.message}
							</p>
						)}
						<div className="flex justify-end gap-2">
							<Button type="button" variant="ghost" onClick={close}>
								Cancel
							</Button>
							<Button type="submit" disabled={!ready || connect.isPending || !canWrite}>
								{connect.isPending ? 'Checking…' : 'Connect'}
							</Button>
						</div>
					</form>
				)}
			</DialogContent>
		</Dialog>
	)
}

// A self-hosted WordPress site signs in with the site address, a username and an application
// password (WordPress 5.6 or newer, https). Maskin checks the site and the sign-in on the spot and
// refuses a wrong one, so what is stored always worked. New posts and pages are always drafts.
export function WordPressConnectDialog({
	workspaceId,
	open,
	onClose,
}: {
	workspaceId: string
	open: boolean
	onClose: () => void
}) {
	const connect = useConnectWordPress(workspaceId)
	const canWrite = useCanWrite()
	const [siteUrl, setSiteUrl] = useState('')
	const [username, setUsername] = useState('')
	const [password, setPassword] = useState('')

	const close = () => {
		setSiteUrl('')
		setUsername('')
		setPassword('')
		connect.reset()
		onClose()
	}
	const ready = siteUrl.trim() && username.trim() && password
	const handleConnect = () => {
		if (!canWrite || !ready) return
		connect.mutate(
			{ site_url: siteUrl.trim(), username: username.trim(), application_password: password },
			{ onSuccess: close },
		)
	}

	return (
		<Dialog open={open} onOpenChange={(next) => !next && close()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Connect a WordPress site</DialogTitle>
					<DialogDescription>
						For a site you host yourself. Create an application password under Users, Profile in
						WordPress, and paste it here with the username. The site must be reachable over https.
						Some hosts and security plugins block the REST address or application passwords. New
						posts and pages agents write are always drafts. We suggest a user made only for Maskin,
						for example an Editor.
					</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-3"
					onSubmit={(e) => {
						e.preventDefault()
						handleConnect()
					}}
				>
					<div className="space-y-2">
						<Label htmlFor="wordpress-site">Site address</Label>
						<Input
							id="wordpress-site"
							type="url"
							autoComplete="off"
							value={siteUrl}
							onChange={(e) => setSiteUrl(e.target.value)}
							placeholder="https://www.example.com"
						/>
					</div>
					<div className="space-y-2">
						<Label htmlFor="wordpress-username">Username</Label>
						<Input
							id="wordpress-username"
							autoComplete="off"
							value={username}
							onChange={(e) => setUsername(e.target.value)}
						/>
					</div>
					<div className="space-y-2">
						<Label htmlFor="wordpress-password">Application password</Label>
						<Input
							id="wordpress-password"
							type="password"
							autoComplete="new-password"
							value={password}
							onChange={(e) => setPassword(e.target.value)}
							placeholder="abcd efgh ijkl mnop qrst uvwx"
						/>
					</div>
					{connect.isError && (
						<p role="alert" className="text-sm text-destructive">
							{connect.error.message}
						</p>
					)}
					<div className="flex justify-end gap-2">
						<Button type="button" variant="ghost" onClick={close}>
							Cancel
						</Button>
						<Button type="submit" disabled={!ready || connect.isPending || !canWrite}>
							{connect.isPending ? 'Checking…' : 'Connect'}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	)
}

/**
 * The paste form for a tool whose vendor lets only the customer's own admin create the sign-in
 * app (Salesforce). The app id and secret go to the server once; the secret is never shown again,
 * so a replace asks for the whole pair. Saving a first app carries straight on to the sign-in.
 */
export function OwnAppDialog({
	workspaceId,
	provider,
	open,
	onClose,
	returnTo,
	connected,
}: {
	workspaceId: string
	provider: ProviderInfo
	open: boolean
	onClose: () => void
	returnTo?: string
	/** The tool is already signed in: saving replaces the app and does not start a new sign-in. */
	connected: boolean
}) {
	const { data: app } = useOAuthApp(workspaceId, provider.name, { enabled: open })
	const save = useSaveOAuthApp(workspaceId, provider.name)
	const remove = useDeleteOAuthApp(workspaceId, provider.name)
	const connect = useConnectIntegration(workspaceId)
	const canWrite = useCanWrite()
	const [confirmingRemove, setConfirmingRemove] = useState(false)
	const [clientId, setClientId] = useState('')
	const [clientSecret, setClientSecret] = useState('')
	const [value, setValue] = useState('')
	const [copied, setCopied] = useState(false)
	// A public client has no secret. A tool at a per-customer address has one more box.
	const needsSecret = !provider.customerAppPublic
	const valueField = provider.customerValue
	const valueToSend = value.trim() || app?.value || ''
	const ready =
		!!clientId.trim() && (!needsSecret || !!clientSecret) && (!valueField || !!valueToSend)
	const replacing = !!app?.configured
	const pending = save.isPending || connect.isPending

	const close = () => {
		setClientId('')
		setClientSecret('')
		setValue('')
		setConfirmingRemove(false)
		save.reset()
		remove.reset()
		connect.reset()
		onClose()
	}
	const handleRemove = () => {
		if (!canWrite) return
		remove.mutate(undefined, {
			onSuccess: close,
			onError: () => setConfirmingRemove(false),
		})
	}
	const handleSave = () => {
		if (!canWrite || !ready) return
		save.mutate(
			{
				clientId: clientId.trim(),
				...(needsSecret && { clientSecret }),
				...(valueField && { value: valueToSend }),
			},
			{
				onSuccess: () => {
					if (connected) {
						close()
						return
					}
					setClientSecret('')
					connect.mutate({ provider: provider.name, returnTo })
				},
			},
		)
	}
	const handleCopy = () => {
		if (!app?.callbackUrl) return
		navigator.clipboard.writeText(app.callbackUrl)
		setCopied(true)
		setTimeout(() => setCopied(false), 2000)
	}
	const error = save.isError
		? save.error
		: remove.isError
			? remove.error
			: connect.isError
				? connect.error
				: null

	return (
		<Dialog open={open} onOpenChange={(next) => !next && close()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{replacing
							? `Change the ${provider.displayName} app`
							: `Connect ${provider.displayName}`}
					</DialogTitle>
					<DialogDescription>
						{provider.displayName} lets only your own admin create the app that signs in. Create it
						in your {provider.displayName} account, then paste its id
						{needsSecret ? ' and secret' : ''} here.
						{needsSecret ? ' The secret is stored encrypted and is never shown again.' : ''}
						{replacing && connected
							? ' If you change to a different app, reconnect afterwards.'
							: ''}
					</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-3"
					onSubmit={(e) => {
						e.preventDefault()
						handleSave()
					}}
				>
					{app?.callbackUrl && (
						<div className="space-y-2">
							<Label htmlFor="own-app-callback">Callback URL to give the app</Label>
							<div className="flex items-center gap-2">
								<Input id="own-app-callback" readOnly value={app.callbackUrl} />
								<Button
									type="button"
									variant="secondary"
									size="sm"
									className="shrink-0"
									onClick={handleCopy}
									aria-label="Copy callback URL"
								>
									{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
								</Button>
							</div>
						</div>
					)}
					<div className="space-y-2">
						<Label htmlFor="own-app-id">App ID</Label>
						<Input
							id="own-app-id"
							autoComplete="off"
							value={clientId}
							onChange={(e) => setClientId(e.target.value)}
							placeholder={app?.clientId ?? 'Consumer key'}
						/>
					</div>
					{needsSecret && (
						<div className="space-y-2">
							<Label htmlFor="own-app-secret">App secret</Label>
							<Input
								id="own-app-secret"
								type="password"
								autoComplete="new-password"
								value={clientSecret}
								onChange={(e) => setClientSecret(e.target.value)}
								placeholder={replacing ? 'Paste the secret again to replace it' : 'Consumer secret'}
							/>
						</div>
					)}
					{valueField && (
						<div className="space-y-2">
							<Label htmlFor="own-app-value">{valueField.label}</Label>
							<Input
								id="own-app-value"
								autoComplete="off"
								value={value}
								onChange={(e) => setValue(e.target.value)}
								placeholder={app?.value ?? valueField.placeholder}
							/>
							{valueField.help && <p className="text-xs text-text-secondary">{valueField.help}</p>}
						</div>
					)}
					{error && (
						<p role="alert" className="text-sm text-destructive">
							{error.message}
						</p>
					)}
					{confirmingRemove ? (
						<div className="space-y-3 rounded-md border p-3">
							<p className="text-sm">
								Remove the saved {provider.displayName} app? Its id and secret are deleted, and you
								will paste them again to connect.
							</p>
							<div className="flex justify-end gap-2">
								<Button
									type="button"
									variant="ghost"
									onClick={() => setConfirmingRemove(false)}
									disabled={remove.isPending}
								>
									Keep
								</Button>
								<Button
									type="button"
									variant="destructive"
									onClick={handleRemove}
									disabled={remove.isPending || !canWrite}
								>
									{remove.isPending ? 'Removing…' : 'Remove app'}
								</Button>
							</div>
						</div>
					) : (
						<div className="flex justify-end gap-2">
							{replacing && (
								<Button
									type="button"
									variant="ghost"
									className="mr-auto text-destructive"
									onClick={() => {
										remove.reset()
										setConfirmingRemove(true)
									}}
									disabled={pending || !canWrite}
								>
									Remove
								</Button>
							)}
							<Button type="button" variant="ghost" onClick={close}>
								Cancel
							</Button>
							<Button type="submit" disabled={!ready || pending || !canWrite}>
								{pending ? 'Saving…' : connected || replacing ? 'Save' : 'Save and connect'}
							</Button>
						</div>
					)}
				</form>
			</DialogContent>
		</Dialog>
	)
}

// Skjald connects from the Skjald app: its "Connect with Maskin" opens the page that picks a
// workspace (routes/connect.skjald.tsx) and hands the app its webhook URL and secret. Maskin cannot
// start that flow itself (the app holds the PKCE verifier), so the dialog says where to tap. The
// URL-and-secret steps stay behind "Set up manually" for anything that is not the app.
const SKJALD_APP_STEPS = [
	'Open Skjald and go to Settings → Send to.',
	'Tap Connect with Maskin.',
	'Sign in if asked, pick this workspace and press Connect. There is nothing to copy or paste.',
]

const SKJALD_SETUP_STEPS = [
	'In Skjald, go to Settings → Webhooks → Add Webhook and paste the URL below.',
	'Subscribe to the transcription.completed event.',
	'Set payload mode to "Full content" so the transcript is included.',
	'Copy the secret Skjald generates and paste it below to finish connecting.',
]

export function SkjaldConnectDialog({
	workspaceId,
	open,
	onClose,
}: {
	workspaceId: string
	open: boolean
	onClose: () => void
}) {
	const connect = useConnectIntegration(workspaceId)
	const complete = useCompleteIntegration(workspaceId)
	const canWrite = useCanWrite()
	const [step, setStep] = useState<'app' | 1 | 2>('app')
	const [manual, setManual] = useState<{ webhookUrl: string; integrationId: string } | null>(null)
	const [secret, setSecret] = useState('')
	const [copied, setCopied] = useState(false)

	const handleClose = () => {
		onClose()
		setStep('app')
		setManual(null)
		setSecret('')
		setCopied(false)
	}

	// The manual path is the only one that creates a row up front, so it is only started on request.
	const handleManual = () => {
		if (!canWrite) return
		connect.mutate(
			{ provider: 'skjald' },
			{
				onSuccess: (data) => {
					if (data.webhook_url && data.integration_id) {
						setManual({ webhookUrl: data.webhook_url, integrationId: data.integration_id })
						setStep(1)
					}
				},
			},
		)
	}

	const handleCopy = () => {
		if (!manual) return
		navigator.clipboard.writeText(manual.webhookUrl)
		setCopied(true)
		setTimeout(() => setCopied(false), 2000)
	}

	const handleComplete = () => {
		if (!manual || !canWrite) return
		complete.mutate(
			{ id: manual.integrationId, secret },
			{
				onSuccess: handleClose,
			},
		)
	}

	return (
		<Dialog open={open} onOpenChange={(next) => !next && handleClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Connect Skjald</DialogTitle>
					<DialogDescription>
						{step === 'app'
							? 'Skjald connects from its own app.'
							: step === 1
								? 'Set up a webhook in Skjald pointing at this URL.'
								: 'Paste the secret Skjald generated to finish connecting.'}
					</DialogDescription>
				</DialogHeader>
				{step === 'app' ? (
					<div className="space-y-3">
						<ol className="list-decimal list-inside space-y-1.5 text-sm text-muted-foreground">
							{SKJALD_APP_STEPS.map((instruction) => (
								<li key={instruction}>{instruction}</li>
							))}
						</ol>
						<div className="flex justify-end gap-2">
							<Button
								variant="ghost"
								onClick={handleManual}
								disabled={connect.isPending || !canWrite}
							>
								Set up manually
							</Button>
							<Button onClick={handleClose}>Done</Button>
						</div>
					</div>
				) : step === 1 ? (
					<div className="space-y-3">
						<div className="space-y-2">
							<Label>Webhook URL</Label>
							<div className="flex gap-2">
								<div className="flex-1 min-w-0 rounded-md border border-border bg-bg-surface px-3 py-2 font-mono text-xs break-all select-all">
									{manual?.webhookUrl}
								</div>
								<Button variant="secondary" size="sm" className="shrink-0" onClick={handleCopy}>
									{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
								</Button>
							</div>
						</div>
						<ol className="list-decimal list-inside space-y-1.5 text-xs text-muted-foreground">
							{SKJALD_SETUP_STEPS.map((instruction) => (
								<li key={instruction}>{instruction}</li>
							))}
						</ol>
						<div className="flex justify-end gap-2">
							<Button variant="ghost" onClick={handleClose}>
								Cancel
							</Button>
							<Button onClick={() => setStep(2)}>Next</Button>
						</div>
					</div>
				) : (
					<form
						className="space-y-3"
						onSubmit={(e) => {
							e.preventDefault()
							if (secret.trim() && !complete.isPending) handleComplete()
						}}
					>
						<div className="space-y-2">
							<Label htmlFor="skjald-secret">Webhook secret</Label>
							<Input
								id="skjald-secret"
								type="password"
								value={secret}
								onChange={(e) => setSecret(e.target.value)}
								placeholder="Paste the secret from Skjald"
							/>
						</div>
						<div className="flex justify-end gap-2">
							<Button type="button" variant="ghost" onClick={() => setStep(1)}>
								Back
							</Button>
							<Button type="submit" disabled={!secret.trim() || complete.isPending || !canWrite}>
								Connect
							</Button>
						</div>
					</form>
				)}
			</DialogContent>
		</Dialog>
	)
}

/** GitHub only lists orgs that already have the Maskin App, so an org without it
 *  can never show up in either picker. This sends the user to the App's install
 *  page; the callback then binds the new installation to this workspace. */
export function InstallGithubOrgButton({
	workspaceId,
	returnTo,
}: {
	workspaceId: string
	returnTo?: string
}) {
	const connect = useConnectIntegration(workspaceId)
	const canWrite = useCanWrite()
	return (
		<ViewerTooltip className="flex w-full md:flex-1">
			<Button
				variant="outline"
				size="sm"
				className="w-full md:flex-1"
				onClick={() => connect.mutate({ provider: 'github', installNewOrg: true, returnTo })}
				disabled={connect.isPending || !canWrite}
			>
				<Plus className="h-3.5 w-3.5 mr-1" />
				Install on another organization
			</Button>
		</ViewerTooltip>
	)
}

export function InstallGithubOrgSection({
	workspaceId,
	returnTo,
}: {
	workspaceId: string
	returnTo?: string
}) {
	return (
		<div className="space-y-2 border-t border-border pt-3">
			<p className="text-xs text-muted-foreground">
				Don&apos;t see your organization? Install the Maskin GitHub App on it first. You&apos;ll
				come back with it connected.
			</p>
			<InstallGithubOrgButton workspaceId={workspaceId} returnTo={returnTo} />
		</div>
	)
}

/** Bind a GitHub App installation the actor already reaches from one of their
 *  other workspaces. GitHub refuses to re-run its install flow for an org that
 *  already has the App, so this is the only path to a second workspace. */
export function LinkGithubDialog({
	workspaceId,
	open,
	onClose,
	returnTo,
}: {
	workspaceId: string
	open: boolean
	onClose: () => void
	/** Where "install on another organization" should land afterwards. */
	returnTo?: string
}) {
	const { data, isLoading } = useLinkableGithubInstallations(workspaceId)
	const link = useLinkGithubInstallation(workspaceId)
	const canWrite = useCanWrite()
	const options = (data ?? []).filter((installation) => !installation.alreadyLinked)

	return (
		<Dialog open={open} onOpenChange={(next) => !next && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Add an existing GitHub organization</DialogTitle>
					<DialogDescription>
						These organizations already have the Maskin GitHub App installed from another of your
						workspaces. Adding one here reuses that installation — nothing changes on GitHub.
					</DialogDescription>
				</DialogHeader>
				{isLoading ? (
					<ListSkeleton />
				) : options.length === 0 ? (
					<EmptyState
						title="Nothing to add"
						description="Every organization you've connected is already in this workspace"
					/>
				) : (
					<div className="space-y-2">
						{options.map((installation) => (
							<div
								key={installation.installationId}
								className="flex items-center gap-3 rounded-md border border-border bg-bg-surface p-3"
							>
								<div className="min-w-0 flex-1">
									<p className="truncate text-sm font-medium text-foreground">
										{installation.ownerLogin ?? `Installation ${installation.installationId}`}
									</p>
									<p className="truncate text-xs text-muted-foreground">
										Installation {installation.installationId}
									</p>
								</div>
								<Button
									size="sm"
									className="shrink-0"
									onClick={() =>
										link.mutate(installation.installationId, {
											onSuccess: () => {
												if (options.length === 1) onClose()
											},
										})
									}
									disabled={link.isPending || !canWrite}
								>
									Add
								</Button>
							</div>
						))}
					</div>
				)}
				<InstallGithubOrgSection workspaceId={workspaceId} returnTo={returnTo} />
				<div className="flex justify-end">
					<Button variant="ghost" onClick={onClose}>
						Done
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	)
}
