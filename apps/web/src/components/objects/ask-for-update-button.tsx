import { Button } from '@/components/ui/button'
import { useActors } from '@/hooks/use-actors'
import { useEntityEvents } from '@/hooks/use-events'
import { trackAskForUpdateSent } from '@/lib/analytics'
import { type ObjectResponse, api } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { queryKeys } from '@/lib/query-keys'
import { formatAge } from '@/lib/work-state'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

/** The asked state lasts 24 hours, then the button is available again. */
export const ASKED_WINDOW_MS = 24 * 60 * 60 * 1000

/** The comment text, with the driver's name and how long the object has been quiet. */
export function buildAskForUpdateText(driverName: string, stalledMs: number | null): string {
	const quiet = stalledMs === null ? 'quiet' : `quiet for ${formatAge(stalledMs)}`
	return `Hey ${driverName}, this has been ${quiet}. Can you post a quick update?`
}

interface Asked {
	text: string
	at: number
}

/**
 * Ask for an update, in the stalled banner. One click posts a normal comment from the signed-in
 * person that mentions the driver, through the same comment path as the composer. No new stored
 * data: the asked state is read back from the newest comment by this person that mentions the
 * driver and is under 24 hours old. Hidden when the object has no driver. Used in the stalled banner
 * and in the stalled popover (`showHelper` adds the line under the button there).
 */
export function AskForUpdateButton({
	object,
	workspaceId,
	stalledMs,
	showHelper = false,
}: {
	object: Pick<ObjectResponse, 'id' | 'type' | 'driver'>
	workspaceId: string
	stalledMs: number | null
	showHelper?: boolean
}) {
	const { t } = useTranslation('objects')
	const queryClient = useQueryClient()
	const { data: actors } = useActors(workspaceId)
	const { data: events } = useEntityEvents(workspaceId, object.id)
	const [justAsked, setJustAsked] = useState<Asked | null>(null)
	const me = getStoredActor()?.id
	const driver = actors?.find((a) => a.id === object.driver)

	const post = useMutation({
		mutationFn: (text: string) =>
			api.events.create(workspaceId, {
				entity_id: object.id,
				content: text,
				mentions: object.driver ? [object.driver] : undefined,
			}),
	})

	if (!object.driver || !driver) return null

	// The newest comment of mine that mentions the driver, from the loaded history.
	let asked: Asked | null = justAsked
	for (const e of events ?? []) {
		if (e.action !== 'commented' || e.actorId !== me || !e.createdAt) continue
		const mentions = e.data?.mentions
		if (!Array.isArray(mentions) || !mentions.includes(object.driver)) continue
		const at = Date.parse(e.createdAt)
		if (Number.isNaN(at) || (asked && at <= asked.at)) continue
		asked = { text: String(e.data?.content ?? ''), at }
	}

	if (asked && Date.now() - asked.at < ASKED_WINDOW_MS) {
		const ago = Date.now() - asked.at
		return (
			<span className="flex min-w-0 shrink items-center gap-2 text-[12px] text-muted-foreground">
				<span className="shrink-0 font-semibold text-foreground">
					{ago < 60_000
						? t('askForUpdate.askedNow')
						: t('askForUpdate.askedAgo', { age: formatAge(ago) })}
				</span>
				<span className="hidden min-w-0 truncate md:inline">{asked.text}</span>
			</span>
		)
	}

	const kind = object.type === 'bet' ? 'bet' : 'task'
	const send = () => {
		// A second click while the first is in flight, or inside the 24 hours, posts nothing.
		if (post.isPending) return
		const text = buildAskForUpdateText(driver.name, stalledMs)
		post.mutate(text, {
			onSuccess: () => {
				setJustAsked({ text, at: Date.now() })
				queryClient.invalidateQueries({ queryKey: queryKeys.events.byEntity(object.id) })
				queryClient.invalidateQueries({ queryKey: queryKeys.objects.graph(object.id) })
				trackAskForUpdateSent({ object_type: object.type })
				toast.success(t('askForUpdate.posted', { name: driver.name }))
			},
		})
	}

	const button = (
		<span className="flex shrink-0 items-center gap-2">
			{post.isError && (
				<span role="alert" className="text-[12px] text-error">
					{t('askForUpdate.postFailed')}
				</span>
			)}
			<Button
				size="sm"
				variant="outline"
				onClick={send}
				disabled={post.isPending}
				title={t(`askForUpdate.helper.${kind}`)}
				className="h-7 shrink-0 rounded-lg px-3 text-[12px] font-semibold"
			>
				{post.isError ? t('askForUpdate.tryAgain') : t('askForUpdate.ask')}
			</Button>
		</span>
	)
	if (!showHelper) return button
	return (
		<div className="space-y-1">
			{button}
			<p className="text-[11px] text-muted-foreground">{t(`askForUpdate.helper.${kind}`)}.</p>
		</div>
	)
}
