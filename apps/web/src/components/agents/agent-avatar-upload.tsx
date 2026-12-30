import { ActorAvatar } from '@/components/shared/actor-avatar'
import { Spinner } from '@/components/ui/spinner'
import { useUploadActorAvatar } from '@/hooks/use-actors'
import { useWorkspaceMembers } from '@/hooks/use-workspaces'
import { type ActorResponse, ApiError } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { ImageUp } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const ACCEPTED_MIME = new Set(['image/png', 'image/jpeg'])
const ACCEPT_ATTR = 'image/png,image/jpeg'

// Wrapping types (avatar_url arrives via T3's updateActorSchema extension).
// Falls back to undefined until that lands; TS-safe access.
function readAvatarUrl(agent: ActorResponse): string | undefined {
	const url = (agent as unknown as { avatar_url?: unknown }).avatar_url
	return typeof url === 'string' && url.length > 0 ? url : undefined
}

export function isCurrentActorAdmin(
	members: { actorId: string; role?: string }[] | undefined,
): boolean {
	const actorId = getStoredActor()?.id
	if (!actorId || !members) return false
	const member = members.find((m) => m.actorId === actorId)
	if (!member) return false
	return member.role === 'admin' || member.role === 'owner'
}

export function AgentAvatarUpload({
	agent,
	workspaceId,
}: {
	agent: ActorResponse
	workspaceId: string
}) {
	const { t } = useTranslation('agents')
	const { data: members } = useWorkspaceMembers(workspaceId)
	const isAdmin = isCurrentActorAdmin(members)
	const uploadMutation = useUploadActorAvatar(workspaceId)
	const inputRef = useRef<HTMLInputElement>(null)
	const [error, setError] = useState<string | null>(null)
	const [isDragging, setIsDragging] = useState(false)
	const avatarUrl = readAvatarUrl(agent)

	const submit = useCallback(
		async (file: File) => {
			setError(null)
			if (!ACCEPTED_MIME.has(file.type)) {
				setError(t('agentAvatar.onlyImages'))
				return
			}
			try {
				await uploadMutation.mutateAsync({ id: agent.id, file })
			} catch (err) {
				if (err instanceof ApiError || err instanceof Error) setError(err.message)
				else setError(t('agentAvatar.uploadFailed'))
			}
		},
		[uploadMutation, agent.id, t],
	)

	const handlePick = useCallback(() => inputRef.current?.click(), [])

	const handleInputChange = useCallback(
		(e: React.ChangeEvent<HTMLInputElement>) => {
			const file = e.target.files?.[0]
			e.target.value = ''
			if (file) void submit(file)
		},
		[submit],
	)

	const isUploading = uploadMutation.isPending

	// Non-admins still see the avatar preview — they just can't upload.
	if (!isAdmin) {
		return (
			<div className="mb-4">
				<ActorAvatar
					name={agent.name}
					type={agent.type}
					size="md"
					id={agent.id}
					imageUrl={avatarUrl}
					initials={agent.initials}
				/>
			</div>
		)
	}

	return (
		<div
			className={cn(
				'mb-4 flex items-start gap-3 rounded-lg border-2 border-dashed p-3 transition-colors',
				isDragging ? 'border-brand bg-brand-subtle' : 'border-transparent',
			)}
			onDragOver={(e) => {
				e.preventDefault()
				if (!isUploading) setIsDragging(true)
			}}
			onDragLeave={() => setIsDragging(false)}
			onDrop={(e) => {
				e.preventDefault()
				setIsDragging(false)
				if (isUploading) return
				const file = e.dataTransfer.files?.[0]
				if (file) void submit(file)
			}}
		>
			<div className="relative shrink-0">
				<ActorAvatar
					name={agent.name}
					type={agent.type}
					size="md"
					id={agent.id}
					imageUrl={avatarUrl}
					initials={agent.initials}
				/>
				{isUploading && (
					<div className="absolute inset-0 flex items-center justify-center rounded-full bg-background/70">
						<Spinner className="h-4 w-4" />
					</div>
				)}
			</div>

			<div className="flex min-w-0 flex-1 flex-col gap-1">
				<button
					type="button"
					onClick={handlePick}
					disabled={isUploading}
					className={cn(
						'inline-flex min-h-11 items-center gap-1.5 self-start rounded-md px-2 py-1 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50',
					)}
					aria-label={t('agentAvatar.upload')}
				>
					<ImageUp size={14} />
					<span>
						{isUploading
							? t('agentAvatar.uploading')
							: avatarUrl
								? t('agentAvatar.replace')
								: t('agentAvatar.upload')}
					</span>
				</button>
				<p className="text-xs text-muted-foreground">
					{isDragging ? t('agentAvatar.drop') : t('agentAvatar.hint')}
				</p>
				{error && <p className="text-xs text-error">{error}</p>}
			</div>

			<input
				ref={inputRef}
				type="file"
				accept={ACCEPT_ATTR}
				className="hidden"
				onChange={handleInputChange}
			/>
		</div>
	)
}
