// import { TeachDialog } from '@/components/desktop/teach-dialog'
import { DesktopClipboardButtons } from '@/components/desktop/desktop-clipboard-buttons'
import { EmptyState } from '@/components/shared/empty-state'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useConnectDesktop } from '@/hooks/use-desktop'
import { type TeachingStatus, useDesktopTeaching } from '@/hooks/use-desktop-teaching'
import { cn } from '@/lib/cn'
import type { ComputerViewFlow } from '@/lib/computer-view-flow'
import { API_ORIGIN } from '@/lib/constants'
import {
	COPY_WINDOW_MS,
	attachClipboardShortcuts,
	createCopyArming,
	noNewCopy,
	takeRemoteCopy,
} from '@/lib/desktop-clipboard'
import { KEYBOARD_SENTINEL, SPECIAL_KEYS, diffTyped, keysymForChar } from '@/lib/desktop-keyboard'
import i18n from '@/lib/i18n'
import type RfbClient from '@novnc/novnc/lib/rfb'
import { Eye, Keyboard, Maximize2, MousePointer2, RefreshCw, Square } from 'lucide-react'
import { type SetStateAction, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

type Phase = 'starting' | 'connecting' | 'connected' | 'disconnected' | 'error'

// Minimal view of the noVNC RFB instance we hold on to.
interface RfbHandle {
	viewOnly: boolean
	disconnect: () => void
	focus: () => void
	clipboardPasteFrom: (text: string) => void
	sendKey: (keysym: number, code: string | null, down?: boolean) => void
}

const STATUS_KEY: Record<Phase, string> = {
	starting: 'home.desktop.status.starting',
	connecting: 'home.desktop.status.connecting',
	connected: 'home.desktop.status.connected',
	disconnected: 'home.desktop.status.disconnected',
	error: 'home.desktop.status.error',
}

// A phone's main pointer is a finger: there is no hardware keyboard to type with, so the
// viewer offers the on-screen one.
function isTouchDevice(): boolean {
	return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
}

function formatElapsed(ms: number): string {
	const total = Math.floor(ms / 1000)
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

function DesktopStatus({
	phase,
	teaching,
	elapsedMs,
	agentName,
}: {
	phase: Phase
	teaching: TeachingStatus
	elapsedMs: number
	agentName: string | null
}) {
	const { t } = useTranslation('leftovers')
	if (teaching !== 'idle') {
		return (
			<p
				className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted-foreground"
				aria-live="polite"
			>
				{teaching === 'recording' ? (
					<span
						aria-hidden="true"
						className="size-1.5 shrink-0 animate-pulse rounded-full bg-destructive"
					/>
				) : (
					<Spinner className="shrink-0" />
				)}
				<span className="truncate">
					{teaching === 'recording'
						? agentName
							? t('home.desktop.status.recordingTeaching', {
									elapsed: formatElapsed(elapsedMs),
									name: agentName,
								})
							: t('home.desktop.status.recording', { elapsed: formatElapsed(elapsedMs) })
						: t('home.desktop.status.sending', {
								name: agentName ?? t('home.desktop.status.theAgent'),
							})}
				</span>
			</p>
		)
	}
	const busy = phase === 'starting' || phase === 'connecting'
	return (
		<p
			className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted-foreground"
			aria-live="polite"
		>
			{busy && <Spinner className="shrink-0" />}
			{phase === 'connected' && (
				<span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-primary" />
			)}
			<span className="truncate">{t(STATUS_KEY[phase])}</span>
		</p>
	)
}

/**
 * Live view of ONE agent's computer, with its own toolbar (status, Teach a task,
 * Take over). View-only until the user takes over, so watching an agent work can
 * never nudge it by accident. The ticket from connect is single-use, so every
 * (re)connect asks for a fresh one. Used inline on the agent page and again,
 * larger, in the expanded popup: pass the Expand / Close button as `toolbarEnd`.
 */
export function DesktopViewer({
	workspaceId,
	agentId,
	toolbarEnd,
	variant = 'inline',
	onOpen,
	onOpenAgent,
	flow,
	controlling: controllingProp,
	onControllingChange,
}: {
	workspaceId: string
	/** Whose computer this is: every agent has its own. */
	agentId: string
	/** Rendered at the far end of the toolbar (the Expand / Close button). */
	toolbarEnd?: React.ReactNode
	/**
	 * `inline`: toolbar above the picture. `preview`: just the picture, for a card that opens
	 * the popup. `immersive`: the popup, controls sit in a top row above the picture, next to `toolbarEnd`.
	 */
	variant?: 'inline' | 'preview' | 'immersive'
	/** `preview` only: what clicking the live picture does (open the popup). */
	onOpen?: () => void
	/** Where "View agent" goes after a recording is sent. Optional: needs the router. */
	onOpenAgent?: (agentId: string) => void
	/** The analytics flow of this view: it reports mode changes only (opened by the parent). */
	flow?: ComputerViewFlow
	/**
	 * Hand the take-over switch to the parent, so a control line outside the viewer can read and
	 * flip it. Both go together: without them the viewer keeps the switch to itself.
	 */
	controlling?: boolean
	onControllingChange?: (controlling: boolean) => void
}) {
	const { t } = useTranslation('leftovers')
	const targetRef = useRef<HTMLDivElement>(null)
	const rfbRef = useRef<RfbHandle | null>(null)
	const [phase, setPhase] = useState<Phase>('starting')
	const [error, setError] = useState<string | null>(null)
	const [ownControlling, setOwnControlling] = useState(false)
	const controlling = controllingProp ?? ownControlling
	const controllingRef = useRef(controlling)
	controllingRef.current = controlling
	const onControllingChangeRef = useRef(onControllingChange)
	onControllingChangeRef.current = onControllingChange
	const setControlling = useCallback((next: SetStateAction<boolean>) => {
		const value = typeof next === 'function' ? next(controllingRef.current) : next
		if (onControllingChangeRef.current) onControllingChangeRef.current(value)
		else setOwnControlling(value)
	}, [])
	const [attempt, setAttempt] = useState(0)
	// What the computer last copied, for the Copy button.
	const [remoteText, setRemoteText] = useState('')
	// Set by Ctrl/Cmd+C: until then, the computer's clipboard is not the person's to take.
	const [copyArming] = useState(() => createCopyArming())
	// The browser refused to take what the computer copied (Safari): the Copy button steps in.
	const [copyBlocked, setCopyBlocked] = useState(false)
	const [keyboardUp, setKeyboardUp] = useState(false)
	// Runs when the computer has not answered Ctrl/Cmd+C by the end of the window.
	const copyTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	const keyboardRef = useRef<HTMLTextAreaElement>(null)
	const lastTyped = useRef(KEYBOARD_SENTINEL)
	// Set when the person hides the keyboard, so a tap on the picture does not bring it back.
	const keyboardHidden = useRef(false)
	const [touch] = useState(isTouchDevice)
	const { mutateAsync: connectDesktop } = useConnectDesktop(workspaceId, agentId)

	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry trigger, not a value the effect reads.
	useEffect(() => {
		let cancelled = false
		setPhase('starting')
		setError(null)
		// A switch the parent holds may already be on (Take control opened this view): keep it.
		if (!onControllingChangeRef.current) setOwnControlling(false)
		setRemoteText('')
		const startedAt = performance.now()
		let live = false

		void (async () => {
			try {
				const { ticket, path, password } = await connectDesktop()
				if (cancelled) return
				// Loaded on demand: noVNC is only needed on this screen.
				// CommonJS package: depending on interop the class is either the default
				// export or nested one level deeper.
				const mod = (await import('@novnc/novnc/lib/rfb')) as unknown as {
					default: typeof RfbClient | { default: typeof RfbClient }
				}
				const RFB = 'default' in mod.default ? mod.default.default : mod.default
				const target = targetRef.current
				if (cancelled || !target) return

				setPhase('connecting')
				const url = new URL(path, API_ORIGIN || window.location.href)
				url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
				url.searchParams.set('ticket', ticket)

				const rfb = new RFB(target, url.toString(), { credentials: { password } })
				rfb.scaleViewport = true
				rfb.resizeSession = false
				// noVNC defaults to JPEG quality 6, which smears text once the picture is scaled to fit.
				rfb.qualityLevel = 9
				// Take control may have been pressed before this view existed.
				rfb.viewOnly = !controllingRef.current
				rfb.addEventListener('connect', () => {
					if (cancelled) return
					live = true
					flow?.firstFrame(performance.now() - startedAt)
					setPhase('connected')
					if (controllingRef.current) rfb.focus()
				})
				rfb.addEventListener('clipboard', (event) => {
					if (cancelled) return
					const text = event.detail?.text ?? ''
					setRemoteText(text)
					void takeRemoteCopy(copyArming, text).then((result) => {
						if (cancelled || !result) return
						setCopyBlocked(!result.ok)
						if (result.ok)
							toast.success(i18n.t('home.desktop.clipboard.copied', { ns: 'leftovers' }))
						else toast.error(result.message)
					})
				})
				rfb.addEventListener('disconnect', () => {
					if (cancelled) return
					flow?.connectionLost(live)
					rfbRef.current = null
					setControlling(false)
					setPhase((prev) => {
						if (prev === 'connected') return 'disconnected'
						setError(i18n.t('home.desktop.error.connect', { ns: 'leftovers' }))
						return 'error'
					})
				})
				rfbRef.current = rfb
			} catch (err) {
				if (cancelled) return
				setError(
					err instanceof Error
						? err.message
						: i18n.t('home.desktop.error.start', { ns: 'leftovers' }),
				)
				setPhase('error')
			}
		})()

		return () => {
			cancelled = true
			rfbRef.current?.disconnect()
			rfbRef.current = null
		}
	}, [workspaceId, agentId, attempt, connectDesktop, copyArming, flow, setControlling])

	// Take-over started and ended. The flow ends one still running when the view is closed.
	useEffect(() => {
		flow?.takeOver(controlling)
	}, [controlling, flow])

	useEffect(() => {
		const rfb = rfbRef.current
		if (!rfb) return
		rfb.viewOnly = !controlling
		if (controlling) rfb.focus()
		else {
			setRemoteText('')
			setCopyBlocked(false)
			copyArming.disarm()
			keyboardHidden.current = false
		}
	}, [controlling, copyArming])

	// Ctrl/Cmd+V and Ctrl/Cmd+C on the picture, while the person is in control.
	const shortcutsOn = controlling && phase === 'connected'
	useEffect(() => {
		const target = targetRef.current
		if (!shortcutsOn || !target) return
		return attachClipboardShortcuts(target, () => rfbRef.current, {
			onPasteFailed: (message) => toast.error(message),
			onCopyPressed: () => {
				copyArming.arm()
				clearTimeout(copyTimeout.current)
				copyTimeout.current = setTimeout(() => {
					if (!copyArming.waiting()) return
					copyArming.disarm()
					setCopyBlocked(true)
					toast.error(noNewCopy())
				}, COPY_WINDOW_MS + 100)
			},
		})
	}, [shortcutsOn, copyArming])

	useEffect(() => () => clearTimeout(copyTimeout.current), [])

	const busy = phase === 'starting' || phase === 'connecting'
	const failed = phase === 'disconnected' || phase === 'error'
	const teaching = useDesktopTeaching({
		workspaceId,
		targetRef,
		connected: phase === 'connected',
		onControl: setControlling,
		onOpenAgent,
	})
	const recording = teaching.status === 'recording'
	const sending = teaching.status === 'sending'
	// The hidden textarea that raises the phone keyboard exists only while the person is in control.
	const typing = touch && controlling && phase === 'connected'
	// A phone has no Ctrl/Cmd keys, so it keeps both buttons. Elsewhere the keys do the job and
	// Copy appears only when the browser refused to take what the computer copied.
	const clipboardButtons = controlling && (touch || copyBlocked)

	const typeIntoComputer = (e: React.FormEvent<HTMLTextAreaElement>) => {
		const area = e.currentTarget
		const { backspaces, typed } = diffTyped(lastTyped.current, area.value)
		for (let i = 0; i < backspaces; i++)
			rfbRef.current?.sendKey(SPECIAL_KEYS.Backspace, 'Backspace')
		for (const char of typed) rfbRef.current?.sendKey(keysymForChar(char), null)
		// Keep room to delete in, and never let the text grow without end.
		if (area.value.length < 50 || area.value.length > 150) area.value = KEYBOARD_SENTINEL
		lastTyped.current = area.value
	}

	const pressSpecialKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		const keysym = SPECIAL_KEYS[e.key]
		if (!keysym) return
		e.preventDefault()
		rfbRef.current?.sendKey(keysym, e.code || null)
	}

	const toggleKeyboard = () => {
		keyboardHidden.current = keyboardUp
		if (keyboardUp) keyboardRef.current?.blur()
		else keyboardRef.current?.focus()
	}

	const keyboardButton = typing ? (
		<Button
			variant={keyboardUp ? 'secondary' : 'outline'}
			size="sm"
			className={variant === 'immersive' ? 'rounded-full' : undefined}
			aria-label={keyboardUp ? t('home.desktop.keyboard.hide') : t('home.desktop.keyboard.show')}
			// Keeps the textarea focused through the tap, so this reads the real state.
			onMouseDown={(e) => e.preventDefault()}
			onClick={toggleKeyboard}
		>
			<Keyboard size={15} />
		</Button>
	) : null

	const controls =
		phase === 'connected' ? (
			recording ? (
				<Button
					variant="destructive"
					size="sm"
					aria-label={t('home.desktop.stopRecording')}
					onClick={() => void teaching.stop()}
				>
					<Square size={14} />
					<span className="hidden sm:inline">{t('home.desktop.stop')}</span>
				</Button>
			) : (
				<>
					{/* "Teach a task" is switched off until the feature is further developed.
					<Button
						variant="outline"
						size="sm"
						aria-label="Teach a task"
						disabled={sending}
						onClick={teaching.openDialog}
					>
						<GraduationCap size={15} />
						<span className="hidden sm:inline">Teach a task</span>
					</Button>
					*/}
					{clipboardButtons && (
						<DesktopClipboardButtons rfbRef={rfbRef} remoteText={remoteText} copyOnly={!touch} />
					)}
					{keyboardButton}
					<Button
						variant={controlling ? 'default' : 'outline'}
						size="sm"
						aria-label={
							controlling ? t('home.desktop.stopControlling') : t('home.desktop.takeOver')
						}
						disabled={sending}
						onClick={() => setControlling((v) => !v)}
					>
						{controlling ? <Eye size={15} /> : <MousePointer2 size={15} />}
						<span className="hidden sm:inline">
							{controlling ? t('home.desktop.stopControlling') : t('home.desktop.takeOver')}
						</span>
					</Button>
				</>
			)
		) : null

	// The popup's switch, in its top row: what you are doing on the left, the one switch on the right.
	const pill = (
		<div
			role="toolbar"
			aria-label={t('home.desktop.controlsLabel')}
			className="flex h-7 items-center gap-1 rounded-full border bg-card pl-1 sm:h-6 [&_button]:h-7 sm:[&_button]:h-6"
		>
			<span className="flex items-center gap-1.5 px-2 text-sm text-muted-foreground">
				{controlling ? <MousePointer2 size={15} /> : <Eye size={15} />}
				{/* With the copy and paste buttons in the pill, a phone has no room for the words. */}
				<span className={clipboardButtons ? 'max-sm:hidden' : undefined}>
					{controlling ? t('home.desktop.youControl') : t('home.desktop.watching')}
				</span>
			</span>
			{clipboardButtons && (
				<DesktopClipboardButtons
					rfbRef={rfbRef}
					remoteText={remoteText}
					copyOnly={!touch}
					rounded
				/>
			)}
			{keyboardButton}
			<Button
				variant={controlling ? 'secondary' : 'default'}
				size="sm"
				className="rounded-full"
				aria-label={controlling ? t('home.desktop.stopControlling') : t('home.desktop.takeOver')}
				disabled={sending}
				onClick={() => setControlling((v) => !v)}
			>
				{controlling ? t('home.desktop.stop') : t('home.desktop.takeControl')}
			</Button>
		</div>
	)

	return (
		<div className={cn('flex min-w-0 flex-col gap-2', variant === 'immersive' && 'sm:gap-1')}>
			{variant === 'immersive' && (
				// pr-5 (pr-7 on wider screens) leaves room for the dialog's own close button, which sits in this row.
				<div className="flex h-7 items-center justify-end gap-2 pr-5 max-sm:pl-3 max-sm:pr-8 sm:h-6 sm:pr-7">
					{phase === 'connected' && (recording ? controls : pill)}
					{toolbarEnd}
				</div>
			)}
			{variant === 'inline' && (
				<div
					role="toolbar"
					aria-label={t('home.desktop.controlsLabel')}
					className="flex min-w-0 items-center justify-between gap-2"
				>
					<div className="min-w-0">
						<DesktopStatus
							phase={phase}
							teaching={teaching.status}
							elapsedMs={teaching.elapsedMs}
							agentName={teaching.agentName}
						/>
					</div>
					<div className="flex shrink-0 items-center gap-2">
						{controls}
						{toolbarEnd}
					</div>
				</div>
			)}

			<div
				className={cn(
					'group relative aspect-video w-full min-w-0 max-w-full overflow-hidden rounded-lg border bg-muted',
					variant === 'immersive' && 'max-sm:rounded-none max-sm:border-0',
					recording && 'ring-2 ring-destructive',
				)}
				// noVNC swallows touches on the picture, so listen on the way down: a tap while in
				// control brings up the phone keyboard (it has to happen inside the tap to open).
				onTouchEndCapture={() => {
					if (typing && !keyboardHidden.current) keyboardRef.current?.focus()
				}}
			>
				{/* noVNC mounts its canvas into this element and scales it to fit. */}
				<div
					ref={targetRef}
					className={cn(
						// noVNC's own wrapper scrolls when the picture overflows it, and its
						// scrollbars then change the room it fits into: never let it scroll.
						'size-full [&>div]:overflow-hidden!',
						phase !== 'connected' && 'invisible',
					)}
				/>
				{typing && (
					<textarea
						ref={keyboardRef}
						aria-label={t('home.desktop.typeOnComputer')}
						rows={1}
						defaultValue={KEYBOARD_SENTINEL}
						autoCapitalize="off"
						autoCorrect="off"
						autoComplete="off"
						spellCheck={false}
						// 16px: iOS zooms the page in on a smaller field.
						className="absolute left-0 top-0 size-px resize-none text-base opacity-0"
						onFocus={(e) => {
							// Typing starts at the end of the text, so what changes is only what is added.
							e.currentTarget.value = KEYBOARD_SENTINEL
							e.currentTarget.setSelectionRange(KEYBOARD_SENTINEL.length, KEYBOARD_SENTINEL.length)
							lastTyped.current = KEYBOARD_SENTINEL
							setKeyboardUp(true)
						}}
						onBlur={() => setKeyboardUp(false)}
						onInput={typeIntoComputer}
						onKeyDown={pressSpecialKey}
					/>
				)}
				{/* Not on the error state: that card holds a Reconnect button this must not cover. */}
				{variant === 'preview' && onOpen && !failed && (
					<button
						type="button"
						aria-label={t('home.desktop.openInPopup')}
						onClick={onOpen}
						className="absolute inset-0 z-10 flex items-center justify-center focus-visible:outline-none"
					>
						<span className="flex items-center gap-1.5 rounded-full bg-foreground px-4 py-2 text-sm font-medium text-background opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
							<Maximize2 size={15} />
							{t('home.desktop.open')}
						</span>
					</button>
				)}
				{busy && (
					<EmptyState
						className="absolute inset-0 py-0"
						compact
						title={
							phase === 'starting'
								? t('home.desktop.busy.starting')
								: t('home.desktop.busy.almostThere')
						}
						description={phase === 'starting' ? t('home.desktop.busy.firstStart') : undefined}
					/>
				)}
				{failed && (
					<EmptyState
						className="absolute inset-0 py-0"
						compact
						// A closed stream is an idle computer going to sleep, not a fault.
						title={
							phase === 'disconnected'
								? t('home.desktop.failed.idle')
								: t('home.desktop.failed.couldNotOpen')
						}
						description={error ?? undefined}
						action={
							<Button variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>
								<RefreshCw size={15} />
								{phase === 'disconnected'
									? t('home.desktop.failed.wakeUp')
									: t('home.desktop.failed.reconnect')}
							</Button>
						}
					/>
				)}
			</div>
			{/* <TeachDialog
				open={teaching.dialogOpen}
				onOpenChange={teaching.setDialogOpen}
				workspaceId={workspaceId}
				onStart={teaching.start}
			/> */}
		</div>
	)
}
