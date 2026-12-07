import type { InstalledLoopRow } from '@/lib/api'

/** The state line under an installed marketplace flow's title: managed or forked, and a newer
 * version when one exists. Managed flows take new versions on their own; forks only get a notice. */
export function InstalledFlowStatus({ install }: { install: InstalledLoopRow }) {
	const locked = install.isLocked
	const state = locked
		? `Managed · v${install.installedVersion}`
		: `Forked from v${install.installedVersion}`
	const update = !install.hasUpdate
		? null
		: locked
			? `v${install.availableVersion} is available and will update this flow on its own.`
			: `v${install.availableVersion} of the source is available. Your fork stays at v${install.installedVersion}.`

	return (
		<p className="mt-1 text-[13px] leading-[1.55] text-muted-foreground">
			{state}
			{update ? <span className="text-foreground"> · {update}</span> : null}
		</p>
	)
}
