import { cn } from '@/lib/cn'
import { useTranslation } from 'react-i18next'

/** Resting heights when the bars stand still (reduced motion), as on the iPhone. */
const BAR_HEIGHTS = ['h-[50%]', 'h-[90%]', 'h-[65%]'] as const
const BAR_DELAYS = ['', '[animation-delay:150ms]', '[animation-delay:300ms]'] as const

/**
 * The one mark for "an agent is working": three bars and the word "Working", in the signal colour.
 * The bars move; under reduced motion they stand still. Screen readers read "Working" once, from
 * the word, and skip the bars. Used on the agent card, the handoff row and the object card.
 */
export function WorkingMark({ className }: { className?: string }) {
	const { t } = useTranslation('chats')
	return (
		<span
			className={cn(
				'inline-flex shrink-0 items-center gap-1.5 font-semibold text-brand',
				className,
			)}
		>
			<span aria-hidden="true" className="inline-flex h-3 items-end gap-[2px]">
				{BAR_HEIGHTS.map((height, index) => (
					<span
						key={height}
						className={cn(
							'w-[2.5px] origin-bottom rounded-[1px] bg-brand motion-safe:h-full motion-safe:animate-working-bars',
							height,
							BAR_DELAYS[index],
						)}
					/>
				))}
			</span>
			{t('chatListV2.working')}
		</span>
	)
}
