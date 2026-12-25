import type { InstalledLoopRow } from '@/lib/api'
import { useTranslation } from 'react-i18next'

/** The state line under an installed marketplace flow's title: managed or forked, and a newer
 * version when one exists. Managed flows take new versions on their own; forks only get a notice. */
export function InstalledFlowStatus({ install }: { install: InstalledLoopRow }) {
	const { t } = useTranslation('agents')
	const locked = install.isLocked
	const state = locked
		? t('flow.installed.managed', { version: install.installedVersion })
		: t('flow.installed.forked', { version: install.installedVersion })
	const update = !install.hasUpdate
		? null
		: locked
			? t('flow.installed.updateManaged', { available: install.availableVersion })
			: t('flow.installed.updateFork', {
					available: install.availableVersion,
					version: install.installedVersion,
				})

	return (
		<p className="mt-1 text-[13px] leading-[1.55] text-muted-foreground">
			{state}
			{update ? <span className="text-foreground"> · {update}</span> : null}
		</p>
	)
}
