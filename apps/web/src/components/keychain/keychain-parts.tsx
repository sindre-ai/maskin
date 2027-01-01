import {
	Breadcrumb,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import type { IntegrationResponse } from '@/lib/api'
import { Link } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'

/** Rows the Keychain lists: held by the member (paste or chat), not the registered providers,
 *  and not a key that was undone (the row is kept for the audit chain, the key is gone). */
export function isKeychainCredential(integration: IntegrationResponse): boolean {
	return (
		(integration.providerMode === 'byo_apikey' ||
			integration.providerMode === 'byo_login' ||
			integration.providerMode === 'byo_oauth') &&
		integration.status !== 'undone'
	)
}

export function credentialTypeLabel(
	mode: IntegrationResponse['providerMode'],
	t: TFunction,
): string {
	if (mode === 'byo_oauth') return t('access.keychain.type.oauth')
	return mode === 'byo_login' ? t('access.keychain.type.login') : t('access.keychain.type.apiKey')
}

const PROVIDER_LABELS: Record<string, string> = {
	cloudflare: 'Cloudflare',
	github: 'GitHub',
	stripe: 'Stripe',
	slack: 'Slack',
	'openai-style': 'OpenAI-style',
}

export function providerLabel(provider: string, t: TFunction): string {
	if (provider === 'custom') return t('access.keychain.provider.custom')
	return PROVIDER_LABELS[provider] ?? provider
}

export function credentialName(integration: IntegrationResponse, t: TFunction): string {
	return integration.displayName?.trim() || providerLabel(integration.provider, t)
}

/** Keychain › {current page}, shown on the add form. */
export function KeychainBreadcrumb({
	workspaceId,
	current,
}: {
	workspaceId: string
	current: string
}) {
	const { t } = useTranslation('area')
	return (
		<Breadcrumb className="mb-3">
			<BreadcrumbList>
				<BreadcrumbItem>
					<BreadcrumbLink asChild>
						<Link to="/$workspaceId/settings/keychain" params={{ workspaceId }}>
							{t('access.nav.keychain')}
						</Link>
					</BreadcrumbLink>
				</BreadcrumbItem>
				<BreadcrumbSeparator />
				<BreadcrumbItem>
					<BreadcrumbPage>{current}</BreadcrumbPage>
				</BreadcrumbItem>
			</BreadcrumbList>
		</Breadcrumb>
	)
}
