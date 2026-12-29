import { SecretInput } from '@/components/keychain/secret-input'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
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
import { Textarea } from '@/components/ui/textarea'
import { useCanWrite } from '@/hooks/use-can-write'
import { useUpdateCredential } from '@/hooks/use-integrations'
import { ApiError } from '@/lib/api'
import {
	CREDENTIAL_NAME_MAX_LENGTH,
	KEY_SITES_MAX,
	type KeySitesConfig,
	checkCredentialName,
	credentialNameMessage,
	normalizeKeySites,
} from '@maskin/shared'
import { useId, useState } from 'react'

interface CredentialEditDialogProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	workspaceId: string
	integrationId: string
	name: string
	kind: 'api_key' | 'login'
	/**
	 * The key's own config row, for the sites it already has. Passed only when the hidden-saved-keys
	 * switch is on for this person: without it the allowed-sites field is not shown at all.
	 */
	sitesConfig?: KeySitesConfig | null
}

/** A taken or secret-shaped name has a message a person can act on; anything else stays generic. */
export function editErrorMessage(error: unknown): string {
	if (
		error instanceof ApiError &&
		(error.code === 'NAME_TAKEN' || error.code === 'NAME_LOOKS_LIKE_SECRET' || error.status === 403)
	) {
		return error.message
	}
	return 'Could not save the changes. Check the fields, then try again.'
}

/**
 * Rename a saved key or login, replace its secret, or both. The current secret is never sent to
 * the browser, so the secret fields start empty and blank means "keep it". A login changes one
 * part at a time: fill only the password and the saved username stays.
 */
export function CredentialEditDialog({ open, onOpenChange, ...form }: CredentialEditDialogProps) {
	return (
		<ResponsiveDialog open={open} onOpenChange={onOpenChange}>
			<ResponsiveDialogContent>
				{/* Mounted with the dialog, so every open starts from the saved name and empty secrets. */}
				<EditForm {...form} onDone={() => onOpenChange(false)} />
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}

function EditForm({
	workspaceId,
	integrationId,
	name: savedName,
	kind,
	sitesConfig,
	onDone,
}: Omit<CredentialEditDialogProps, 'open' | 'onOpenChange'> & { onDone: () => void }) {
	const id = useId()
	const canWrite = useCanWrite()
	const update = useUpdateCredential(workspaceId, integrationId)
	const isLogin = kind === 'login'
	const [name, setName] = useState(savedName)
	const [secret, setSecret] = useState('')
	const [username, setUsername] = useState('')
	const [email, setEmail] = useState('')
	const [password, setPassword] = useState('')
	// Allowed sites, one per line. Shown only for a key, and only with the switch on.
	const showSites = kind === 'api_key' && sitesConfig !== undefined
	const savedSites = normalizeKeySites(
		Array.isArray(sitesConfig?.allowed_sites)
			? (sitesConfig.allowed_sites as unknown[]).filter((v): v is string => typeof v === 'string')
			: [],
	).sites
	const savedSubstitution = (sitesConfig?.site_substitution ?? {}) as {
		query?: unknown
		body?: unknown
	}
	const [sitesText, setSitesText] = useState(savedSites.join('\n'))
	const [inQuery, setInQuery] = useState(savedSubstitution.query === true)
	const [inBody, setInBody] = useState(savedSubstitution.body === true)
	const typedSites = normalizeKeySites(sitesText.split(/[\n,]+/))
	const sitesChanged =
		showSites &&
		(typedSites.sites.join('\n') !== savedSites.join('\n') ||
			inQuery !== (savedSubstitution.query === true) ||
			inBody !== (savedSubstitution.body === true))
	const sitesProblem =
		showSites && typedSites.invalid.length > 0
			? `Not a site: ${typedSites.invalid.slice(0, 3).join(', ')}. Use a host name such as api.example.com.`
			: showSites && typedSites.sites.length > KEY_SITES_MAX
				? `At most ${KEY_SITES_MAX} sites.`
				: null

	const trimmed = name.trim()
	const renamed = trimmed !== savedName
	const nameProblem = trimmed ? checkCredentialName(trimmed) : null
	const hasSecret = isLogin
		? username.trim().length > 0 || password.length > 0 || email.trim().length > 0
		: secret.length > 0
	const canSave =
		canWrite &&
		trimmed.length > 0 &&
		!nameProblem &&
		!sitesProblem &&
		(renamed || hasSecret || sitesChanged) &&
		!update.isPending

	const handleSubmit = (e: React.FormEvent) => {
		e.preventDefault()
		if (!canSave) return
		const body: Parameters<typeof update.mutate>[0] = {}
		if (renamed) body.displayName = trimmed
		if (hasSecret) {
			if (isLogin) {
				if (username.trim()) body.username = username.trim()
				if (password) body.password = password
				if (email.trim()) body.email = email.trim()
			} else {
				body.rawSecret = secret
			}
		}
		if (sitesChanged) {
			body.allowedSites = typedSites.sites
			body.siteSubstitution = { query: inQuery, body: inBody }
		}
		update.mutate(body, {
			onSuccess: () => {
				// The values are gone from the page the moment they are saved.
				setSecret('')
				setPassword('')
				onDone()
			},
		})
	}

	return (
		<form onSubmit={handleSubmit} className="space-y-4">
			<ResponsiveDialogHeader>
				<ResponsiveDialogTitle>Edit {savedName}</ResponsiveDialogTitle>
				<ResponsiveDialogDescription>
					Change the name, the {isLogin ? 'login' : 'key'}, or both.{' '}
					{isLogin
						? 'Fill only what changes; empty fields keep their current value.'
						: 'Leave the key empty to keep the current one.'}{' '}
					Running sessions keep what they started with; the next one gets the change.
				</ResponsiveDialogDescription>
			</ResponsiveDialogHeader>

			<div className="space-y-1.5">
				<Label htmlFor={`${id}-name`}>Name</Label>
				<Input
					id={`${id}-name`}
					value={name}
					onChange={(e) => setName(e.target.value)}
					maxLength={CREDENTIAL_NAME_MAX_LENGTH}
					autoComplete="off"
					aria-invalid={nameProblem ? true : undefined}
					required
				/>
				{nameProblem ? (
					<p className="text-xs text-error">{credentialNameMessage(nameProblem)}</p>
				) : renamed ? (
					<p className="text-xs text-warning">
						Agents and tool servers that use this by its old name need the new one.
					</p>
				) : (
					<p className="text-xs text-muted-foreground">What agents will see.</p>
				)}
			</div>

			{isLogin ? (
				<>
					<div className="space-y-1.5">
						<Label htmlFor={`${id}-username`}>New username</Label>
						<Input
							id={`${id}-username`}
							value={username}
							onChange={(e) => setUsername(e.target.value)}
							autoComplete="off"
							spellCheck={false}
							placeholder="Leave empty to keep the current username"
						/>
					</div>
					<div className="space-y-1.5">
						<Label htmlFor={`${id}-email`}>New email</Label>
						<Input
							id={`${id}-email`}
							inputMode="email"
							value={email}
							onChange={(e) => setEmail(e.target.value)}
							autoComplete="off"
							spellCheck={false}
							placeholder="Leave empty to keep the current email, if any"
						/>
					</div>
					<div className="space-y-1.5">
						<Label htmlFor={`${id}-password`}>New password</Label>
						<SecretInput
							id={`${id}-password`}
							value={password}
							onChange={setPassword}
							required={false}
							placeholder="Leave empty to keep the current password"
						/>
					</div>
				</>
			) : (
				<div className="space-y-1.5">
					<Label htmlFor={`${id}-secret`}>New secret</Label>
					<SecretInput
						id={`${id}-secret`}
						value={secret}
						onChange={setSecret}
						required={false}
						placeholder="Leave empty to keep the current key"
					/>
				</div>
			)}

			{showSites && (
				<div className="space-y-1.5">
					<Label htmlFor={`${id}-sites`}>Allowed sites</Label>
					<Textarea
						id={`${id}-sites`}
						value={sitesText}
						onChange={(e) => setSitesText(e.target.value)}
						rows={3}
						autoComplete="off"
						spellCheck={false}
						placeholder="api.example.com"
						aria-invalid={sitesProblem ? true : undefined}
					/>
					{sitesProblem ? (
						<p className="text-xs text-error">{sitesProblem}</p>
					) : (
						<p className="text-xs text-muted-foreground">
							One site per line. An agent's box holds only a stand-in for this key, and Maskin puts
							the real key in only on calls to these sites. The site you list still receives the
							real key. A key with no sites keeps working as before, and is marked "Needs sites".
						</p>
					)}
					<div className="flex items-center gap-2 pt-1">
						<Checkbox
							id={`${id}-in-query`}
							checked={inQuery}
							onCheckedChange={(v) => setInQuery(v === true)}
						/>
						<Label htmlFor={`${id}-in-query`} className="font-normal">
							The key goes in the web address (a query parameter)
						</Label>
					</div>
					<div className="flex items-center gap-2">
						<Checkbox
							id={`${id}-in-body`}
							checked={inBody}
							onCheckedChange={(v) => setInBody(v === true)}
						/>
						<Label htmlFor={`${id}-in-body`} className="font-normal">
							The key goes in the request body
						</Label>
					</div>
				</div>
			)}

			{update.isError && (
				<p role="alert" className="text-sm text-error">
					{editErrorMessage(update.error)}
				</p>
			)}

			<ResponsiveDialogFooter>
				<Button type="button" variant="ghost" onClick={onDone}>
					Cancel
				</Button>
				<Button type="submit" disabled={!canSave}>
					{update.isPending ? 'Saving…' : 'Save'}
				</Button>
			</ResponsiveDialogFooter>
		</form>
	)
}
