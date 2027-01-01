import { useWhatsNew } from '@/hooks/use-whats-new'
import { formatWhatsNewDate } from '@/lib/whats-new'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/** Left-nav card announcing the newest change; dismissed per entry, remembered in this browser. */
export function WhatsNewCard() {
	const { entry, dismiss } = useWhatsNew()
	const { t, i18n } = useTranslation('leftovers')
	if (!entry) return null

	// An entry written in English only (no wording filed for it yet) shows its own English.
	const field = (name: 'title' | 'body') => {
		const key = `entry.whatsNew.${entry.id}.${name}`
		return i18n.exists(key, { ns: 'leftovers' }) ? t(key) : entry[name]
	}

	return (
		<section
			aria-label={t('entry.whatsNew.label')}
			className="mb-3 flex flex-col gap-1.5 rounded-xl bg-background py-3 pr-3 pl-3.5 shadow-sm ring-1 ring-border group-data-[collapsible=icon]:hidden"
		>
			<div className="flex items-center gap-2">
				<span className="flex-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
					{t('entry.whatsNew.label')}
				</span>
				<button
					type="button"
					onClick={dismiss}
					aria-label={t('entry.whatsNew.dismiss')}
					title={t('entry.whatsNew.dismiss')}
					className="grid size-5 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-sidebar-accent max-md:size-11"
				>
					<X aria-hidden="true" className="size-2.5" />
				</button>
			</div>
			<p className="text-[13px] font-semibold leading-snug text-foreground">{field('title')}</p>
			<p className="text-xs leading-snug text-muted-foreground">{field('body')}</p>
			<p className="text-[11.5px] text-muted-foreground">{formatWhatsNewDate(entry.date)}</p>
		</section>
	)
}
