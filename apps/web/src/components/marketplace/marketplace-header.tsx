import { useTranslation } from 'react-i18next'

interface MarketplaceHeaderIdentityProps {
	count: number | undefined
}

// "Marketplace" title (the shared .page-title) + item count projected into the global header's
// sticky-identity slot (same slot/style For You uses via ForYouHeaderIdentity)
// — this replaces the in-body <h1> + count on the Marketplace route so the
// title only appears once. Renders a real <h1> (unlike ForYouHeaderIdentity's
// <span>) since this becomes the page's only top-level heading.
export function MarketplaceHeaderIdentity({ count }: MarketplaceHeaderIdentityProps) {
	const { t } = useTranslation('leftovers')
	return (
		<div className="flex min-w-0 items-baseline gap-2" data-testid="marketplace-header-identity">
			<h1 className="page-title truncate">{t('marketplace.title')}</h1>
			{typeof count === 'number' ? (
				<span
					className="hidden shrink-0 text-sm text-muted-foreground tabular-nums sm:inline"
					data-testid="marketplace-count"
				>
					{t('marketplace.header.count', { total: count })}
				</span>
			) : null}
		</div>
	)
}
