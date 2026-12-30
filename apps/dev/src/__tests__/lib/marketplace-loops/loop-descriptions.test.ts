import { describe, expect, it } from 'vitest'
import { ACCOUNTING_LOOP } from '../../../lib/marketplace-loops/accounting-loop'
import { CONTENT_MARKETING_LOOP } from '../../../lib/marketplace-loops/content-marketing-loop'
import { CUSTOMER_VOICE_LOOP } from '../../../lib/marketplace-loops/customer-voice-loop'
import { DISCOVERY_LOOP } from '../../../lib/marketplace-loops/discovery-loop'
import { KNOWLEDGE_WIKI_LOOP } from '../../../lib/marketplace-loops/knowledge-wiki-loop'
import { MARKET_WATCH_LOOP } from '../../../lib/marketplace-loops/market-watch-loop'
import { MEETING_LOOP } from '../../../lib/marketplace-loops/meeting-loop'
import { PACKAGING_COMPLIANCE_LOOP } from '../../../lib/marketplace-loops/packaging-compliance-loop'
import { PRESENTATION_DESIGNER_LOOP } from '../../../lib/marketplace-loops/presentation-designer-loop'
import { PRODUCT_DELIVERY_LOOP } from '../../../lib/marketplace-loops/product-delivery-loop'
import { PRODUCT_RELEASE_LOOP } from '../../../lib/marketplace-loops/product-release-loop'
import { PRODUCT_USAGE_LOOP } from '../../../lib/marketplace-loops/product-usage-loop'
import { SIGNAL_INTAKE_LOOP } from '../../../lib/marketplace-loops/signal-intake-loop'
import { SUPPLIER_WATCH_LOOP } from '../../../lib/marketplace-loops/supplier-watch-loop'
import { WORKSPACE_IMPROVEMENTS_LOOP } from '../../../lib/marketplace-loops/workspace-improvements-loop'

const BUNDLES = [
	ACCOUNTING_LOOP,
	CONTENT_MARKETING_LOOP,
	CUSTOMER_VOICE_LOOP,
	DISCOVERY_LOOP,
	KNOWLEDGE_WIKI_LOOP,
	MARKET_WATCH_LOOP,
	MEETING_LOOP,
	PRESENTATION_DESIGNER_LOOP,
	PRODUCT_DELIVERY_LOOP,
	PRODUCT_RELEASE_LOOP,
	PRODUCT_USAGE_LOOP,
	SIGNAL_INTAKE_LOOP,
	SUPPLIER_WATCH_LOOP,
	PACKAGING_COMPLIANCE_LOOP,
	WORKSPACE_IMPROVEMENTS_LOOP,
]

describe('marketplace flow descriptions', () => {
	it.each(BUNDLES.map((b) => [b.slug, b] as const))(
		'%s shows one short sentence and keeps the long text as the flow body',
		(_slug, bundle) => {
			const words = bundle.description.trim().split(/\s+/)
			expect(words.length).toBeLessThanOrEqual(22)
			expect(bundle.description).not.toMatch(/\n/)
			// One sentence: a single full stop, at the end.
			expect(bundle.description.match(/[.!?](\s|$)/g)?.length).toBe(1)
			expect(bundle.description.trimEnd()).toMatch(/[.!?]$/)
			expect(bundle.body.length).toBeGreaterThan(bundle.description.length)
		},
	)

	it('keeps the Product Analytics Setup section in the body, not the description', () => {
		expect(PRODUCT_USAGE_LOOP.body).toContain('**Setup')
		expect(PRODUCT_USAGE_LOOP.description).not.toContain('Setup')
	})
})
