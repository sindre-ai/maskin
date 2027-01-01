import { BrowserNotificationsToggle } from '@/components/profile/browser-notifications-row'
import { DeleteAccountDialog } from '@/components/profile/delete-account-dialog'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { useActor, useUpdateActor, useUploadActorAvatar } from '@/hooks/use-actors'
import { useWebPush } from '@/hooks/use-web-push'
import { type ActorResponse, ApiError } from '@/lib/api'
import { cn } from '@/lib/cn'
import { errorSentence } from '@/lib/error-sentence'
import { ACTOR_DESCRIPTION_MAX_STORED_LENGTH } from '@maskin/shared'
import { Camera, ChevronRight, Copy } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

const ACCEPTED_MIME = new Set(['image/png', 'image/jpeg'])

/**
 * Your profile — mockup screen `Profile` (v2 line 2518).
 *
 * Three sections: who you are, how your agents should work with you, and the
 * account facts. The mockup's fourth section (Availability) is prototype-only —
 * its rows are hardcoded and its own handler says availability "lives in
 * Settings" — so there is nothing to render it from and it is left out.
 */
export function ProfileView({
	actorId,
	workspaceId,
	workspaceName,
}: {
	actorId: string
	workspaceId: string
	workspaceName: string
}) {
	const { data: actor, isLoading } = useActor(actorId)

	if (isLoading || !actor) {
		return (
			<div className="mx-auto flex max-w-[560px] justify-center py-16">
				<Spinner />
			</div>
		)
	}

	return (
		<div className="mx-auto flex max-w-[560px] flex-col">
			<IdentityHeader actor={actor} workspaceId={workspaceId} workspaceName={workspaceName} />
			<WorkingPreferences actor={actor} workspaceId={workspaceId} />
			<NotificationsSection />
			<AccountSection actor={actor} workspaceId={workspaceId} workspaceName={workspaceName} />
		</div>
	)
}

function IdentityHeader({
	actor,
	workspaceId,
	workspaceName,
}: {
	actor: ActorResponse
	workspaceId: string
	workspaceName: string
}) {
	const { t } = useTranslation('leftovers')
	const upload = useUploadActorAvatar(workspaceId)
	const inputRef = useRef<HTMLInputElement>(null)

	async function handleFile(file: File | undefined) {
		if (!file) return
		if (!ACCEPTED_MIME.has(file.type)) {
			toast.error(t('home.profile.photo.unsupported'))
			return
		}
		try {
			await upload.mutateAsync({ id: actor.id, file })
			toast.success(t('home.profile.photo.updated'))
		} catch (err) {
			toast.error(
				err instanceof ApiError || err instanceof Error
					? err.message
					: t('home.profile.photo.uploadFailed'),
			)
		}
	}

	return (
		<div className="flex items-center gap-[15px]">
			<button
				type="button"
				onClick={() => inputRef.current?.click()}
				title={t('home.profile.photo.upload')}
				aria-label={t('home.profile.photo.upload')}
				className="relative size-12 shrink-0 overflow-hidden rounded-full transition-opacity duration-150 hover:opacity-85"
			>
				<ActorAvatar
					id={actor.id}
					name={actor.name}
					type={actor.type}
					imageUrl={actor.avatar_url ?? undefined}
					className="size-12 text-lg"
				/>
				{/* The camera strip is the only affordance saying the plate is a
				    control — without it a bare initial reads as decoration. */}
				<span className="absolute inset-x-0 bottom-0 grid h-4 place-items-center bg-foreground/55 text-background">
					{upload.isPending ? (
						<Spinner className="size-2.5" />
					) : (
						<Camera aria-hidden="true" className="size-2.5" />
					)}
				</span>
			</button>
			<input
				ref={inputRef}
				type="file"
				accept="image/png,image/jpeg"
				className="hidden"
				onChange={(e) => {
					void handleFile(e.target.files?.[0])
					e.target.value = ''
				}}
			/>
			<div className="min-w-0 flex-1">
				<h1 className="text-xl font-bold tracking-[-0.02em]">{actor.name}</h1>
				<div className="mt-0.5 truncate text-[12.5px] text-muted-foreground">
					{[actor.email, workspaceName].filter(Boolean).join(' · ')}
				</div>
			</div>
		</div>
	)
}

function SectionHeading({
	title,
	note,
	action,
}: { title: string; note?: string; action?: React.ReactNode }) {
	return (
		<div className="mb-2 mt-7 flex items-center gap-2.5">
			<span className="text-sm font-bold">{title}</span>
			{note && <span className="text-[11px] text-muted-foreground">{note}</span>}
			<div className="h-px flex-1 bg-border" />
			{action}
		</div>
	)
}

// The actor's `description` is the field agents already receive on the actor
// record, so it is the honest home for "how to work with me" — no new column,
// and what you write here genuinely reaches them.
function WorkingPreferences({ actor, workspaceId }: { actor: ActorResponse; workspaceId: string }) {
	const { t } = useTranslation('leftovers')
	const updateActor = useUpdateActor(workspaceId)
	const [editing, setEditing] = useState(false)
	const [draft, setDraft] = useState('')
	const saved = actor.description ?? ''

	function startEditing() {
		setDraft(saved)
		setEditing(true)
	}

	// The editor stays open until the write settles, and the draft survives a
	// failure. Closing first — as this did — re-rendered the read view with the
	// *old* text and dropped everything the user had typed, with a generic
	// "try again" that could not succeed if the text was over the limit.
	function save() {
		if (updateActor.isPending) return
		const next = draft.trim()
		if (next === saved) {
			setEditing(false)
			return
		}
		if (next.length > ACTOR_DESCRIPTION_MAX_STORED_LENGTH) {
			toast.error(
				t('home.profile.work.tooLong', {
					length: next.length,
					limit: ACTOR_DESCRIPTION_MAX_STORED_LENGTH,
				}),
			)
			return
		}
		updateActor.mutate(
			{ id: actor.id, data: { description: next } },
			{
				onSuccess: () => {
					setEditing(false)
					toast.success(t('home.profile.work.updated'))
				},
				onError: (err) => toast.error(errorSentence(err, t('home.profile.work.saveFailed'))),
			},
		)
	}

	const paragraphs = saved.split('\n\n').filter((p) => p.trim())

	return (
		<>
			<SectionHeading
				title={t('home.profile.work.title')}
				note={t('home.profile.work.note')}
				action={
					<button
						type="button"
						// Keeping focus in the textarea stops the button's own mousedown
						// from firing `onBlur` — which saved, flipped `editing` to false,
						// and left the click to land on `startEditing()` and re-open the box.
						onMouseDown={(e) => e.preventDefault()}
						onClick={() => (editing ? save() : startEditing())}
						disabled={updateActor.isPending}
						// "Edit" alone is the same name the account rows below already
						// use, so out of context it says nothing about what it edits.
						aria-label={editing ? t('home.profile.work.doneEditing') : t('home.profile.work.edit')}
						className="text-xs font-semibold text-muted-foreground transition-colors duration-150 hover:text-foreground disabled:opacity-60"
					>
						{editing
							? updateActor.isPending
								? t('home.profile.work.saving')
								: t('home.profile.work.done')
							: t('home.profile.work.editShort')}
					</button>
				}
			/>
			{/* Edit is an explicit request to type here, so the caret lands in the
			    box rather than making the reader hunt for it. */}
			{editing ? (
				<Textarea
					autoFocus
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					onBlur={save}
					maxLength={ACTOR_DESCRIPTION_MAX_STORED_LENGTH}
					aria-label={t('home.profile.work.title')}
					className="min-h-[120px] resize-y rounded-xl px-4 py-3.5 text-[13px] leading-[1.65]"
				/>
			) : paragraphs.length > 0 ? (
				<div className="text-[13px] leading-[1.65] text-secondary-foreground">
					{paragraphs.map((p) => (
						<p key={p} className="mb-2.5 text-pretty">
							{p}
						</p>
					))}
				</div>
			) : (
				<p className="text-[13px] leading-[1.65] text-muted-foreground">
					{t('home.profile.work.empty')}
				</p>
			)}
		</>
	)
}

// Hidden unless the server has VAPID keys and this browser has the Push API, so the toggle never
// shows where it cannot work.
function NotificationsSection() {
	const { t } = useTranslation('leftovers')
	const { state } = useWebPush()
	if (state === 'unavailable') return null
	return (
		<>
			<SectionHeading
				title={t('home.profile.notifications.title')}
				note={t('home.profile.notifications.note')}
			/>
			<div className="flex flex-col">
				<AccountRow label={t('home.profile.notifications.label')} first>
					<BrowserNotificationsToggle />
				</AccountRow>
			</div>
		</>
	)
}

function AccountSection({
	actor,
	workspaceId,
	workspaceName,
}: {
	actor: ActorResponse
	workspaceId: string
	workspaceName: string
}) {
	const { t } = useTranslation('leftovers')
	return (
		<>
			<SectionHeading title={t('home.profile.account.title')} />
			<div className="flex flex-col">
				<EditableRow
					label={t('home.profile.account.fullName')}
					value={actor.name}
					actorId={actor.id}
					workspaceId={workspaceId}
					field="name"
					first
				/>
				<EditableRow
					label={t('home.profile.account.email')}
					value={actor.email ?? ''}
					actorId={actor.id}
					workspaceId={workspaceId}
					field="email"
					copyable
				/>
				<AccountRow label={t('home.profile.account.workspace')} value={workspaceName} />
			</div>
			<ActorIdRow id={actor.id} />
			<DeleteAccountRow />
		</>
	)
}

// Support-only detail: still copyable, but out of the main Account list so it does not read as
// something to act on.
function ActorIdRow({ id }: { id: string }) {
	const { t } = useTranslation('leftovers')
	return (
		<div className="mt-3 flex items-center gap-2 text-[11px] text-muted-foreground">
			<span>{t('home.profile.account.actorId')}</span>
			<span className="min-w-0 truncate font-mono">{id}</span>
			<CopyButton value={id} />
		</div>
	)
}

function DeleteAccountRow() {
	const { t } = useTranslation('leftovers')
	const [open, setOpen] = useState(false)

	return (
		<div className="mt-3 border-t border-border">
			<button
				type="button"
				onClick={() => setOpen(true)}
				className="flex w-full items-center justify-between py-3.5 text-left text-[13px] font-medium leading-tight text-destructive"
			>
				{t('home.profile.account.delete')}
				<ChevronRight size={16} aria-hidden className="text-muted-foreground" />
			</button>
			{open && <DeleteAccountDialog open={open} onOpenChange={setOpen} />}
		</div>
	)
}

function AccountRow({
	label,
	value,
	copyable,
	first,
	children,
}: {
	label: string
	value?: string
	copyable?: boolean
	first?: boolean
	children?: React.ReactNode
}) {
	return (
		<div className={cn('flex items-center gap-3 py-2.5', !first && 'border-t border-border')}>
			<span className="min-w-0 flex-1 text-[13px] text-muted-foreground">{label}</span>
			{children ?? (
				<span className="flex-none font-mono text-xs font-semibold text-secondary-foreground">
					{value}
				</span>
			)}
			{copyable && value && <CopyButton value={value} />}
		</div>
	)
}

function EditableRow({
	label,
	value,
	actorId,
	workspaceId,
	field,
	copyable,
	first,
}: {
	label: string
	value: string
	actorId: string
	workspaceId: string
	field: 'name' | 'email'
	copyable?: boolean
	first?: boolean
}) {
	const { t } = useTranslation('leftovers')
	const updateActor = useUpdateActor(workspaceId)
	const [editing, setEditing] = useState(false)
	const [draft, setDraft] = useState(value)

	function commit() {
		setEditing(false)
		const next = draft.trim()
		if (!next || next === value) {
			setDraft(value)
			return
		}
		updateActor.mutate(
			{ id: actorId, data: { [field]: next } },
			{
				onSuccess: () => toast.success(t('home.profile.account.saved', { label })),
				onError: () => {
					setDraft(value)
					toast.error(t('home.profile.account.saveFailed', { label: label.toLowerCase() }))
				},
			},
		)
	}

	return (
		<AccountRow label={label} value={value} copyable={copyable && !editing} first={first}>
			{editing ? (
				<input
					// biome-ignore lint/a11y/noAutofocus: the row was clicked to edit it.
					autoFocus
					value={draft}
					aria-label={label}
					onChange={(e) => setDraft(e.target.value)}
					onBlur={commit}
					onKeyDown={(e) => {
						if (e.key === 'Enter') commit()
						if (e.key === 'Escape') {
							setDraft(value)
							setEditing(false)
						}
					}}
					className="w-[220px] max-w-[50vw] flex-none border-b-[1.5px] border-foreground bg-transparent pb-px text-right font-mono text-xs font-semibold text-foreground outline-none"
				/>
			) : (
				<button
					type="button"
					onClick={() => {
						setDraft(value)
						setEditing(true)
					}}
					// The value is the button's text, so an aria-label naming only the
					// action would drop it for anyone not reading the screen.
					aria-label={t('home.profile.account.editRow', { label: label.toLowerCase(), value })}
					className="-mr-1 flex-none rounded px-1 py-px font-mono text-xs font-semibold text-secondary-foreground transition-colors duration-150 hover:bg-muted"
				>
					{value}
				</button>
			)}
		</AccountRow>
	)
}

function CopyButton({ value }: { value: string }) {
	const { t } = useTranslation('leftovers')
	return (
		<button
			type="button"
			title={t('home.profile.copy.label')}
			aria-label={t('home.profile.copy.label')}
			onClick={() => {
				void navigator.clipboard?.writeText(value)
				toast.success(t('home.profile.copy.done'))
			}}
			className="grid size-6 flex-none place-items-center rounded-md text-border-strong transition-colors duration-150 hover:bg-muted hover:text-foreground"
		>
			<Copy aria-hidden="true" className="size-3" />
		</button>
	)
}
