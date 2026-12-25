import { Button } from '@/components/ui/button'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Spinner } from '@/components/ui/spinner'
import { useOauthPreview } from '@/hooks/use-oauth'
import { ApiError, api } from '@/lib/api'
import { clearAuth, getStoredActor, isAuthenticated } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { inviteRoleLabel } from '@/lib/invite-format'
import type { OauthAuthorizeParams, OauthPreviewResponse } from '@maskin/shared'
import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router'
import {
	Check,
	CircleAlert,
	CornerDownRight,
	OctagonAlert,
	ShieldCheck,
	ShieldOff,
	X,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

// The consent page for "Connect" in Claude (docs/reference/mcp-oauth.md). Claude sends the person here with an
// authorize request; the page asks the server to check it (preview), shows who is asking and what they would get,
// and sends the browser wherever the server says (approve or deny). It builds no redirect and shows nothing from
// the request: the client name, the return host and the workspace list all come from the server's answer.

export const Route = createFileRoute('/oauth/authorize')({
	beforeLoad: ({ location }) => {
		// Not signed in: log in first, then come back to this exact address with every parameter intact.
		if (!isAuthenticated()) {
			throw redirect({ to: '/login', search: { redirect: location.href } })
		}
	},
	head: () => ({ meta: [{ title: 'Connect an app — Maskin' }] }),
	component: AuthorizePage,
})

const PARAM_KEYS = [
	'response_type',
	'client_id',
	'redirect_uri',
	'code_challenge',
	'code_challenge_method',
	'state',
	'resource',
	'scope',
] as const

/** The authorize request as it sits in the address. Read raw: the router's search parser would turn a state like "123" into a number. */
function readParams(): OauthAuthorizeParams {
	const query = new URLSearchParams(window.location.search)
	const params: OauthAuthorizeParams = {}
	for (const key of PARAM_KEYS) {
		const value = query.get(key)
		if (value !== null) params[key] = value
	}
	return params
}

/** A link the server built, and only if it is a plain web address: nothing else is ever navigated to. */
function isWebUrl(value: string): boolean {
	try {
		const { protocol } = new URL(value)
		return protocol === 'https:' || protocol === 'http:'
	} catch {
		return false
	}
}

function hostOf(url: string, fallback: string): string {
	try {
		return new URL(url).host
	} catch {
		return fallback
	}
}

type Tone = 'red' | 'amber' | 'muted' | 'green'

type ErrorScreen =
	| { kind: 'unknown_app' }
	| { kind: 'redirect_mismatch' }
	| { kind: 'incomplete'; code: string; backUrl?: string }
	| { kind: 'cannot_check' }
	| { kind: 'unavailable' }

/** Turns a failed preview into one of the five error screens. The server's answer decides; nothing from the request is used. */
function errorScreenFor(error: unknown): ErrorScreen {
	if (!(error instanceof ApiError)) return { kind: 'cannot_check' }
	if (error.status === 403 || error.status === 404) return { kind: 'unavailable' }
	if (error.status !== 400) return { kind: 'cannot_check' }
	switch (error.code) {
		case 'client_not_allowlisted':
			return { kind: 'unknown_app' }
		case 'bad_redirect_uri':
			return { kind: 'redirect_mismatch' }
		case 'pkce_missing':
		case 'invalid_request':
		case 'unsupported_response_type':
		case 'invalid_scope':
		case 'invalid_target':
			return {
				kind: 'incomplete',
				code: error.code,
				backUrl: error.redirectUrl && isWebUrl(error.redirectUrl) ? error.redirectUrl : undefined,
			}
		default:
			return { kind: 'cannot_check' }
	}
}

function Shell({ children }: { children: ReactNode }) {
	return (
		<div className="flex min-h-screen items-center justify-center px-4 py-8">
			<div className="w-full max-w-md space-y-6">{children}</div>
		</div>
	)
}

/** Moves focus to the heading whenever the screen changes, so a screen reader starts at the top of the new one. */
function useHeadingFocus(screen: string) {
	const ref = useRef<HTMLHeadingElement>(null)
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the screen changes
	useEffect(() => {
		ref.current?.focus()
	}, [screen])
	return ref
}

const tileTone: Record<Tone, string> = {
	red: 'bg-status-failed-bg text-status-failed-text',
	amber: 'bg-status-processing-bg text-status-processing-text',
	muted: 'bg-muted text-muted-foreground',
	green: 'bg-status-live-bg text-status-live-text',
}

function StatusScreen({
	screen,
	icon,
	tone,
	title,
	children,
	action,
	reference,
	live,
}: {
	screen: string
	icon: ReactNode
	tone: Tone
	title: string
	children: ReactNode
	action?: ReactNode
	reference?: string
	live?: boolean
}) {
	const { t } = useTranslation('leftovers')
	const headingRef = useHeadingFocus(screen)
	return (
		<Shell>
			<div
				className="flex flex-col items-center gap-4 text-center"
				role={live ? 'status' : undefined}
			>
				<div
					aria-hidden="true"
					className={cn('grid size-10 place-items-center rounded-full', tileTone[tone])}
				>
					{icon}
				</div>
				<div>
					<h1
						ref={headingRef}
						tabIndex={-1}
						className="text-2xl font-semibold tracking-tight outline-none"
					>
						{title}
					</h1>
					<p className="mt-1 text-sm text-muted-foreground [text-wrap:pretty]">{children}</p>
				</div>
			</div>
			{action && <div className="space-y-2">{action}</div>}
			{reference && (
				<p className="text-center font-mono text-xs text-muted-foreground">
					{t('entry.oauth.reference', { reference })}
				</p>
			)}
		</Shell>
	)
}

function CheckingScreen() {
	const { t } = useTranslation('leftovers')
	return (
		<Shell>
			<output className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
				<Spinner />
				{t('entry.oauth.checking')}
			</output>
		</Shell>
	)
}

function ErrorView({ error, onRetry }: { error: ErrorScreen; onRetry: () => void }) {
	const { t } = useTranslation('leftovers')
	switch (error.kind) {
		case 'unknown_app':
			return (
				<StatusScreen
					screen="unknown_app"
					tone="red"
					icon={<OctagonAlert size={20} />}
					title={t('entry.oauth.unknownAppTitle')}
					reference="client_not_allowlisted"
				>
					{t('entry.oauth.unknownApp')}
				</StatusScreen>
			)
		case 'redirect_mismatch':
			return (
				<StatusScreen
					screen="redirect_mismatch"
					tone="red"
					icon={<OctagonAlert size={20} />}
					title={t('entry.oauth.mismatchTitle')}
					reference="bad_redirect_uri"
				>
					{t('entry.oauth.mismatch')}
				</StatusScreen>
			)
		case 'incomplete':
			return (
				<StatusScreen
					screen="incomplete"
					tone="amber"
					icon={<CircleAlert size={20} />}
					title={t('entry.oauth.incompleteTitle')}
					reference={error.code}
					action={
						error.backUrl ? (
							<Button asChild className="w-full">
								<a href={error.backUrl}>{t('entry.oauth.backToClaude')}</a>
							</Button>
						) : undefined
					}
				>
					{t('entry.oauth.incomplete')}
				</StatusScreen>
			)
		case 'cannot_check':
			return (
				<StatusScreen
					screen="cannot_check"
					tone="amber"
					icon={<CircleAlert size={20} />}
					title={t('entry.oauth.cannotCheckTitle')}
					action={
						<Button type="button" className="w-full" onClick={onRetry}>
							{t('entry.oauth.tryAgain')}
						</Button>
					}
				>
					{t('entry.oauth.cannotCheck')}
				</StatusScreen>
			)
		case 'unavailable':
			return (
				<StatusScreen
					screen="unavailable"
					tone="muted"
					icon={<ShieldOff size={20} />}
					title={t('entry.oauth.unavailableTitle')}
				>
					{t('entry.oauth.unavailable')}
				</StatusScreen>
			)
	}
}

function AccessItem({ allowed, children }: { allowed: boolean; children: ReactNode }) {
	const Icon = allowed ? Check : X
	return (
		<li className="flex items-start gap-2.5 text-[13px] leading-[1.55] text-foreground">
			<Icon
				size={14}
				aria-hidden="true"
				className={cn('mt-[3px] shrink-0', allowed ? 'text-success' : 'text-muted-foreground')}
			/>
			<span className="min-w-0 [text-wrap:pretty]">{children}</span>
		</li>
	)
}

type Outcome = { kind: 'success' | 'denied'; url: string; workspaceName?: string }

function ConsentView({
	preview,
	params,
}: { preview: OauthPreviewResponse; params: OauthAuthorizeParams }) {
	const { t } = useTranslation('leftovers')
	const navigate = useNavigate()
	const { client, workspaces } = preview
	const actor = getStoredActor()
	const [picked, setPicked] = useState<string | null>(null)
	const [busy, setBusy] = useState<'allow' | 'deny' | null>(null)
	const [failed, setFailed] = useState<'allow' | 'deny' | null>(null)
	const [outcome, setOutcome] = useState<Outcome | null>(null)

	const only = workspaces.length === 1 ? workspaces[0] : null
	const selected = only ?? workspaces.find((ws) => ws.id === picked) ?? null
	const clientHost = hostOf(client.client_id, client.redirect_host)
	const screen = outcome ? outcome.kind : workspaces.length === 0 ? 'no_workspace' : 'consent'
	const headingRef = useHeadingFocus(screen)

	const finish = (kind: Outcome['kind'], url: string, workspaceName?: string) => {
		if (!isWebUrl(url)) {
			setFailed(kind === 'success' ? 'allow' : 'deny')
			setBusy(null)
			return
		}
		setOutcome({ kind, url, workspaceName })
		window.location.assign(url)
	}

	const allow = async () => {
		if (!selected) return
		setBusy('allow')
		setFailed(null)
		try {
			const result = await api.oauth.approve({ ...params, workspace_id: selected.id })
			finish('success', result.redirect_url, selected.name)
		} catch {
			setFailed('allow')
			setBusy(null)
		}
	}

	const deny = async () => {
		setBusy('deny')
		setFailed(null)
		try {
			const result = await api.oauth.deny({ ...params, workspace_id: selected?.id })
			finish('denied', result.redirect_url)
		} catch {
			setFailed('deny')
			setBusy(null)
		}
	}

	const notYou = () => {
		clearAuth()
		navigate({
			to: '/login',
			search: { redirect: `${window.location.pathname}${window.location.search}` },
		})
	}

	if (outcome) {
		const connected = outcome.kind === 'success'
		return (
			<StatusScreen
				screen={outcome.kind}
				live
				tone={connected ? 'green' : 'muted'}
				icon={connected ? <Check size={20} /> : <X size={20} />}
				title={connected ? t('entry.oauth.connected') : t('entry.oauth.denied')}
				action={
					<p className="text-center text-xs text-muted-foreground">
						{t('entry.oauth.nothingHappening')}{' '}
						<a
							href={outcome.url}
							className="rounded-sm font-medium text-primary underline underline-offset-4 hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ring-offset-background"
							rel="noopener noreferrer"
						>
							{t('entry.oauth.continueTo', { host: client.redirect_host })}
						</a>
					</p>
				}
			>
				{connected ? (
					<Trans
						i18nKey="entry.oauth.connectedBody"
						ns="leftovers"
						values={{ client: client.client_name, workspace: outcome.workspaceName }}
						components={{ ws: <span className="font-medium text-foreground" /> }}
					/>
				) : (
					t('entry.oauth.deniedBody', { client: client.client_name })
				)}
			</StatusScreen>
		)
	}

	if (workspaces.length === 0) {
		return (
			<Shell>
				<div className="space-y-3 text-center">
					<h1
						ref={headingRef}
						tabIndex={-1}
						className="text-2xl font-semibold tracking-tight outline-none"
					>
						{t('entry.oauth.noWorkspaceTitle')}
					</h1>
					<p className="text-sm text-muted-foreground">
						{t('entry.oauth.noWorkspace', { client: client.client_name })}
					</p>
				</div>
				<div className="space-y-2">
					{failed && (
						<p role="alert" className="text-center text-xs text-error">
							{t('entry.oauth.sendFailed')}
						</p>
					)}
					<Button
						type="button"
						variant="outline"
						className="w-full"
						disabled={busy !== null}
						onClick={deny}
					>
						{t('entry.oauth.deny')}
					</Button>
				</div>
			</Shell>
		)
	}

	const wsComponents = { ws: <strong className="font-semibold" /> }
	const viewerRole = selected?.role === 'viewer' ? selected.role : null

	return (
		<Shell>
			<div className="text-center">
				<h1
					ref={headingRef}
					tabIndex={-1}
					className="text-2xl font-semibold tracking-tight outline-none"
				>
					{t('entry.oauth.connectTitle', { client: client.client_name })}
				</h1>
				<p className="mt-1 text-sm text-muted-foreground">
					{t('entry.oauth.signedInAs', {
						who: actor?.email ?? actor?.name ?? t('entry.oauth.you'),
					})}{' '}
					<button
						type="button"
						onClick={notYou}
						className="text-primary hover:text-primary-hover focus-visible:underline"
					>
						{t('entry.oauth.notYou')}
					</button>
				</p>
			</div>

			<div className="rounded-xl border border-border bg-card">
				<div className="flex items-center gap-3 p-4">
					<div
						aria-hidden="true"
						className="grid size-10 shrink-0 place-items-center rounded-lg bg-brand-subtle text-base font-semibold text-brand-subtle-foreground"
					>
						{client.client_name.charAt(0).toUpperCase()}
					</div>
					<div className="min-w-0 flex-1">
						<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
							<span className="text-sm font-semibold text-foreground">{client.client_name}</span>
							<span className="inline-flex items-center gap-1 rounded-md bg-status-live-bg px-2 py-0.5 text-[11px] font-semibold text-status-live-text">
								<ShieldCheck size={12} aria-hidden="true" />
								{t('entry.oauth.approved')}
							</span>
						</div>
						<div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
							{clientHost}
						</div>
					</div>
				</div>
				<div className="flex items-center gap-2 border-t border-border-subtle px-4 py-2.5 text-xs text-muted-foreground">
					<CornerDownRight size={14} aria-hidden="true" className="shrink-0" />
					<span>
						<Trans
							i18nKey="entry.oauth.afterChoose"
							ns="leftovers"
							values={{ host: client.redirect_host }}
							components={{ host: <span className="font-mono text-foreground" /> }}
						/>
					</span>
				</div>
			</div>

			{only ? (
				<div className="space-y-2">
					<h2 className="text-sm font-semibold text-foreground">{t('entry.oauth.workspace')}</h2>
					<div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card p-3.5">
						<span className="min-w-0 truncate text-sm font-medium text-foreground">
							{only.name}
						</span>
						<span className="shrink-0 text-xs text-muted-foreground">
							{t('entry.oauth.onlyWorkspace')}
						</span>
					</div>
				</div>
			) : (
				<div className="space-y-2">
					<h2 id="workspace-heading" className="text-sm font-semibold text-foreground">
						{t('entry.oauth.chooseWorkspace')}
					</h2>
					<p className="text-xs text-muted-foreground">
						{t('entry.oauth.oneAtATime', { client: client.client_name })}
					</p>
					<RadioGroup
						aria-labelledby="workspace-heading"
						value={picked ?? ''}
						onValueChange={setPicked}
						disabled={busy !== null}
					>
						{workspaces.map((ws) => (
							<label
								key={ws.id}
								htmlFor={`ws-${ws.id}`}
								className={cn(
									'flex cursor-pointer items-center gap-3 rounded-lg border bg-card p-3.5 transition-colors hover:bg-muted',
									selected?.id === ws.id ? 'border-primary' : 'border-border',
								)}
							>
								<RadioGroupItem id={`ws-${ws.id}`} value={ws.id} />
								<span className="min-w-0 truncate text-sm font-medium text-foreground">
									{ws.name}
								</span>
							</label>
						))}
					</RadioGroup>
				</div>
			)}

			<section aria-labelledby="access-heading" className="space-y-2">
				<h2 id="access-heading" className="text-sm font-semibold text-foreground">
					{t('entry.oauth.canDo', { client: client.client_name })}
				</h2>
				<div className="rounded-xl border border-border bg-surface-sunken">
					<ul className="space-y-2 p-4">
						<AccessItem allowed>
							{selected ? (
								<Trans
									i18nKey="entry.oauth.seeSelected"
									ns="leftovers"
									values={{ workspace: selected.name }}
									components={wsComponents}
								/>
							) : (
								t('entry.oauth.seeUnselected')
							)}
						</AccessItem>
						{viewerRole ? (
							<AccessItem allowed={false}>
								<Trans
									i18nKey="entry.oauth.viewer"
									ns="leftovers"
									values={{
										role: inviteRoleLabel(viewerRole).toLowerCase(),
										workspace: selected?.name,
										client: client.client_name,
									}}
									components={wsComponents}
								/>
							</AccessItem>
						) : (
							<AccessItem allowed>{t('entry.oauth.write')}</AccessItem>
						)}
						<AccessItem allowed={false}>{t('entry.oauth.never')}</AccessItem>
					</ul>
					<div className="space-y-1.5 border-t border-border-subtle px-4 py-2.5 text-xs text-muted-foreground">
						<p>{t('entry.oauth.stays')}</p>
						<p>{t('entry.oauth.removing', { client: client.client_name })}</p>
					</div>
				</div>
			</section>

			<div className="space-y-2">
				{failed && (
					<p role="alert" className="text-center text-xs text-error">
						{failed === 'allow'
							? t('entry.oauth.connectFailed', { client: client.client_name })
							: t('entry.oauth.sendFailed')}
					</p>
				)}
				<Button
					type="button"
					className="w-full"
					disabled={!selected || busy !== null}
					aria-describedby={selected ? undefined : 'allow-helper'}
					onClick={allow}
				>
					{busy === 'allow' ? (
						<output className="inline-flex items-center gap-2">
							<Spinner />
							{t('entry.oauth.connecting')}
						</output>
					) : (
						t('entry.oauth.allow')
					)}
				</Button>
				<Button
					type="button"
					variant="outline"
					className="w-full"
					disabled={busy !== null}
					onClick={deny}
				>
					{t('entry.oauth.deny')}
				</Button>
				{!selected && (
					<p id="allow-helper" className="text-center text-xs text-muted-foreground">
						{t('entry.oauth.chooseToContinue')}
					</p>
				)}
			</div>
		</Shell>
	)
}

function AuthorizePage() {
	const params = useMemo(readParams, [])
	const preview = useOauthPreview(params)

	if (preview.isPending) return <CheckingScreen />
	if (preview.isError) {
		return <ErrorView error={errorScreenFor(preview.error)} onRetry={() => preview.refetch()} />
	}
	return <ConsentView preview={preview.data} params={params} />
}
