import { CustomExtensionsSection } from '@/components/extensions/custom-extensions-section'
import { ExtensionsManager } from '@/components/extensions/extensions-manager'
import { RouteError } from '@/components/shared/route-error'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/settings/extensions/')({
	component: ExtensionsPage,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function ExtensionsPage() {
	const { t } = useTranslation('area')
	return (
		<div className="max-w-[580px]">
			<p className="mb-3 text-xs leading-relaxed text-muted-foreground">
				{t('extensions.page.intro')}
			</p>
			<ExtensionsManager />
			<CustomExtensionsSection />
		</div>
	)
}
