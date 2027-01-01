import i18n from '@/lib/i18n'
/** The category chips on Settings → Integrations, in the order the design shows them. */
export const INTEGRATION_CATEGORIES = [
	'Email & calendar',
	'Files',
	'Docs & data',
	'Chat & social',
	'Code',
	'Design',
	'Sales & payments',
	'Accounting',
	'Analytics',
	'Custom',
] as const

export type IntegrationCategory = (typeof INTEGRATION_CATEGORIES)[number]

/**
 * Only these get a pill of their own on Settings → Integrations: Google, Microsoft and our own
 * tools (Maskin, Skjald, Deep Research).
 */
export type IntegrationVendor = 'Google' | 'Microsoft' | 'Vaerksted'

/** A tool counts as New for this many days after it was added. */
export const NEW_WINDOW_DAYS = 30

interface CatalogEntry {
	category: IntegrationCategory
	/** Site whose icon draws the logo tile. The letter tile stays when it does not load. */
	domain?: string
	/** The company behind the tool, for the vendor pills. Left out for everyone else. */
	vendor?: IntegrationVendor
	/** Place in the Popular shelf, 1 first. Editorial, not usage data. Left out means not Popular. */
	featured?: number
	/** Date the tool first shipped (YYYY-MM-DD). Left out means older than the New shelf tracks. */
	addedOn?: string
	/** One line on what the tool is for. Left out means the page shows the category instead. */
	description?: string
}

const CATALOG: Record<string, CatalogEntry> = {
	attio: {
		category: 'Sales & payments',
		domain: 'attio.com',
		description: 'Look up and update contacts, companies and deals',
	},
	box: {
		category: 'Files',
		domain: 'box.com',
		addedOn: '2026-11-22',
		description: 'Find, read and upload files in shared folders',
	},
	cloudflare: {
		category: 'Code',
		domain: 'cloudflare.com',
		addedOn: '2026-11-21',
		description: 'Manage sites, DNS records and edge workers',
	},
	datadog: {
		category: 'Analytics',
		domain: 'datadoghq.com',
		addedOn: '2026-11-21',
		description: 'Search logs, metrics and monitor alerts',
	},
	fathom: {
		category: 'Chat & social',
		domain: 'fathom.video',
		addedOn: '2026-11-21',
		description: 'Read meeting recordings, summaries and action items',
	},
	fireflies: {
		category: 'Chat & social',
		domain: 'fireflies.ai',
		addedOn: '2026-11-21',
		description: 'Search meeting transcripts and summaries',
	},
	github: {
		category: 'Code',
		domain: 'github.com',
		featured: 4,
		description: 'Read code, open pull requests and manage issues',
	},
	gmail: {
		category: 'Email & calendar',
		domain: 'gmail.com',
		vendor: 'Google',
		featured: 1,
		description: 'Search email, read threads and write drafts',
	},
	'google-calendar': {
		category: 'Email & calendar',
		domain: 'calendar.google.com',
		vendor: 'Google',
		featured: 2,
		description: 'Read calendars, find free time and create events',
	},
	'google-drive': {
		category: 'Files',
		domain: 'drive.google.com',
		vendor: 'Google',
		featured: 5,
		description: 'Find, read and write files and docs',
	},
	'google-meet': {
		category: 'Chat & social',
		domain: 'meet.google.com',
		vendor: 'Google',
		description: 'Create meetings and read their transcripts',
	},
	'google-search-console': {
		category: 'Analytics',
		domain: 'search.google.com',
		vendor: 'Google',
		description: 'See search traffic, top pages and indexing status',
	},
	granola: {
		category: 'Chat & social',
		domain: 'granola.ai',
		addedOn: '2026-11-21',
		description: 'Read meeting notes and transcripts',
	},
	hex: {
		category: 'Analytics',
		domain: 'hex.tech',
		addedOn: '2026-11-21',
		description: 'Run data notebooks and read their results',
	},
	lattice: {
		category: 'Docs & data',
		domain: 'lattice.com',
		addedOn: '2026-11-22',
		description: 'Read reviews, goals and team feedback',
	},
	linear: {
		category: 'Code',
		domain: 'linear.app',
		featured: 7,
		description: 'Read and update issues and projects',
	},
	'linkedin-unipile': {
		category: 'Chat & social',
		domain: 'linkedin.com',
		description: 'Post, message and look up people on LinkedIn',
	},
	looker: {
		category: 'Analytics',
		domain: 'looker.com',
		addedOn: '2026-11-22',
		description: 'Run reports and read dashboards',
	},
	microsoft: {
		category: 'Email & calendar',
		domain: 'microsoft.com',
		vendor: 'Microsoft',
		description: 'Search Outlook mail, save drafts and read Teams meeting transcripts',
	},
	miro: { category: 'Design', domain: 'miro.com', description: 'Read and add to whiteboards' },
	neon: {
		category: 'Docs & data',
		domain: 'neon.tech',
		addedOn: '2026-11-21',
		description: 'Query and manage Postgres databases',
	},
	netlify: {
		category: 'Code',
		domain: 'netlify.com',
		addedOn: '2026-11-21',
		description: 'Check deploys and manage sites',
	},
	'new-relic': {
		category: 'Analytics',
		domain: 'newrelic.com',
		addedOn: '2026-11-21',
		description: 'Search app performance data and alerts',
	},
	notion: {
		category: 'Docs & data',
		domain: 'notion.so',
		featured: 6,
		description: 'Search, read and write pages and databases',
	},
	numina: {
		category: 'Accounting',
		domain: 'numina.app',
		addedOn: '2026-11-22',
		description: 'Read the ledger and draft entries and invoices',
	},
	otter: {
		category: 'Chat & social',
		domain: 'otter.ai',
		addedOn: '2026-11-21',
		description: 'Read meeting transcripts and summaries',
	},
	pagerduty: {
		category: 'Analytics',
		domain: 'pagerduty.com',
		addedOn: '2026-11-21',
		description: 'See incidents and who is on call',
	},
	planetscale: {
		category: 'Docs & data',
		domain: 'planetscale.com',
		addedOn: '2026-11-21',
		description: 'Query and manage MySQL databases',
	},
	posthog: {
		category: 'Analytics',
		domain: 'posthog.com',
		description: 'Query product usage, events and funnels',
	},
	'power-bi': {
		category: 'Analytics',
		domain: 'powerbi.microsoft.com',
		vendor: 'Microsoft',
		addedOn: '2026-11-22',
		description: 'Read reports and dashboards',
	},
	resend: {
		category: 'Email & calendar',
		domain: 'resend.com',
		description: 'Send email and manage contacts and domains',
	},
	retool: {
		category: 'Docs & data',
		domain: 'retool.com',
		addedOn: '2026-11-21',
		description: 'Read and update data in your internal apps',
	},
	salesforce: {
		category: 'Sales & payments',
		domain: 'salesforce.com',
		addedOn: '2026-11-22',
		description: 'Read and update accounts, contacts and deals',
	},
	skjald: {
		category: 'Docs & data',
		vendor: 'Vaerksted',
		description: 'Bring finished Skjald meeting notes into your workspace',
	},
	slack: {
		category: 'Chat & social',
		domain: 'slack.com',
		featured: 3,
		description: 'Read channels, post messages and start work from them',
	},
	stripe: {
		category: 'Sales & payments',
		domain: 'stripe.com',
		description: 'Read payments, customers and invoices',
	},
	supabase: {
		category: 'Docs & data',
		domain: 'supabase.com',
		addedOn: '2026-11-21',
		description: 'Query databases and manage projects',
	},
	ubersuggest: {
		category: 'Analytics',
		domain: 'neilpatel.com',
		description: 'Research keywords, backlinks and competitor SEO',
	},
	dinero: {
		category: 'Accounting',
		domain: 'dinero.dk',
		addedOn: '2026-11-22',
		description: 'Read your books and draft bookkeeping entries',
	},
	uniconta: {
		category: 'Accounting',
		domain: 'uniconta.com',
		addedOn: '2026-11-22',
		description: 'Read the ledger and bookkeeping entries',
	},
	'business-central': {
		category: 'Accounting',
		domain: 'dynamics.microsoft.com',
		addedOn: '2026-11-24',
	},
	icloud: {
		category: 'Email & calendar',
		domain: 'icloud.com',
		description: 'Search and read your iCloud mail',
	},
	'wordpress-self-hosted': {
		category: 'Docs & data',
		domain: 'wordpress.org',
		addedOn: '2026-11-25',
		description: 'Posts and pages on your own site',
	},
	zendesk: {
		category: 'Docs & data',
		domain: 'zendesk.com',
		addedOn: '2026-11-22',
		description: 'Read support tickets and reply to them',
	},
	zoom: {
		category: 'Chat & social',
		domain: 'zoom.us',
		addedOn: '2026-11-20',
		description: 'Read meeting recordings and transcripts',
	},
	apollo: {
		category: 'Sales & payments',
		domain: 'apollo.io',
		addedOn: '2026-11-22',
		description: 'Find and enrich contacts, then add them to sequences',
	},
	zoominfo: {
		category: 'Sales & payments',
		domain: 'zoominfo.com',
		addedOn: '2026-11-22',
		description: 'Look up companies and contacts to build lead lists',
	},
	outreach: {
		category: 'Sales & payments',
		domain: 'outreach.io',
		addedOn: '2026-11-22',
		description: 'Read prospects and sequences and add people to them',
	},
	gong: {
		category: 'Sales & payments',
		domain: 'gong.io',
		addedOn: '2026-11-22',
		description: 'Search sales calls and read their summaries',
	},
	clay: {
		category: 'Sales & payments',
		domain: 'clay.com',
		addedOn: '2026-11-22',
		description: 'Enrich lead lists with company and contact data',
	},
	semrush: {
		category: 'Analytics',
		domain: 'semrush.com',
		description: 'Research keywords, backlinks and competitor SEO',
	},
	ahrefs: {
		category: 'Analytics',
		domain: 'ahrefs.com',
		description: 'Research backlinks, keywords and competitor sites',
	},
	tavily: {
		category: 'Docs & data',
		domain: 'tavily.com',
		description: 'Search the web and read pages for research',
	},
	firecrawl: {
		category: 'Docs & data',
		domain: 'firecrawl.dev',
		description: 'Scrape and crawl web pages into clean text',
	},
	apify: {
		category: 'Docs & data',
		domain: 'apify.com',
		description: 'Run scrapers and read the data they collect',
	},
	context7: {
		category: 'Code',
		domain: 'context7.com',
		description: 'Look up current docs and examples for code libraries',
	},
	calendly: {
		category: 'Email & calendar',
		domain: 'calendly.com',
		addedOn: '2026-11-22',
		description: 'Check availability and read booked meetings',
	},
	monday: {
		category: 'Docs & data',
		domain: 'monday.com',
		addedOn: '2026-11-22',
		description: 'Read and update boards and items',
	},
	make: {
		category: 'Docs & data',
		domain: 'make.com',
		addedOn: '2026-11-22',
		description: 'Start automations and read their runs',
	},
	hubspot: {
		category: 'Sales & payments',
		domain: 'hubspot.com',
		featured: 8,
		addedOn: '2026-11-22',
		description: 'Read and update contacts, companies and deals',
	},
	asana: {
		category: 'Docs & data',
		domain: 'asana.com',
		addedOn: '2026-11-22',
		description: 'Read and update tasks and projects',
	},
	docusign: {
		category: 'Docs & data',
		domain: 'docusign.com',
		addedOn: '2026-11-22',
		description: 'Send documents for signature and track their status',
	},
	figma: {
		category: 'Docs & data',
		domain: 'figma.com',
		addedOn: '2026-11-22',
		description: 'Read design files and comments',
	},
	dropbox: {
		category: 'Docs & data',
		domain: 'dropbox.com',
		addedOn: '2026-11-22',
		description: 'Find, read and save files and folders',
	},
	intercom: {
		category: 'Chat & social',
		domain: 'intercom.com',
		addedOn: '2026-11-22',
		description: 'Read customer chats and reply to them',
	},
	pipedrive: {
		category: 'Sales & payments',
		domain: 'pipedrive.com',
		addedOn: '2026-11-22',
		description: 'Read and update deals, people and pipelines',
	},
	ramp: {
		category: 'Sales & payments',
		domain: 'ramp.com',
		addedOn: '2026-11-22',
		description: 'Read card spend and expense reports',
	},
	squarespace: {
		category: 'Docs & data',
		domain: 'squarespace.com',
		addedOn: '2026-11-22',
		description: 'Read and update site pages and orders',
	},
	xero: {
		category: 'Sales & payments',
		domain: 'xero.com',
		addedOn: '2026-11-22',
		description: 'Read invoices and bills and draft new ones',
	},
	brevo: {
		category: 'Sales & payments',
		domain: 'brevo.com',
		addedOn: '2026-11-24',
		description: 'Manage email and SMS campaigns and contact lists',
	},
	brex: {
		category: 'Sales & payments',
		domain: 'brex.com',
		addedOn: '2026-11-24',
		description: 'See card spend and expenses by team',
	},
	coda: {
		category: 'Docs & data',
		domain: 'coda.io',
		addedOn: '2026-11-24',
		description: 'Read and write docs and tables',
	},
	deel: {
		category: 'Sales & payments',
		domain: 'deel.com',
		addedOn: '2026-11-24',
		description: 'Look up contracts, contractors and payments',
	},
	drata: {
		category: 'Analytics',
		domain: 'drata.com',
		addedOn: '2026-11-24',
		description: 'Check compliance controls and evidence',
	},
	framer: {
		category: 'Design',
		domain: 'framer.com',
		addedOn: '2026-11-24',
		description: 'Read and update pages on your Framer site',
	},
	freshbooks: {
		category: 'Sales & payments',
		domain: 'freshbooks.com',
		addedOn: '2026-11-24',
		description: 'Create invoices and track expenses and payments',
	},
	greenhouse: {
		category: 'Sales & payments',
		domain: 'greenhouse.com',
		addedOn: '2026-11-24',
		description: 'Read jobs, candidates and hiring stages',
	},
	gusto: {
		category: 'Sales & payments',
		domain: 'gusto.com',
		addedOn: '2026-11-24',
		description: 'Read payroll runs, employees and time off',
	},
	klaviyo: {
		category: 'Sales & payments',
		domain: 'klaviyo.com',
		addedOn: '2026-11-24',
		description: 'Manage customer lists and email campaigns',
	},
	mailchimp: {
		category: 'Sales & payments',
		domain: 'mailchimp.com',
		addedOn: '2026-11-24',
		description: 'Manage audiences and email campaigns',
	},
	mercury: {
		category: 'Sales & payments',
		domain: 'mercury.com',
		addedOn: '2026-11-24',
		description: 'Read bank balances and transactions',
	},
	mural: {
		category: 'Design',
		domain: 'mural.co',
		addedOn: '2026-11-24',
		description: 'Read and add to shared boards',
	},
	trello: {
		category: 'Docs & data',
		domain: 'trello.com',
		addedOn: '2026-11-24',
		description: 'Read and update boards and cards',
	},
	vanta: {
		category: 'Analytics',
		domain: 'vanta.com',
		addedOn: '2026-11-24',
		description: 'Check compliance tests and evidence',
	},
	woocommerce: {
		category: 'Sales & payments',
		domain: 'woocommerce.com',
		description: 'List and update products and orders in your store',
	},
	wix: {
		category: 'Design',
		domain: 'wix.com',
		addedOn: '2026-11-24',
		description: 'Read and update site pages and orders',
	},
	wordpress: {
		category: 'Docs & data',
		domain: 'wordpress.com',
		description: 'Read and edit posts and pages on your WordPress.com sites',
	},
}

/** A provider the catalog does not know yet is still listed, under Docs & data. */
export function categoryFor(provider: string): IntegrationCategory {
	if (provider === 'custom-mcp') return 'Custom'
	return CATALOG[provider]?.category ?? 'Docs & data'
}

export function logoDomainFor(provider: string): string | undefined {
	return CATALOG[provider]?.domain
}

export function vendorFor(provider: string): IntegrationVendor | undefined {
	return CATALOG[provider]?.vendor
}

/**
 * Custom tool servers are all provider 'custom-mcp', so they are told apart by the name the person
 * gave them. Exact match only (any case), so "Deep Research secret" or a "Deep Research 2" does not
 * land in the group.
 */
const TOOL_SERVER_VENDORS: Record<string, IntegrationVendor> = {
	'deep research': 'Vaerksted',
}

export function vendorForToolServer(
	displayName: string | null | undefined,
): IntegrationVendor | undefined {
	return TOOL_SERVER_VENDORS[(displayName ?? '').trim().toLowerCase()]
}

export function descriptionFor(provider: string): string | undefined {
	const english = CATALOG[provider]?.description
	if (!english) return undefined
	// English stays the text above; Danish comes from locales/area/catalog.da.json.
	return i18n.t(`area:catalog.${provider}`, { defaultValue: english })
}

export function addedOnFor(provider: string): string | undefined {
	return CATALOG[provider]?.addedOn
}

/** Featured tools in shelf order. Empty when nothing is featured, so the shelf stays hidden. */
export function popularProviders(): string[] {
	return Object.entries(CATALOG)
		.flatMap(([provider, entry]) =>
			entry.featured === undefined ? [] : [[provider, entry.featured] as const],
		)
		.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
		.map(([provider]) => provider)
}

const DAY_MS = 24 * 60 * 60 * 1000

/** True when the tool was added within the last 30 days. No date means not new. */
export function isNewProvider(provider: string, now: Date = new Date()): boolean {
	const addedOn = CATALOG[provider]?.addedOn
	if (!addedOn) return false
	const added = Date.parse(`${addedOn}T00:00:00Z`)
	if (Number.isNaN(added)) return false
	const ageDays = (now.getTime() - added) / DAY_MS
	return ageDays >= 0 && ageDays <= NEW_WINDOW_DAYS
}

/** Tools inside the New window, newest first. Empty hides the shelf. */
export function newProviders(now: Date = new Date()): string[] {
	return Object.entries(CATALOG)
		.filter(([provider]) => isNewProvider(provider, now))
		.sort(
			(a, b) => (b[1].addedOn ?? '').localeCompare(a[1].addedOn ?? '') || a[0].localeCompare(b[0]),
		)
		.map(([provider]) => provider)
}
