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
	useConnectICloud,
	useConnectIntegration,
	useConnectWordPress,
	useDeleteOAuthApp,
	useLinkGithubInstallation,
	useLinkableGithubInstallations,
	useOAuthApp,
	useSaveOAuthApp,
} from '@/hooks/use-integrations'
import {
	type ICloudServiceCheck,
	type ICloudServiceChecks,
	type ProviderInfo,
	api,
} from '@/lib/api'
import { Check, Copy, Plus } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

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
	const { t } = useTranslation('area')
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
					<DialogTitle>
						{t('connect.common.connectTitle', { name: provider?.displayName ?? '' })}
					</DialogTitle>
					<DialogDescription>
						{t('connect.apiKey.description', { name: provider?.displayName ?? '' })}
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
						<Label htmlFor="provider-api-key">{t('connect.apiKey.label')}</Label>
						<Input
							id="provider-api-key"
							type="password"
							value={apiKey}
							onChange={(e) => onApiKeyChange(e.target.value)}
							placeholder={t('connect.apiKey.placeholder')}
						/>
					</div>
					{takesProject && (
						<div className="space-y-2">
							<Label htmlFor="provider-project-id">{t('connect.apiKey.projectId')}</Label>
							<Input
								id="provider-project-id"
								inputMode="numeric"
								value={projectId}
								onChange={(e) => setProjectId(e.target.value)}
								placeholder={t('connect.apiKey.projectIdPlaceholder')}
								aria-invalid={projectIdInvalid}
							/>
							<p className="text-xs text-muted-foreground">
								{projectIdInvalid
									? t('connect.apiKey.projectIdInvalid')
									: t('connect.apiKey.projectIdHelp')}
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
							{t('shared:action.cancel')}
						</Button>
						<Button
							type="submit"
							disabled={!apiKey.trim() || connect.isPending || !canWrite || projectIdInvalid}
						>
							{t('connect.common.connect')}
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
	const { t } = useTranslation('area')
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
					<DialogTitle>{t('connect.common.connectTitle', { name: 'Deepdots' })}</DialogTitle>
					<DialogDescription>{t('connect.deepdots.description')}</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-3"
					onSubmit={(e) => {
						e.preventDefault()
						if (email.trim() && password) handleConnect()
					}}
				>
					<div className="space-y-2">
						<Label htmlFor="deepdots-email">{t('connect.common.email')}</Label>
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
						<Label htmlFor="deepdots-password">{t('connect.common.password')}</Label>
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
							{t('shared:action.cancel')}
						</Button>
						<Button
							type="submit"
							disabled={!email.trim() || !password || connect.isPending || !canWrite}
						>
							{connect.isPending ? t('connect.common.checking') : t('connect.common.connect')}
						</Button>
					</div>
				</form>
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
	const { t } = useTranslation('area')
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
					<DialogTitle>{t('connect.wordpress.title')}</DialogTitle>
					<DialogDescription>{t('connect.wordpress.description')}</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-3"
					onSubmit={(e) => {
						e.preventDefault()
						handleConnect()
					}}
				>
					<div className="space-y-2">
						<Label htmlFor="wordpress-site">{t('connect.wordpress.siteAddress')}</Label>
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
						<Label htmlFor="wordpress-username">{t('connect.wordpress.username')}</Label>
						<Input
							id="wordpress-username"
							autoComplete="off"
							value={username}
							onChange={(e) => setUsername(e.target.value)}
						/>
					</div>
					<div className="space-y-2">
						<Label htmlFor="wordpress-password">{t('connect.wordpress.appPassword')}</Label>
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
							{t('shared:action.cancel')}
						</Button>
						<Button type="submit" disabled={!ready || connect.isPending || !canWrite}>
							{connect.isPending ? t('connect.common.checking') : t('connect.common.connect')}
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
	const { t } = useTranslation('area')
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
							? t('connect.ownApp.titleChange', { name: provider.displayName })
							: t('connect.common.connectTitle', { name: provider.displayName })}
					</DialogTitle>
					<DialogDescription>
						{[
							t(
								needsSecret ? 'connect.ownApp.descriptionIdSecret' : 'connect.ownApp.descriptionId',
								{
									name: provider.displayName,
								},
							),
							needsSecret ? t('connect.ownApp.secretNote') : '',
							replacing && connected ? t('connect.ownApp.reconnectNote') : '',
						]
							.filter(Boolean)
							.join(' ')}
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
							<Label htmlFor="own-app-callback">{t('connect.ownApp.callbackUrl')}</Label>
							<div className="flex items-center gap-2">
								<Input id="own-app-callback" readOnly value={app.callbackUrl} />
								<Button
									type="button"
									variant="secondary"
									size="sm"
									className="shrink-0"
									onClick={handleCopy}
									aria-label={t('connect.ownApp.copyCallback')}
								>
									{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
								</Button>
							</div>
						</div>
					)}
					<div className="space-y-2">
						<Label htmlFor="own-app-id">{t('connect.ownApp.appId')}</Label>
						<Input
							id="own-app-id"
							autoComplete="off"
							value={clientId}
							onChange={(e) => setClientId(e.target.value)}
							placeholder={app?.clientId ?? t('connect.ownApp.appIdPlaceholder')}
						/>
					</div>
					{needsSecret && (
						<div className="space-y-2">
							<Label htmlFor="own-app-secret">{t('connect.ownApp.appSecret')}</Label>
							<Input
								id="own-app-secret"
								type="password"
								autoComplete="new-password"
								value={clientSecret}
								onChange={(e) => setClientSecret(e.target.value)}
								placeholder={
									replacing
										? t('connect.ownApp.secretReplacePlaceholder')
										: t('connect.ownApp.secretPlaceholder')
								}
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
								{t('connect.ownApp.removeConfirm', { name: provider.displayName })}
							</p>
							<div className="flex justify-end gap-2">
								<Button
									type="button"
									variant="ghost"
									onClick={() => setConfirmingRemove(false)}
									disabled={remove.isPending}
								>
									{t('connect.ownApp.keep')}
								</Button>
								<Button
									type="button"
									variant="destructive"
									onClick={handleRemove}
									disabled={remove.isPending || !canWrite}
								>
									{remove.isPending ? t('connect.common.removing') : t('connect.ownApp.removeApp')}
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
									{t('connect.ownApp.remove')}
								</Button>
							)}
							<Button type="button" variant="ghost" onClick={close}>
								{t('shared:action.cancel')}
							</Button>
							<Button type="submit" disabled={!ready || pending || !canWrite}>
								{pending
									? t('connect.common.saving')
									: connected || replacing
										? t('shared:action.save')
										: t('connect.ownApp.saveAndConnect')}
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
// The two step lists are wording keys; the dialog translates them when it draws.
const SKJALD_APP_STEP_KEYS = [
	'connect.skjald.appStep1',
	'connect.skjald.appStep2',
	'connect.skjald.appStep3',
]

const SKJALD_SETUP_STEP_KEYS = [
	'connect.skjald.setupStep1',
	'connect.skjald.setupStep2',
	'connect.skjald.setupStep3',
	'connect.skjald.setupStep4',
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
	const { t } = useTranslation('area')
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
					<DialogTitle>{t('connect.common.connectTitle', { name: 'Skjald' })}</DialogTitle>
					<DialogDescription>
						{step === 'app'
							? t('connect.skjald.appIntro')
							: step === 1
								? t('connect.skjald.webhookDescription')
								: t('connect.skjald.secretDescription')}
					</DialogDescription>
				</DialogHeader>
				{step === 'app' ? (
					<div className="space-y-3">
						<ol className="list-decimal list-inside space-y-1.5 text-sm text-muted-foreground">
							{SKJALD_APP_STEP_KEYS.map((key) => (
								<li key={key}>{t(key)}</li>
							))}
						</ol>
						<div className="flex justify-end gap-2">
							<Button
								variant="ghost"
								onClick={handleManual}
								disabled={connect.isPending || !canWrite}
							>
								{t('connect.skjald.manual')}
							</Button>
							<Button onClick={handleClose}>{t('shared:action.done')}</Button>
						</div>
					</div>
				) : step === 1 ? (
					<div className="space-y-3">
						<div className="space-y-2">
							<Label>{t('connect.skjald.webhookUrl')}</Label>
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
							{SKJALD_SETUP_STEP_KEYS.map((key) => (
								<li key={key}>{t(key)}</li>
							))}
						</ol>
						<div className="flex justify-end gap-2">
							<Button variant="ghost" onClick={handleClose}>
								{t('shared:action.cancel')}
							</Button>
							<Button onClick={() => setStep(2)}>{t('connect.common.next')}</Button>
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
							<Label htmlFor="skjald-secret">{t('connect.skjald.secretLabel')}</Label>
							<Input
								id="skjald-secret"
								type="password"
								value={secret}
								onChange={(e) => setSecret(e.target.value)}
								placeholder={t('connect.skjald.secretPlaceholder')}
							/>
						</div>
						<div className="flex justify-end gap-2">
							<Button type="button" variant="ghost" onClick={() => setStep(1)}>
								{t('shared:action.back')}
							</Button>
							<Button type="submit" disabled={!secret.trim() || complete.isPending || !canWrite}>
								{t('connect.common.connect')}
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
	const { t } = useTranslation('area')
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
				{t('connect.github.installOtherOrg')}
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
	const { t } = useTranslation('area')
	return (
		<div className="space-y-2 border-t border-border pt-3">
			<p className="text-xs text-muted-foreground">{t('connect.github.notListed')}</p>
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
	const { t } = useTranslation('area')
	const { data, isLoading } = useLinkableGithubInstallations(workspaceId)
	const link = useLinkGithubInstallation(workspaceId)
	const canWrite = useCanWrite()
	const options = (data ?? []).filter((installation) => !installation.alreadyLinked)

	return (
		<Dialog open={open} onOpenChange={(next) => !next && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t('connect.github.linkTitle')}</DialogTitle>
					<DialogDescription>{t('connect.github.linkDescription')}</DialogDescription>
				</DialogHeader>
				{isLoading ? (
					<ListSkeleton />
				) : options.length === 0 ? (
					<EmptyState
						title={t('connect.github.nothingTitle')}
						description={t('connect.github.nothingDescription')}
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
										{installation.ownerLogin ??
											t('connect.common.installation', { id: installation.installationId })}
									</p>
									<p className="truncate text-xs text-muted-foreground">
										{t('connect.common.installation', { id: installation.installationId })}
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
									{t('shared:action.add')}
								</Button>
							</div>
						))}
					</div>
				)}
				<InstallGithubOrgSection workspaceId={workspaceId} returnTo={returnTo} />
				<div className="flex justify-end">
					<Button variant="ghost" onClick={onClose}>
						{t('shared:action.done')}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	)
}

const APPLE_ACCOUNT_URL = 'https://account.apple.com'

/** Said under Disconnect: taking iCloud out of Maskin does not cancel the password at Apple. */
export function ICloudRevokeNote() {
	return (
		<Trans
			i18nKey="area:connect.icloud.revokeNote"
			components={{ appleLink: <AppleAccountLink /> }}
		/>
	)
}

function AppleAccountLink({ children }: { children?: React.ReactNode }) {
	return (
		<a
			href={APPLE_ACCOUNT_URL}
			target="_blank"
			rel="noreferrer"
			className="underline underline-offset-2"
		>
			{children}
		</a>
	)
}

const ICLOUD_SERVICES: { key: keyof ICloudServiceChecks; labelKey: string }[] = [
	{ key: 'calendar', labelKey: 'connect.icloud.calendar' },
	{ key: 'contacts', labelKey: 'connect.icloud.contacts' },
	{ key: 'mail', labelKey: 'connect.icloud.mail' },
]

const ICLOUD_CHECK_KEYS: Record<ICloudServiceCheck, string> = {
	ok: 'connect.icloud.check.ok',
	rejected: 'connect.icloud.check.rejected',
	unreachable: 'connect.icloud.check.unreachable',
}

// iCloud signs in with an Apple ID and an app-specific password made on the Apple Account page
// (Apple has no sign-in screen for outside apps). Maskin tries one login each for mail, calendar and
// contacts, stores the password only if Apple accepts one, and shows which of the three worked.
// Agents get read-only mail tools; calendar and contacts are checked here but have no tools yet.
export function ICloudConnectDialog({
	workspaceId,
	open,
	onClose,
}: {
	workspaceId: string
	open: boolean
	onClose: () => void
}) {
	const { t } = useTranslation('area')
	const connect = useConnectICloud(workspaceId)
	const canWrite = useCanWrite()
	const [appleId, setAppleId] = useState('')
	const [password, setPassword] = useState('')
	const started = useRef(false)

	// The form has no redirect, so opening it is the start of the connect. Once per opening.
	useEffect(() => {
		if (!open) {
			started.current = false
			return
		}
		if (started.current || !canWrite) return
		started.current = true
		api.integrations.icloudConnectStarted(workspaceId).catch(() => undefined)
	}, [open, canWrite, workspaceId])

	const close = () => {
		setAppleId('')
		setPassword('')
		connect.reset()
		onClose()
	}
	const ready = appleId.trim() && password
	const handleConnect = () => {
		if (!canWrite || !ready) return
		connect.mutate({ apple_id: appleId.trim(), app_password: password })
	}
	const services = connect.data?.services

	return (
		<Dialog open={open} onOpenChange={(next) => !next && close()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t('connect.icloud.title')}</DialogTitle>
					<DialogDescription>
						<Trans
							i18nKey="area:connect.icloud.description"
							components={{ appleLink: <AppleAccountLink /> }}
						/>
					</DialogDescription>
				</DialogHeader>
				{services ? (
					<div className="space-y-3">
						<ul className="space-y-1 text-sm">
							{ICLOUD_SERVICES.map(({ key, labelKey }) => (
								<li key={key} className="flex justify-between gap-2">
									<span>{t(labelKey)}</span>
									<span
										className={services[key] === 'ok' ? 'text-foreground' : 'text-muted-foreground'}
									>
										{t(ICLOUD_CHECK_KEYS[services[key]])}
									</span>
								</li>
							))}
						</ul>
						<div className="flex justify-end">
							<Button type="button" onClick={close}>
								{t('connect.icloud.done')}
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
							<Label htmlFor="icloud-apple-id">{t('connect.icloud.appleId')}</Label>
							<Input
								id="icloud-apple-id"
								type="email"
								autoComplete="off"
								value={appleId}
								onChange={(e) => setAppleId(e.target.value)}
								placeholder="name@icloud.com"
							/>
						</div>
						<div className="space-y-2">
							<Label htmlFor="icloud-app-password">{t('connect.icloud.appPassword')}</Label>
							<Input
								id="icloud-app-password"
								type="password"
								autoComplete="new-password"
								value={password}
								onChange={(e) => setPassword(e.target.value)}
								placeholder="abcd-efgh-ijkl-mnop"
							/>
						</div>
						{connect.isError && (
							<p role="alert" className="text-sm text-destructive">
								{connect.error.message}
							</p>
						)}
						<div className="flex justify-end gap-2">
							<Button type="button" variant="ghost" onClick={close}>
								{t('connect.icloud.cancel')}
							</Button>
							<Button type="submit" disabled={!ready || connect.isPending || !canWrite}>
								{connect.isPending ? t('connect.icloud.checking') : t('connect.icloud.connect')}
							</Button>
						</div>
					</form>
				)}
			</DialogContent>
		</Dialog>
	)
}
