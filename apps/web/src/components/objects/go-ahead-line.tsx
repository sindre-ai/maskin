import { Button } from '@/components/ui/button'
import type { GoAhead } from '@/lib/api'
import { api } from '@/lib/api'
import { cn } from '@/lib/cn'
import { queryKeys } from '@/lib/query-keys'
import { uiLocale } from '@/lib/ui-language'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Trans, useTranslation } from 'react-i18next'
import { toast } from 'sonner'

function formatDate(iso: string): string {
	return new Date(iso).toLocaleDateString(uiLocale(), { day: 'numeric', month: 'short' })
}

/**
 * `<GoAheadLine>` — "Go-ahead from [name], [date]. Take back". It sits on the Done when row. It
 * is a person's yes to keep going on this job without asking for each step, stored on the job.
 * Renders NOTHING when the job has none. Any workspace writer can take it back.
 */
export function GoAheadLine({
	goAhead,
	objectId,
	workspaceId,
	className,
}: {
	goAhead: GoAhead | null | undefined
	objectId: string
	workspaceId: string
	className?: string
}) {
	const { t } = useTranslation('objects')
	const queryClient = useQueryClient()
	const takeBack = useMutation({
		mutationFn: () => api.objects.takeBackGoAhead(objectId, workspaceId),
		onSuccess: () => {
			toast.success(t('detail.doneWhen.takenBack'))
		},
		onError: () => {
			toast.error(t('detail.doneWhen.takeBackFailed'))
		},
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.objects.detail(objectId) })
		},
	})
	if (!goAhead) return null

	return (
		<p
			data-go-ahead
			className={cn(
				'flex flex-wrap items-center gap-x-1.5 text-[11.5px] leading-[1.45] text-muted-foreground',
				className,
			)}
		>
			<span>
				<Trans
					i18nKey="detail.doneWhen.goAhead"
					ns="objects"
					values={{ name: goAhead.granted_by_name, date: formatDate(goAhead.granted_at) }}
					components={{
						name: <span className="font-medium text-foreground" />,
						date: <time dateTime={goAhead.granted_at} />,
					}}
				/>
			</span>
			<Button
				type="button"
				variant="link"
				size="xs"
				className="h-auto p-0 text-[11.5px]"
				disabled={takeBack.isPending}
				onClick={() => takeBack.mutate()}
			>
				{t('detail.doneWhen.takeBack')}
			</Button>
		</p>
	)
}
