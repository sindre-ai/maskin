import { PageHeader } from '@/components/layout/page-header'
import { EditLockToggle } from '@/components/shared/edit-lock-toggle'
import { Skeleton } from '@/components/shared/loading-skeleton'
import { PendingChangeCard } from '@/components/shared/pending-change-card'
import { QueryStateError } from '@/components/shared/query-state'
import { RouteError } from '@/components/shared/route-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { TriggerForm } from '@/components/triggers/trigger-form'
import type { TriggerFormPayload } from '@/components/triggers/trigger-form'
import { Button } from '@/components/ui/button'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useActors } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useDocumentTitle } from '@/hooks/use-document-title'
import {
	readAutoPausedInfo,
	resumeTriggerLabel,
	useSlackAutoResume,
} from '@/hooks/use-slack-auto-resume'
import {
	useCreateTrigger,
	useDeleteTrigger,
	useTrigger,
	useTriggerBackoffUntil,
	useTriggerRegistrationFailed,
	useUpdateTrigger,
} from '@/hooks/use-triggers'
import { trackTriggerUpdated } from '@/lib/analytics'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { Check, MoreHorizontal, Pause, Play, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

export const Route = createFileRoute('/_authed/$workspaceId/triggers/$triggerId')({
	component: TriggerDetailRoute,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function TriggerDetailRoute() {
	const { t } = useTranslation('agents')
	const { triggerId } = Route.useParams()
	const { workspaceId, workspace } = useWorkspace()
	const canWrite = useCanWrite()
	const { data: trigger, isLoading, isError, error, refetch } = useTrigger(triggerId, workspaceId)
	useDocumentTitle(trigger?.name)
	const { data: actors } = useActors(workspaceId)
	const { data: backoffUntil } = useTriggerBackoffUntil(triggerId, workspaceId, {
		enabled: Boolean(trigger),
	})
	const { data: registrationFailed } = useTriggerRegistrationFailed(triggerId, workspaceId, {
		enabled: Boolean(trigger),
	})
	const createTrigger = useCreateTrigger(workspaceId)
	const updateTrigger = useUpdateTrigger(workspaceId)
	const deleteTrigger = useDeleteTrigger(workspaceId)
	// PR D — the auto-paused resume path clears `metadata.auto_paused` and
	// fires `slack.trigger.resumed_from_auto_pause` alongside the enabled=true
	// PATCH. Same hook is used by the red banner button in
	// SlackTriggerSetupStatus so both Resume affordances behave identically.
	const autoResume = useSlackAutoResume(workspaceId)
	const navigate = useNavigate()
	const isCreatedRef = useRef(false)
	// Autosave state is lifted out of the form so `✓ Saved` can sit in the shared
	// top-nav row beside `⋯` and delete (mockup 1586).
	const [showSaved, setShowSaved] = useState(false)
	const handleSavedChange = useCallback((saved: boolean) => setShowSaved(saved), [])

	const agents = (actors ?? []).filter((a) => a.type === 'agent')

	// Once the trigger exists in cache, mark as created
	useEffect(() => {
		if (trigger) isCreatedRef.current = true
	}, [trigger])
	const isCreated = isCreatedRef.current || !!trigger

	if (isLoading && !isCreated) {
		return (
			<div className="max-w-3xl mx-auto space-y-4">
				<Skeleton className="h-8 w-64" />
				<Skeleton className="h-4 w-full max-w-96" />
				<Skeleton className="h-32 w-full" />
			</div>
		)
	}

	// The triggers list fetch failing shouldn't silently drop the user into
	// create mode — that's a real load failure and needs a retry surface.
	if (isError && !isCreated) {
		return (
			<div className="max-w-3xl mx-auto">
				<QueryStateError
					title={t('trigger.detail.loadError')}
					error={error ?? new Error(t('trigger.common.somethingWrong'))}
					onRetry={() => refetch()}
				/>
			</div>
		)
	}

	const handleAutoCreate = async (payload: TriggerFormPayload) => {
		if (isCreatedRef.current || !canWrite) return
		isCreatedRef.current = true
		try {
			await createTrigger.mutateAsync({
				id: triggerId,
				name: payload.name,
				type: payload.type,
				action_prompt: payload.action_prompt,
				target_actor_id: payload.target_actor_id,
				config: payload.config as never,
				enabled: payload.enabled,
			})
			toast.success(t('trigger.detail.created'))
		} catch {
			isCreatedRef.current = false
		}
	}

	// `mutateAsync` so the auto-save indicator resolves on the real outcome — a
	// fire-and-forget `mutate` here reported "✓ Saved" for saves that failed and
	// left the edit un-retryable.
	const handleSave = async (payload: TriggerFormPayload) => {
		if (!canWrite) return
		await updateTrigger.mutateAsync({
			id: triggerId,
			data: {
				name: payload.name,
				type: payload.type,
				action_prompt: payload.action_prompt,
				target_actor_id: payload.target_actor_id,
				config: payload.config as never,
			},
		})
		trackTriggerUpdated({ entity_id: triggerId, entity_type: 'trigger' })
	}

	const handleDelete = () => {
		if (!canWrite) return
		deleteTrigger.mutate(triggerId, {
			onSuccess: () => {
				// `/triggers` now redirects to `/loops`; go straight there so the
				// post-delete navigation doesn't bounce through a redirect.
				navigate({
					to: '/$workspaceId/loops',
					params: { workspaceId },
				})
			},
		})
	}

	const handleToggleEnabled = () => {
		if (!trigger || !canWrite) return
		// PR D — if the trigger is auto-paused by Slack, route through the
		// resume hook so we clear `metadata.auto_paused` + fire the resume
		// PostHog event. A plain user-paused → resume keeps the existing
		// toggle path so `trigger_updated` still fires without the extra
		// resume telemetry / metadata clear.
		if (!trigger.enabled && readAutoPausedInfo(trigger)) {
			autoResume
				.resume(trigger)
				.then(() => trackTriggerUpdated({ entity_id: triggerId, entity_type: 'trigger' }))
				.catch(() => {
					// The mutation surfaces its own error state; swallow here so an
					// unhandled promise rejection doesn't crash the route.
				})
			return
		}
		updateTrigger.mutate(
			{ id: triggerId, data: { enabled: !trigger.enabled } },
			{
				onSuccess: () => trackTriggerUpdated({ entity_id: triggerId, entity_type: 'trigger' }),
			},
		)
	}

	return (
		<>
			<PageHeader
				actions={
					isCreated ? (
						<>
							<span
								aria-live="polite"
								className={`inline-flex items-center gap-1.5 text-[11px] text-muted-foreground transition-opacity duration-200 motion-reduce:transition-none ${
									showSaved ? 'opacity-100' : 'opacity-0'
								}`}
							>
								<Check size={13} />
								{t('trigger.detail.saved')}
							</span>
							<EditLockToggle
								itemLabel="trigger"
								locked={trigger?.metadata?.edit_locked === true}
								pending={updateTrigger.isPending}
								onChange={(next) =>
									updateTrigger.mutate(
										{ id: triggerId, data: { edit_locked: next } },
										{ onError: () => toast.error(t('trigger.detail.lockFailed')) },
									)
								}
							/>
							<DropdownMenu>
								<ViewerTooltip>
									<DropdownMenuTrigger asChild>
										<Button
											variant="ghost"
											size="icon"
											className="h-7 w-7 text-muted-foreground"
											aria-label={t('trigger.detail.more')}
											disabled={!canWrite}
										>
											<MoreHorizontal size={15} />
										</Button>
									</DropdownMenuTrigger>
								</ViewerTooltip>
								<DropdownMenuContent align="end">
									<DropdownMenuItem disabled={!canWrite} onSelect={handleToggleEnabled}>
										{trigger?.enabled ? (
											<>
												<Pause size={14} /> {t('trigger.detail.pause')}
											</>
										) : (
											<>
												<Play size={14} /> {resumeTriggerLabel(trigger)}
											</>
										)}
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
							<ViewerTooltip>
								<Button
									variant="ghost"
									size="icon"
									className="h-7 w-7 text-muted-foreground hover:text-error"
									onClick={handleDelete}
									aria-label={t('trigger.detail.delete')}
									disabled={!canWrite}
								>
									<Trash2 size={15} />
								</Button>
							</ViewerTooltip>
						</>
					) : undefined
				}
			/>
			{isCreated && (
				<div className="mx-auto mb-4 w-full min-w-0 max-w-[700px] px-4 sm:px-0">
					<PendingChangeCard
						kind="trigger"
						id={triggerId}
						locked={trigger?.metadata?.edit_locked === true}
					/>
				</div>
			)}
			<TriggerForm
				workspaceId={workspaceId}
				workspace={workspace}
				agents={agents}
				initialValues={trigger}
				backoffUntil={backoffUntil}
				registrationFailed={registrationFailed}
				onAutoCreate={!isCreated ? handleAutoCreate : undefined}
				onSave={isCreated ? handleSave : undefined}
				onToggleEnabled={isCreated ? handleToggleEnabled : undefined}
				onSavedChange={handleSavedChange}
				isPending={createTrigger.isPending || updateTrigger.isPending}
				error={createTrigger.error || updateTrigger.error}
				isCreated={isCreated}
			/>
		</>
	)
}
