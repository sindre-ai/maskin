import { isCurrentActorAdmin } from '@/components/agents/agent-avatar-upload'
import {
	AgentStatusPill,
	type PortraitStatus,
	agentAvatarStatus,
} from '@/components/agents/agent-portrait-card'
import { ActorAvatar, getActorInitials } from '@/components/shared/actor-avatar'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { useUpdateActor, useUploadActorAvatar } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useLoops } from '@/hooks/use-loops'
import { useWorkspaceMembers } from '@/hooks/use-workspaces'
import type { ActorResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { useWorkspace } from '@/lib/workspace-context'
import { ACTOR_DESCRIPTION_MAX_LENGTH, ACTOR_INITIALS_MAX_LENGTH } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import { Camera } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

export function AgentDetailHeader({
	agent,
	portrait,
}: {
	agent: ActorResponse
	/** Derived once by the detail view, which also owns the run/pause action it
	 *  publishes to the nav row (mockup 2351). */
	portrait: PortraitStatus
}) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const updateActor = useUpdateActor(workspaceId)
	const { data: members } = useWorkspaceMembers(workspaceId)
	const { data: loops } = useLoops(workspaceId)
	const canChangeAvatar = isCurrentActorAdmin(members)
	// A loop-managed agent's identity is owned by its loop — fork to edit.
	const isManaged = !!agent.installedLoopId

	const outcome = agent.description?.trim() || t('agentDetail.noOutcome')

	// "Works in": the flows this agent runs, A to Z. A row with none is not drawn.
	const flows = useMemo(
		() =>
			(loops ?? [])
				.filter((loop) => loop.agentIds.includes(agent.id))
				.map((loop) => ({ id: loop.id, name: loop.name?.trim() || t('agentDetail.untitledFlow') }))
				.sort((a, b) =>
					a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }),
				),
		[loops, agent.id, t],
	)

	const save = (
		data: { name?: string; description?: string; initials?: string },
		field: 'name' | 'outcome' | 'initials',
	) =>
		updateActor.mutate(
			{ id: agent.id, data },
			{
				onError: () => toast.error(t(`agentDetail.saveFailed.${field}`, { name: agent.name })),
			},
		)

	return (
		<header className="flex items-start gap-4.5 px-1 leading-tight">
			<div className="relative shrink-0">
				<ActorAvatar
					name={agent.name}
					type={agent.type}
					size="xl"
					status={agentAvatarStatus(portrait)}
					className="size-17"
					id={agent.id}
					imageUrl={agent.avatar_url ?? undefined}
					initials={agent.initials}
				/>
				{canChangeAvatar && <AvatarUploadButton actorId={agent.id} name={agent.name} />}
			</div>
			<div className="flex min-w-0 flex-1 flex-col gap-2.5">
				<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
					{/* Named explicitly: the heading's only child is the edit button,
					    and a control contributes its *accessible name* to the name of
					    an ancestor computed from content — so without this the page's
					    one <h1> announces "Edit agent name" instead of the agent's. */}
					<h1
						aria-label={agent.name}
						className="min-w-0 max-w-full truncate text-2xl font-bold tracking-tight text-foreground sm:text-3xl"
					>
						<EditableField
							value={agent.name}
							label={t('agentDetail.fieldName')}
							readOnly={isManaged}
							onSave={(next) => {
								if (next) save({ name: next }, 'name')
							}}
							inputClassName="text-2xl font-bold tracking-tight sm:text-3xl"
						/>
					</h1>
					<span className="text-[13px]">
						<AgentStatusPill status={portrait} pulse />
					</span>
				</div>
				<p className="flex items-baseline gap-1.5 text-[15px] text-muted-foreground">
					<span className="shrink-0 text-muted-foreground">{t('agentDetail.owns')}</span>
					<EditableField
						value={agent.description ?? ''}
						displayValue={outcome}
						label={t('agentDetail.fieldOutcome')}
						readOnly={isManaged}
						maxLength={ACTOR_DESCRIPTION_MAX_LENGTH}
						placeholder={t('agentDetail.outcomePlaceholder')}
						onSave={(next) => save({ description: next }, 'outcome')}
						fill
						className={cn(
							'w-full rounded-none border-b border-dashed border-border text-[15px]',
							agent.description?.trim() ? 'text-foreground' : 'text-muted-foreground',
						)}
						inputClassName="text-[15px]"
					/>
				</p>
				{canChangeAvatar && !isManaged && (
					<p className="flex items-baseline gap-1.5 text-[13px] text-muted-foreground">
						<span className="shrink-0">{t('agentDetail.fieldInitials')}</span>
						<EditableField
							value={agent.initials ?? ''}
							displayValue={
								agent.initials ??
								t('agentDetail.initialsAuto', { initials: getActorInitials(agent.name) })
							}
							label={t('agentDetail.fieldInitials')}
							maxLength={ACTOR_INITIALS_MAX_LENGTH}
							placeholder={t('agentDetail.initialsPlaceholder')}
							onSave={(next) => save({ initials: next }, 'initials')}
							className={agent.initials ? 'text-foreground' : 'text-muted-foreground'}
							inputClassName="w-24 text-[13px]"
						/>
					</p>
				)}
				{flows.length > 0 && (
					<div className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted-foreground">
						<span>{t('agentDetail.worksIn')}</span>
						{flows.map((flow) => (
							<Link
								key={flow.id}
								to="/$workspaceId/loops/$loopId"
								params={{ workspaceId, loopId: flow.id }}
								className="rounded-full border border-border px-3 py-0.5 text-[13px] font-semibold text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							>
								{flow.name}
							</Link>
						))}
					</div>
				)}
			</div>
		</header>
	)
}

/**
 * The camera badge on an actor's avatar, with the hidden file input behind it. The agent page and
 * the person page both draw it; the caller decides whether the viewer may change the picture.
 */
export function AvatarUploadButton({ actorId, name }: { actorId: string; name: string }) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const uploadAvatar = useUploadActorAvatar(workspaceId)
	const avatarInputRef = useRef<HTMLInputElement>(null)
	return (
		<>
			{/* Always visible, not a hover reveal: there is no hover on touch. */}
			<button
				type="button"
				onClick={() => avatarInputRef.current?.click()}
				disabled={uploadAvatar.isPending}
				aria-label={t('agentDetail.changePicture', { name })}
				className="absolute inset-0 flex items-start justify-end rounded-2xl focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed"
			>
				<span className="-mr-1 -mt-1 flex size-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm">
					{uploadAvatar.isPending ? <Spinner className="size-3" /> : <Camera size={12} />}
				</span>
			</button>
			<input
				ref={avatarInputRef}
				type="file"
				accept="image/png,image/jpeg"
				className="hidden"
				onChange={(e) => {
					const file = e.target.files?.[0]
					e.target.value = ''
					if (!file) return
					if (file.type !== 'image/png' && file.type !== 'image/jpeg') {
						toast.error(t('agentAvatar.onlyImages'))
						return
					}
					uploadAvatar.mutate(
						{ id: actorId, file },
						{ onError: (err) => toast.error(err.message || t('agentDetail.uploadPictureFailed')) },
					)
				}}
			/>
		</>
	)
}

/**
 * Click-to-edit text. Reads as plain text until you click it, so the header
 * stays a header — the v2 surfaces show identity, they don't look like a form.
 */
export function EditableField({
	value,
	displayValue,
	label,
	readOnly = false,
	maxLength,
	placeholder,
	onSave,
	className,
	inputClassName,
	fill = false,
}: {
	value: string
	/** What to render when not editing, if it differs from the raw value (e.g. a
	 *  placeholder for an unset outcome). Editing always starts from `value`. */
	displayValue?: string
	label: string
	readOnly?: boolean
	maxLength?: number
	placeholder?: string
	onSave: (next: string) => void
	className?: string
	inputClassName?: string
	/** Takes the rest of the row, so a border on the button runs the full width. */
	fill?: boolean
}) {
	const { t } = useTranslation('agents')
	const [editing, setEditing] = useState(false)
	const [draft, setDraft] = useState(value)
	const canWrite = useCanWrite()

	if (readOnly) return <span className={className}>{displayValue ?? value}</span>

	const commit = () => {
		setEditing(false)
		const next = draft.trim()
		if (next !== value.trim()) onSave(next)
	}

	if (editing) {
		return (
			<Input
				// The field replaces the text the user just clicked — focus follows the click.
				autoFocus
				aria-label={label}
				value={draft}
				maxLength={maxLength}
				placeholder={placeholder}
				onChange={(e) => setDraft(e.target.value)}
				onBlur={commit}
				onKeyDown={(e) => {
					if (e.key === 'Enter') e.currentTarget.blur()
					if (e.key === 'Escape') {
						setDraft(value)
						setEditing(false)
					}
				}}
				className={cn('h-8 w-full min-w-0 px-2 py-0', inputClassName)}
			/>
		)
	}

	return (
		<ViewerTooltip className={fill ? 'flex min-w-0 flex-1' : 'inline-flex min-w-0 max-w-full'}>
			<button
				type="button"
				aria-label={t('agentDetail.editField', { label: label.toLowerCase() })}
				disabled={!canWrite}
				onClick={() => {
					setDraft(value)
					setEditing(true)
				}}
				className={cn(
					'max-w-full truncate rounded-md px-1 py-0.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:hover:bg-transparent',
					className,
				)}
			>
				{displayValue ?? value}
			</button>
		</ViewerTooltip>
	)
}
