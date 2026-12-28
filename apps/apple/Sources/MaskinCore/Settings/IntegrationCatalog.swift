import Foundation

/// The category chips on Settings → Integrations, in the order the design shows them. Mirrors
/// `apps/web/src/lib/integration-catalog.ts`; change both together.
public enum IntegrationCategory: String, CaseIterable, Identifiable, Sendable {
	case emailAndCalendar = "Email & calendar"
	case files = "Files"
	case docsAndData = "Docs & data"
	case chatAndSocial = "Chat & social"
	case code = "Code"
	case design = "Design"
	case salesAndPayments = "Sales & payments"
	case accounting = "Accounting"
	case analytics = "Analytics"
	case custom = "Custom"

	public var id: String { rawValue }
	public var label: String { rawValue }

	/// A provider the catalog does not know yet is still listed, under Docs & data.
	public static func category(for providerID: String) -> IntegrationCategory {
		if providerID == IntegrationsStore.toolServerProvider { return .custom }
		return IntegrationCatalog.entries[providerID]?.category ?? .docsAndData
	}
}

/// The two companies that get a pill of their own on Settings → Integrations.
public enum IntegrationVendor: String, CaseIterable, Identifiable, Sendable {
	case google = "Google"
	case microsoft = "Microsoft"

	public var id: String { rawValue }
	public var label: String { rawValue }
}

/// One choice in the pill row: All, the two vendors, then the ten categories.
public enum IntegrationPill: Hashable, Identifiable, Sendable {
	case all
	case vendor(IntegrationVendor)
	case category(IntegrationCategory)

	public var id: String {
		switch self {
		case .all: "all"
		case .vendor(let vendor): "vendor-\(vendor.rawValue)"
		case .category(let category): "category-\(category.rawValue)"
		}
	}

	public var label: String {
		switch self {
		case .all: "All"
		case .vendor(let vendor): vendor.label
		case .category(let category): category.label
		}
	}

	/// The pills in the order the web shows them.
	public static let row: [IntegrationPill] = {
		var pills: [IntegrationPill] = [.all]
		for vendor in IntegrationVendor.allCases { pills.append(.vendor(vendor)) }
		for category in IntegrationCategory.allCases { pills.append(.category(category)) }
		return pills
	}()

	/// Whether a tool belongs under the pill. A tool sits in one category and at most one vendor.
	public func matches(providerID: String) -> Bool {
		switch self {
		case .all: true
		case .vendor(let vendor): IntegrationCatalog.vendor(for: providerID) == vendor
		case .category(let category): IntegrationCategory.category(for: providerID) == category
		}
	}
}

/// What the app knows about each tool beyond the server's provider list: its category, the company
/// behind it, its place in the Popular shelf and the day it shipped. Mirrors `CATALOG` in
/// `apps/web/src/lib/integration-catalog.ts`; change both together.
public enum IntegrationCatalog {
	struct Entry: Sendable {
		var category: IntegrationCategory
		var vendor: IntegrationVendor?
		/// Place in the Popular shelf, 1 first. Editorial, not usage data.
		var featured: Int?
		/// Day the tool first shipped (YYYY-MM-DD).
		var addedOn: String?
		/// One line on what the tool is for. Left out means the page shows the category instead.
		var description: String?

		init(
			category: IntegrationCategory, vendor: IntegrationVendor? = nil, featured: Int? = nil,
			addedOn: String? = nil, description: String? = nil
		) {
			self.category = category
			self.vendor = vendor
			self.featured = featured
			self.addedOn = addedOn
			self.description = description
		}
	}

	/// A tool counts as New for this many days after it shipped.
	public static let newWindowDays = 30

	static let entries: [String: Entry] = [
		"apollo": Entry(
			category: .salesAndPayments, addedOn: "2026-11-22", description: "Find and enrich contacts, then add them to sequences"),
		"asana": Entry(
			category: .docsAndData, addedOn: "2026-11-22", description: "Read and update tasks and projects"),
		"attio": Entry(category: .salesAndPayments, description: "Look up and update contacts, companies and deals"),
		"box": Entry(
			category: .files, addedOn: "2026-11-22", description: "Find, read and upload files in shared folders"),
		"brevo": Entry(
			category: .salesAndPayments, addedOn: "2026-11-24", description: "Manage email and SMS campaigns and contact lists"),
		"brex": Entry(
			category: .salesAndPayments, addedOn: "2026-11-24", description: "See card spend and expenses by team"),
		"business-central": Entry(category: .accounting, addedOn: "2026-11-24"),
		"calendly": Entry(
			category: .emailAndCalendar, addedOn: "2026-11-22", description: "Check availability and read booked meetings"),
		"clay": Entry(
			category: .salesAndPayments, addedOn: "2026-11-22", description: "Enrich lead lists with company and contact data"),
		"cloudflare": Entry(
			category: .code, addedOn: "2026-11-21", description: "Manage sites, DNS records and edge workers"),
		"coda": Entry(category: .docsAndData, addedOn: "2026-11-24", description: "Read and write docs and tables"),
		"datadog": Entry(
			category: .analytics, addedOn: "2026-11-21", description: "Search logs, metrics and monitor alerts"),
		"deel": Entry(
			category: .salesAndPayments, addedOn: "2026-11-24", description: "Look up contracts, contractors and payments"),
		"dinero": Entry(
			category: .accounting, addedOn: "2026-11-22", description: "Read your books and draft bookkeeping entries"),
		"docusign": Entry(
			category: .docsAndData, addedOn: "2026-11-22", description: "Send documents for signature and track their status"),
		"drata": Entry(
			category: .analytics, addedOn: "2026-11-24", description: "Check compliance controls and evidence"),
		"dropbox": Entry(
			category: .docsAndData, addedOn: "2026-11-22", description: "Find, read and save files and folders"),
		"fathom": Entry(
			category: .chatAndSocial, addedOn: "2026-11-21", description: "Read meeting recordings, summaries and action items"),
		"figma": Entry(category: .docsAndData, addedOn: "2026-11-22", description: "Read design files and comments"),
		"fireflies": Entry(
			category: .chatAndSocial, addedOn: "2026-11-21", description: "Search meeting transcripts and summaries"),
		"framer": Entry(
			category: .design, addedOn: "2026-11-24", description: "Read and update pages on your Framer site"),
		"freshbooks": Entry(
			category: .salesAndPayments, addedOn: "2026-11-24", description: "Create invoices and track expenses and payments"),
		"github": Entry(category: .code, featured: 4, description: "Read code, open pull requests and manage issues"),
		"gmail": Entry(
			category: .emailAndCalendar, vendor: .google, featured: 1, description: "Search email, read threads and write drafts"),
		"gong": Entry(
			category: .salesAndPayments, addedOn: "2026-11-22", description: "Search sales calls and read their summaries"),
		"google-calendar": Entry(
			category: .emailAndCalendar, vendor: .google, featured: 2, description: "Read calendars, find free time and create events"),
		"google-drive": Entry(
			category: .files, vendor: .google, featured: 5, description: "Find, read and write files and docs"),
		"google-meet": Entry(
			category: .chatAndSocial, vendor: .google, description: "Create meetings and read their transcripts"),
		"google-search-console": Entry(
			category: .analytics, vendor: .google, description: "See search traffic, top pages and indexing status"),
		"granola": Entry(
			category: .chatAndSocial, addedOn: "2026-11-21", description: "Read meeting notes and transcripts"),
		"greenhouse": Entry(
			category: .salesAndPayments, addedOn: "2026-11-24", description: "Read jobs, candidates and hiring stages"),
		"gusto": Entry(
			category: .salesAndPayments, addedOn: "2026-11-24", description: "Read payroll runs, employees and time off"),
		"hex": Entry(
			category: .analytics, addedOn: "2026-11-21", description: "Run data notebooks and read their results"),
		"hubspot": Entry(
			category: .salesAndPayments, featured: 8, addedOn: "2026-11-22", description: "Read and update contacts, companies and deals"),
		"icloud": Entry(category: .emailAndCalendar, description: "Search and read your iCloud mail"),
		"intercom": Entry(
			category: .chatAndSocial, addedOn: "2026-11-22", description: "Read customer chats and reply to them"),
		"klaviyo": Entry(
			category: .salesAndPayments, addedOn: "2026-11-24", description: "Manage customer lists and email campaigns"),
		"lattice": Entry(
			category: .docsAndData, addedOn: "2026-11-22", description: "Read reviews, goals and team feedback"),
		"linear": Entry(category: .code, featured: 7, description: "Read and update issues and projects"),
		"linkedin-unipile": Entry(
			category: .chatAndSocial, description: "Post, message and look up people on LinkedIn"),
		"looker": Entry(category: .analytics, addedOn: "2026-11-22", description: "Run reports and read dashboards"),
		"mailchimp": Entry(
			category: .salesAndPayments, addedOn: "2026-11-24", description: "Manage audiences and email campaigns"),
		"make": Entry(
			category: .docsAndData, addedOn: "2026-11-22", description: "Start automations and read their runs"),
		"mercury": Entry(
			category: .salesAndPayments, addedOn: "2026-11-24", description: "Read bank balances and transactions"),
		"microsoft": Entry(category: .chatAndSocial, vendor: .microsoft, description: "Read Teams meeting transcripts"),
		"miro": Entry(category: .design, description: "Read and add to whiteboards"),
		"monday": Entry(category: .docsAndData, addedOn: "2026-11-22", description: "Read and update boards and items"),
		"mural": Entry(category: .design, addedOn: "2026-11-24", description: "Read and add to shared boards"),
		"neon": Entry(
			category: .docsAndData, addedOn: "2026-11-21", description: "Query and manage Postgres databases"),
		"netlify": Entry(category: .code, addedOn: "2026-11-21", description: "Check deploys and manage sites"),
		"new-relic": Entry(
			category: .analytics, addedOn: "2026-11-21", description: "Search app performance data and alerts"),
		"notion": Entry(category: .docsAndData, featured: 6, description: "Search, read and write pages and databases"),
		"numina": Entry(
			category: .accounting, addedOn: "2026-11-22", description: "Read the ledger and draft entries and invoices"),
		"otter": Entry(
			category: .chatAndSocial, addedOn: "2026-11-21", description: "Read meeting transcripts and summaries"),
		"outreach": Entry(
			category: .salesAndPayments, addedOn: "2026-11-22", description: "Read prospects and sequences and add people to them"),
		"pagerduty": Entry(
			category: .analytics, addedOn: "2026-11-21", description: "See incidents and who is on call"),
		"pipedrive": Entry(
			category: .salesAndPayments, addedOn: "2026-11-22", description: "Read and update deals, people and pipelines"),
		"planetscale": Entry(
			category: .docsAndData, addedOn: "2026-11-21", description: "Query and manage MySQL databases"),
		"posthog": Entry(category: .analytics, description: "Query product usage, events and funnels"),
		"power-bi": Entry(
			category: .analytics, vendor: .microsoft, addedOn: "2026-11-22", description: "Read reports and dashboards"),
		"ramp": Entry(
			category: .salesAndPayments, addedOn: "2026-11-22", description: "Read card spend and expense reports"),
		"resend": Entry(category: .emailAndCalendar, description: "Send email and manage contacts and domains"),
		"retool": Entry(
			category: .docsAndData, addedOn: "2026-11-21", description: "Read and update data in your internal apps"),
		"salesforce": Entry(
			category: .salesAndPayments, addedOn: "2026-11-22", description: "Read and update accounts, contacts and deals"),
		"skjald": Entry(category: .docsAndData, description: "Bring finished Skjald meeting notes into your workspace"),
		"slack": Entry(
			category: .chatAndSocial, featured: 3, description: "Read channels, post messages and start work from them"),
		"squarespace": Entry(
			category: .docsAndData, addedOn: "2026-11-22", description: "Read and update site pages and orders"),
		"stripe": Entry(category: .salesAndPayments, description: "Read payments, customers and invoices"),
		"supabase": Entry(
			category: .docsAndData, addedOn: "2026-11-21", description: "Query databases and manage projects"),
		"trello": Entry(category: .docsAndData, addedOn: "2026-11-24", description: "Read and update boards and cards"),
		"ubersuggest": Entry(category: .analytics, description: "Research keywords, backlinks and competitor SEO"),
		"uniconta": Entry(
			category: .accounting, addedOn: "2026-11-22", description: "Read the ledger and bookkeeping entries"),
		"vanta": Entry(category: .analytics, addedOn: "2026-11-24", description: "Check compliance tests and evidence"),
		"wix": Entry(category: .design, addedOn: "2026-11-24", description: "Read and update site pages and orders"),
		"woocommerce": Entry(
			category: .salesAndPayments, description: "List and update products and orders in your store"),
		"wordpress": Entry(
			category: .docsAndData, description: "Read and edit posts and pages on your WordPress.com sites"),
		"wordpress-self-hosted": Entry(
			category: .docsAndData, addedOn: "2026-11-25", description: "Posts and pages on your own site"),
		"xero": Entry(
			category: .salesAndPayments, addedOn: "2026-11-22", description: "Read invoices and bills and draft new ones"),
		"zendesk": Entry(
			category: .docsAndData, addedOn: "2026-11-22", description: "Read support tickets and reply to them"),
		"zoom": Entry(
			category: .chatAndSocial, addedOn: "2026-11-20", description: "Read meeting recordings and transcripts"),
		"zoominfo": Entry(
			category: .salesAndPayments, addedOn: "2026-11-22", description: "Look up companies and contacts to build lead lists"),
		"semrush": Entry(
			category: .analytics, addedOn: "2026-12-28", description: "Research keywords, backlinks and competitor SEO"),
		"ahrefs": Entry(
			category: .analytics, addedOn: "2026-12-28", description: "Research backlinks, keywords and competitor sites"),
		"tavily": Entry(
			category: .docsAndData, addedOn: "2026-12-28", description: "Search the web and read pages for research"),
		"firecrawl": Entry(
			category: .docsAndData, addedOn: "2026-12-28", description: "Scrape and crawl web pages into clean text"),
		"apify": Entry(
			category: .docsAndData, addedOn: "2026-12-28", description: "Run scrapers and read the data they collect"),
		"context7": Entry(
			category: .code, addedOn: "2026-12-28", description: "Look up current docs and examples for code libraries"),
	]

	public static func vendor(for providerID: String) -> IntegrationVendor? {
		entries[providerID]?.vendor
	}

	/// One line on what the tool is for, when someone has written it.
	public static func description(for providerID: String) -> String? {
		entries[providerID]?.description
	}

	/// Featured tools in shelf order. Empty when nothing is featured, so the shelf stays hidden.
	public static func popularProviderIDs() -> [String] {
		var featured: [(id: String, place: Int)] = []
		for (id, entry) in entries {
			if let place = entry.featured { featured.append((id: id, place: place)) }
		}
		featured.sort { (a: (id: String, place: Int), b: (id: String, place: Int)) -> Bool in
			a.place != b.place ? a.place < b.place : a.id < b.id
		}
		return featured.map { $0.id }
	}

	/// Tools that shipped within the last 30 days, newest first. Empty hides the shelf.
	public static func newProviderIDs(now: Date = Date()) -> [String] {
		var fresh: [(id: String, addedOn: String)] = []
		for (id, entry) in entries {
			if let addedOn = entry.addedOn, isNew(addedOn: addedOn, now: now) {
				fresh.append((id: id, addedOn: addedOn))
			}
		}
		fresh.sort { (a: (id: String, addedOn: String), b: (id: String, addedOn: String)) -> Bool in
			a.addedOn != b.addedOn ? a.addedOn > b.addedOn : a.id < b.id
		}
		return fresh.map { $0.id }
	}

	/// True when `addedOn` (YYYY-MM-DD, UTC) is no more than 30 days before `now`. No date is not new.
	static func isNew(addedOn: String?, now: Date) -> Bool {
		guard let addedOn, let added = day(addedOn) else { return false }
		let ageDays = now.timeIntervalSince(added) / 86_400
		return ageDays >= 0 && ageDays <= Double(newWindowDays)
	}

	private static let utc: Calendar = {
		var calendar = Calendar(identifier: .gregorian)
		calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? .gmt
		return calendar
	}()

	private static func day(_ text: String) -> Date? {
		let parts = text.split(separator: "-").compactMap { Int($0) }
		guard parts.count == 3 else { return nil }
		return utc.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
	}
}
