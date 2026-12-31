import { InlineScopePicker, type ScopeAgent } from '@/components/chat/inline-scope-picker'
import {
	SecretDetectedCard,
	VaultedCard,
	type VaultedPhase,
} from '@/components/chat/secret-detected-card'
import { TranscriptRedactedRow } from '@/components/chat/transcript-redacted-row'
import { useActors } from '@/hooks/use-actors'
import { type RelaunchWatch, useRelaunchProgress } from '@/hooks/use-relaunch-progress'
import { useActiveSessionsForConversation } from '@/hooks/use-sessions'
import { trackEvent } from '@/lib/analytics'
import { ApiError, type ChatCaptureProvider, api } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { scanComposerText } from '@/lib/secret-scanner'
import { type SecretMatch, redactSecrets, redactionMarker } from '@maskin/shared'
import { useQueryClient } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

function providerLabel(t: TFunction, provider: ChatCaptureProvider): string {
	switch (provider) {
		case 'cloudflare':
			return 'Cloudflare'
		case 'github':
			return 'GitHub'
		case 'stripe':
			return 'Stripe'
		case 'slack':
			return 'Slack'
		case 'openai-style':
			return t('secretCaptureFlow.apiKey')
	}
}

/** What the key is called until the person renames it: "API key", never "API key key". */
function defaultKeyName(t: TFunction, provider: ChatCaptureProvider): string {
	switch (provider) {
		case 'cloudflare':
			return t('secretCaptureFlow.cloudflareToken')
		case 'github':
			return t('secretCaptureFlow.githubToken')
		case 'stripe':
			return t('secretCaptureFlow.stripeKey')
		case 'slack':
			return t('secretCaptureFlow.slackToken')
		case 'openai-style':
			return t('secretCaptureFlow.apiKey')
	}
}

/** The scanner's card copy ("a Stripe secret key") in the interface language. */
function matchDescription(t: TFunction, match: SecretMatch): string {
	switch (match.patternId) {
		case 'stripe':
			return t('secretCaptureFlow.descStripe')
		case 'cloudflare':
			return t('secretCaptureFlow.descCloudflare')
		case 'github':
			return t('secretCaptureFlow.descGithub')
		case 'slack':
			return t('secretCaptureFlow.descSlack')
		case 'openai-style':
			return t('secretCaptureFlow.descApiKey')
		case 'cf-ray':
		case 'long-blob':
			return t('secretCaptureFlow.descLongString')
		default:
			return match.description
	}
}

/** First and last characters only: the whole value never renders. */
export function maskSecret(value: string): string {
	const head = /^[A-Za-z]+[_-]/.exec(value)?.[0] ?? value.slice(0, 3)
	return `${head}…${value.slice(-4)}`
}

type Stage = 'detected' | 'scope'

interface VaultRecord {
	integrationId: string
	name: string
	agentCount: number
	marker: string
	undoExpiresAt: number
	phase: VaultedPhase
	/** False when the session that held the key could not be stopped on undo. */
	sessionEnded: boolean
}

export interface SecretCaptureFlowProps {
	workspaceId: string
	/** What the user typed, secret included. Lives in memory only, never storage. */
	content: string
	matches: SecretMatch[]
	/** The live session to vault into. Null on a composer with no session. */
	capture: { sessionId: string; conversationId?: string; agent: ScopeAgent } | null
	agentName: string
	/** The agent is restarting after an earlier vault: vaulting another secret waits for it. */
	restarting?: boolean
	/** Sends the final (redacted or as-is) body. */
	onSend: (content: string) => Promise<void>
	/** Drop the message. */
	onCancel: () => void
	/** Keep the text, close the card. */
	onEdit: () => void
	/** The decision is made. keepReceipts: vaulted cards (with Undo) stay on screen. */
	onDone: (keepReceipts: boolean) => void
	/** "Not a secret": mute these pattern ids for the session. */
	onMute: (patternIds: string[]) => void
}

/**
 * Drives the card the composer guard opens: detect, then scope, then vaulted. Enter
 * in the composer or the name input never vaults; only the primary button does.
 */
export function SecretCaptureFlow({
	workspaceId,
	content,
	matches,
	capture: liveCapture,
	agentName,
	restarting = false,
	onSend,
	onCancel,
	onEdit,
	onDone,
	onMute,
}: SecretCaptureFlowProps) {
	const { t } = useTranslation('chats')
	const queryClient = useQueryClient()
	// Vaulting stops the session this card was opened for, so the live capture target goes
	// away mid-flow. The card keeps the one it started with: the server only needs the
	// session id, which outlives the session.
	const [capture] = useState(liveCapture)
	const high = useMemo(() => matches.filter((m) => m.confidence === 'high'), [matches])
	const target = high[0] ?? null
	const provider = (target?.provider ?? null) as ChatCaptureProvider | null

	const [stage, setStage] = useState<Stage>('detected')
	const [current, setCurrent] = useState({ content, high })
	const [name, setName] = useState('')
	const [selected, setSelected] = useState<Set<string>>(
		() => new Set(capture ? [capture.agent.id] : []),
	)
	const [busy, setBusy] = useState(false)
	// Vaulted and sent: only the receipts (with Undo) stay on screen.
	const [finished, setFinished] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const [vaults, setVaults] = useState<VaultRecord[]>([])
	const [undoingId, setUndoingId] = useState<string | null>(null)
	const [retryingId, setRetryingId] = useState<string | null>(null)
	const [cardError, setCardError] = useState<string | null>(null)
	const [now, setNow] = useState(() => Date.now())
	// The redacted message of a vault whose relaunch failed. It is held back until Retry
	// stops the old session, because the message is what respawns it.
	const withheld = useRef<string | null>(null)
	const [watch, setWatch] = useState<(RelaunchWatch & { integrationId: string }) | null>(null)
	const { data: conversationSessions } = useActiveSessionsForConversation(
		workspaceId,
		capture?.conversationId ?? null,
	)
	const progress = useRelaunchProgress(workspaceId, watch)
	// Every session the conversation has right now, and the same set frozen when the vault
	// (or Retry) went out. A relaunch is watched for the session that is not in the frozen one.
	const sessionIds = useMemo(
		() => new Set((conversationSessions ?? []).map((x) => x.id)),
		[conversationSessions],
	)
	const sessionIdsNow = useRef<ReadonlySet<string>>(sessionIds)
	sessionIdsNow.current = sessionIds
	const sessionIdsAtRelaunch = useRef<ReadonlySet<string>>(new Set())

	const { data: actors } = useActors(workspaceId, { enabled: !!capture })
	const otherAgents = useMemo(
		() =>
			(actors ?? [])
				.filter((a) => a.type === 'agent' && a.id !== capture?.agent.id)
				.map((a) => ({ id: a.id, name: a.name })),
		[actors, capture?.agent.id],
	)

	// A fresh scan result (another secret left in the message) restarts the name.
	const currentTarget = current.high[0] ?? null
	const currentProvider = (currentTarget?.provider ?? null) as ChatCaptureProvider | null
	useEffect(() => {
		if (currentProvider) setName(defaultKeyName(t, currentProvider))
	}, [currentProvider, t])

	// Ticks only while an undo window is open, so the button disappears on time.
	const nextExpiry = Math.max(
		0,
		...vaults.filter((v) => v.phase !== 'undone').map((v) => v.undoExpiresAt),
	)
	useEffect(() => {
		if (nextExpiry <= Date.now()) return
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [nextExpiry])

	const clearResuming = useCallback((integrationId: string) => {
		setWatch((w) => (w?.integrationId === integrationId ? null : w))
		setVaults((prev) =>
			prev.map((v) =>
				v.integrationId === integrationId && v.phase === 'resuming' ? { ...v, phase: 'live' } : v,
			),
		)
	}, [])
	useEffect(() => {
		if (progress && watch) clearResuming(watch.integrationId)
	}, [progress, watch, clearResuming])

	/** The marker message is out and the old session is gone: the new session is on its way. */
	const startResuming = useCallback(
		(integrationId: string) => {
			setVaults((prev) =>
				prev.map((v) => (v.integrationId === integrationId ? { ...v, phase: 'resuming' } : v)),
			)
			if (!capture?.conversationId) return
			setWatch({
				integrationId,
				conversationId: capture.conversationId,
				agentId: capture.agent.id,
				knownSessionIds: sessionIdsAtRelaunch.current,
			})
		},
		[capture],
	)

	const sendBody = useCallback(
		async (body: string) => {
			try {
				await onSend(body)
				return true
			} catch (err) {
				setError(
					err instanceof Error
						? t('secretCaptureFlow.savedButNotSentWithReason', { message: err.message })
						: t('secretCaptureFlow.failedToSend'),
				)
				return false
			}
		},
		[onSend, t],
	)

	const vault = useCallback(
		async (grants: 'selected' | 'none') => {
			if (!capture || !currentTarget || !currentProvider) return
			setBusy(true)
			setError(null)
			const displayName = name.trim()
			sessionIdsAtRelaunch.current = sessionIdsNow.current
			try {
				const res = await api.integrations.chatCapture(workspaceId, {
					sessionId: capture.sessionId,
					providerMode: 'byo_apikey',
					detectedProvider: currentProvider,
					displayName,
					rawSecret: currentTarget.value,
					agentIds: grants === 'none' ? [] : [...selected],
				})
				queryClient.invalidateQueries({ queryKey: queryKeys.integrations.all(workspaceId) })
				const marker = redactionMarker(currentTarget.value, displayName)
				setVaults((prev) => [
					...prev,
					{
						integrationId: res.integrationId,
						name: displayName,
						agentCount: grants === 'none' ? 0 : selected.size,
						marker,
						undoExpiresAt: res.undoExpiresAt ? new Date(res.undoExpiresAt).getTime() : 0,
						phase: res.relaunch === 'failed' ? 'failed' : 'live',
						sessionEnded: true,
					},
				])
				const redacted = redactSecrets(current.content, [currentTarget], displayName)
				const remaining = scanComposerText(redacted, { workspaceId }).filter(
					(m) => m.confidence === 'high',
				)
				if (remaining.length > 0) {
					// Another secret is still in the message: vault it too before anything sends.
					setCurrent({ content: redacted, high: remaining })
					setStage('detected')
					return
				}
				if (res.relaunch === 'failed') {
					// The old session is still running without the key. The message is what
					// respawns a session, so hold it until Retry has stopped the old one.
					withheld.current = redacted
					setFinished(true)
					onDone(true)
					return
				}
				if (await sendBody(redacted)) {
					setFinished(true)
					onDone(true)
					startResuming(res.integrationId)
				}
			} catch (err) {
				setError(
					err instanceof ApiError
						? t('secretCaptureFlow.couldntVaultWithReason', { message: err.message })
						: t('secretCaptureFlow.couldntVault'),
				)
			} finally {
				setBusy(false)
			}
		},
		[
			capture,
			currentTarget,
			currentProvider,
			name,
			workspaceId,
			selected,
			current.content,
			queryClient,
			sendBody,
			onDone,
			startResuming,
			t,
		],
	)

	const sendAsIs = useCallback(async () => {
		setBusy(true)
		setError(null)
		trackEvent('keychain_secret_false_positive_reported', {
			pattern_id: matches[0]?.patternId ?? null,
		})
		onMute(matches.map((m) => m.patternId))
		try {
			await onSend(content)
			onDone(false)
		} catch (err) {
			setError(err instanceof Error ? err.message : t('secretCaptureFlow.failedToSend'))
		} finally {
			setBusy(false)
		}
	}, [content, matches, onDone, onMute, onSend, t])

	const undo = useCallback(
		async (record: VaultRecord) => {
			setUndoingId(record.integrationId)
			setCardError(null)
			try {
				const res = await api.integrations.undo(record.integrationId, workspaceId)
				withheld.current = null
				setWatch((w) => (w?.integrationId === record.integrationId ? null : w))
				setVaults((prev) =>
					prev.map((v) =>
						v.integrationId === record.integrationId
							? { ...v, phase: 'undone', sessionEnded: res.sessionEnded }
							: v,
					),
				)
				queryClient.invalidateQueries({ queryKey: queryKeys.integrations.all(workspaceId) })
			} catch {
				setCardError(t('secretCaptureFlow.couldntUndo'))
			} finally {
				setUndoingId(null)
			}
		},
		[queryClient, workspaceId, t],
	)

	/** Retry on 7c-3: repeat stop and wait; on success send the held message, which respawns. */
	const retry = useCallback(
		async (record: VaultRecord) => {
			setRetryingId(record.integrationId)
			setCardError(null)
			sessionIdsAtRelaunch.current = sessionIdsNow.current
			try {
				const res = await api.integrations.relaunch(record.integrationId, workspaceId)
				if (res.relaunch === 'failed') return
				const body = withheld.current
				if (body === null || (await sendBody(body))) {
					withheld.current = null
					if (body === null) {
						setVaults((prev) =>
							prev.map((v) =>
								v.integrationId === record.integrationId ? { ...v, phase: 'live' } : v,
							),
						)
					} else {
						startResuming(record.integrationId)
					}
				}
			} catch {
				// Same state as a failed stop: the line stays and Retry is offered again.
			} finally {
				setRetryingId(null)
			}
		},
		[workspaceId, sendBody, startResuming],
	)

	const toggle = useCallback((id: string) => {
		setSelected((prev) => {
			const next = new Set(prev)
			if (next.has(id)) next.delete(id)
			else next.add(id)
			return next
		})
	}, [])

	const vaultedCards = vaults.map((v) => (
		<div key={v.integrationId} className="flex flex-col gap-2">
			<TranscriptRedactedRow workspaceId={workspaceId} removed={v.phase === 'undone'} />
			<VaultedCard
				credentialName={v.name}
				workspaceId={workspaceId}
				integrationId={v.integrationId}
				agentCount={v.agentCount}
				agentName={agentName}
				phase={v.phase}
				undoAvailable={v.undoExpiresAt > now}
				undoing={undoingId === v.integrationId}
				retrying={retryingId === v.integrationId}
				sessionEnded={v.sessionEnded}
				error={cardError}
				onUndo={() => undo(v)}
				onRetry={() => retry(v)}
			/>
		</div>
	))

	if (finished) return <>{vaultedCards}</>

	if (stage === 'scope' && capture && currentProvider) {
		return (
			<div className="flex flex-col gap-2">
				{vaultedCards}
				<div
					className="rounded-xl border border-border bg-muted/40 p-4"
					onKeyDown={(e) => {
						if (e.key === 'Escape' && !busy) {
							e.preventDefault()
							onCancel()
						}
					}}
				>
					<InlineScopePicker
						credentialName={name}
						onCredentialNameChange={setName}
						service={providerLabel(t, currentProvider)}
						sessionAgent={capture.agent}
						otherAgents={otherAgents}
						selectedIds={selected}
						onToggle={toggle}
						busy={busy}
						error={error}
						onSaveUnassigned={() => vault('none')}
						onVault={() => vault('selected')}
					/>
				</div>
			</div>
		)
	}

	const isHigh = current.high.length > 0
	const shown = isHigh ? current.high[0] : matches[0]
	if (!shown) return <>{vaultedCards}</>
	const extra = current.high.length - 1
	return (
		<div className="flex flex-col gap-2">
			{vaultedCards}
			<SecretDetectedCard
				variant={isHigh ? 'high' : 'low'}
				diagnostic={
					isHigh
						? extra > 0
							? t('secretCaptureFlow.looksLikeWithMore', {
									description: matchDescription(t, shown),
									count: extra,
								})
							: t('secretCaptureFlow.looksLike', { description: matchDescription(t, shown) })
						: t('secretCaptureFlow.looksLikeLower', { description: matchDescription(t, shown) })
				}
				mask={maskSecret(shown.value)}
				service={currentProvider ? providerLabel(t, currentProvider) : undefined}
				agentName={agentName}
				canVault={!!capture && isHigh}
				restarting={restarting}
				busy={busy}
				error={error}
				onVault={() => setStage('scope')}
				onSendAsIs={sendAsIs}
				onEdit={onEdit}
				onCancel={onCancel}
			/>
		</div>
	)
}
