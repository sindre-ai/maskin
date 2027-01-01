import { KeychainBreadcrumb } from '@/components/keychain/keychain-parts'
import { SecretInput } from '@/components/keychain/secret-input'
import { FormError } from '@/components/shared/form-error'
import { RouteError } from '@/components/shared/route-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useCanWrite } from '@/hooks/use-can-write'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useCreateByoApiKey, useCreateByoLogin } from '@/hooks/use-integrations'
import { ApiError } from '@/lib/api'
import { useWorkspace } from '@/lib/workspace-context'
import {
	CREDENTIAL_NAME_MAX_LENGTH,
	checkCredentialName,
	credentialNameMessage,
} from '@maskin/shared'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/settings/keychain/new')({
	component: AddCredentialPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function AddCredentialPage() {
	const { t } = useTranslation('area')
	useDocumentTitle(t('access.keychain.add.title'))
	const { workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const navigate = useNavigate()
	const createKey = useCreateByoApiKey(workspaceId)
	const createLogin = useCreateByoLogin(workspaceId)
	const [kind, setKind] = useState<'api_key' | 'login'>('api_key')
	const [name, setName] = useState('')
	const [secret, setSecret] = useState('')
	const [username, setUsername] = useState('')
	const [password, setPassword] = useState('')
	const [error, setError] = useState<string | null>(null)
	const isLogin = kind === 'login'
	const pending = createKey.isPending || createLogin.isPending

	// The same rule the server applies, so the message appears before a request.
	const nameProblem = name.trim() ? checkCredentialName(name) : null
	const hasValue = isLogin ? username.trim().length > 0 && password.length > 0 : secret.length > 0
	const canSave = canWrite && name.trim().length > 0 && !nameProblem && hasValue && !pending

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (!canSave) return
		setError(null)
		try {
			if (isLogin) {
				await createLogin.mutateAsync({
					displayName: name.trim(),
					username: username.trim(),
					password,
				})
			} else {
				await createKey.mutateAsync({ displayName: name.trim(), rawSecret: secret })
			}
			// The value is gone from the page the moment it is saved.
			setSecret('')
			setPassword('')
			navigate({
				to: '/$workspaceId/settings/keychain',
				params: { workspaceId },
			})
		} catch (err) {
			// A taken or secret-shaped name has a message a person can act on. Anything else
			// stays generic: the server names the bad field, not what to do about it.
			setError(
				err instanceof ApiError &&
					(err.code === 'NAME_TAKEN' || err.code === 'NAME_LOOKS_LIKE_SECRET')
					? err.message
					: isLogin
						? t('access.keychain.add.loginFailed')
						: t('access.keychain.add.keyFailed'),
			)
		}
	}

	return (
		<div className="max-w-[640px]">
			<KeychainBreadcrumb workspaceId={workspaceId} current={t('access.keychain.add.crumb')} />
			<h2 className="settings-label">{t('access.keychain.add.title')}</h2>
			<p className="mt-1 mb-4 text-[13px] text-muted-foreground">
				{t('access.keychain.add.intro')}
			</p>

			<form onSubmit={handleSubmit} className="space-y-4 rounded-xl border border-border p-4">
				<Tabs value={kind} onValueChange={(v) => setKind(v as 'api_key' | 'login')}>
					<TabsList variant="segmented" aria-label={t('access.keychain.add.type')}>
						<TabsTrigger value="api_key">{t('access.keychain.type.apiKey')}</TabsTrigger>
						<TabsTrigger value="login">{t('access.keychain.type.login')}</TabsTrigger>
					</TabsList>
				</Tabs>
				<div className="space-y-1.5">
					<Label htmlFor="keychain-name">{t('access.keychain.name')}</Label>
					<Input
						id="keychain-name"
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder={
							isLogin
								? t('access.keychain.add.namePlaceholderLogin')
								: t('access.keychain.add.namePlaceholderKey')
						}
						maxLength={CREDENTIAL_NAME_MAX_LENGTH}
						autoComplete="off"
						aria-invalid={nameProblem ? true : undefined}
						required
					/>
					{nameProblem ? (
						<p className="text-xs text-error">{credentialNameMessage(nameProblem)}</p>
					) : (
						<p className="text-xs text-muted-foreground">{t('access.keychain.nameHelp')}</p>
					)}
				</div>
				{isLogin ? (
					<>
						<div className="space-y-1.5">
							<Label htmlFor="keychain-username">{t('access.keychain.add.usernameOrEmail')}</Label>
							<Input
								id="keychain-username"
								value={username}
								onChange={(e) => setUsername(e.target.value)}
								autoComplete="off"
								spellCheck={false}
								required
							/>
						</div>
						<div className="space-y-1.5">
							<Label htmlFor="keychain-password">{t('access.keychain.add.password')}</Label>
							<SecretInput id="keychain-password" value={password} onChange={setPassword} />
							<p className="text-xs text-muted-foreground">{t('access.keychain.add.encrypted')}</p>
						</div>
					</>
				) : (
					<div className="space-y-1.5">
						<Label htmlFor="keychain-secret">{t('access.keychain.add.secret')}</Label>
						<SecretInput id="keychain-secret" value={secret} onChange={setSecret} />
						<p className="text-xs text-muted-foreground">{t('access.keychain.add.encrypted')}</p>
					</div>
				)}
				<FormError error={error ?? undefined} />
				<div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
					<Button asChild type="button" variant="ghost">
						<Link to="/$workspaceId/settings/keychain" params={{ workspaceId }}>
							{t('shared:action.cancel')}
						</Link>
					</Button>
					<ViewerTooltip>
						<Button type="submit" disabled={!canSave}>
							{pending ? t('access.keychain.saving') : t('shared:action.save')}
						</Button>
					</ViewerTooltip>
				</div>
			</form>
		</div>
	)
}
