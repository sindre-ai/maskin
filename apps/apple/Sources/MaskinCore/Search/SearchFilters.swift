import Foundation

/// The five status groups of the web search (its STATUS_GROUP_KEYS). Files and people have no status.
public enum SearchStatus: String, Sendable, Equatable, Hashable, CaseIterable, Identifiable {
	case needsYou = "needs_you"
	case inProgress = "in_progress"
	case new
	case done
	case archived

	public var id: String { rawValue }

	/// The word on the sheet, as on the web.
	public var title: String {
		switch self {
		case .needsYou: L10n.tr("Needs you")
		case .inProgress: L10n.tr("In progress")
		case .new: L10n.tr("New")
		case .done: L10n.tr("Done")
		case .archived: L10n.tr("Archived")
		}
	}
}

/// How recently a result changed (the web's UPDATED_OPTIONS).
public enum SearchUpdated: String, Sendable, Equatable, Hashable, CaseIterable, Identifiable {
	case any, day, week, month

	public var id: String { rawValue }

	public var title: String {
		switch self {
		case .any: L10n.tr("Any time")
		case .day: L10n.tr("Past day")
		case .week: L10n.tr("Past week")
		case .month: L10n.tr("Past month")
		}
	}

	/// Rows must have changed after this moment; nil for Any time.
	public func cutoff(from now: Date) -> Date? {
		switch self {
		case .any: nil
		case .day: now.addingTimeInterval(-86_400)
		case .week: now.addingTimeInterval(-7 * 86_400)
		case .month: now.addingTimeInterval(-30 * 86_400)
		}
	}
}

/// The order of the rows (the web's SORT_OPTIONS). The raw value is what the server's `sort` takes.
public enum SearchSort: String, Sendable, Equatable, Hashable, CaseIterable, Identifiable {
	case relevance = "rel"
	case recent
	case az

	public var id: String { rawValue }

	public var title: String {
		switch self {
		case .relevance: L10n.tr("Relevance")
		case .recent: L10n.tr("Recently updated")
		case .az: L10n.tr("A to Z")
		}
	}
}

/// What the Filters sheet sets besides the type: status, how recently, and order. Sent to the
/// server search, which applies all three.
public struct SearchFilters: Sendable, Equatable {
	public var statuses: Set<SearchStatus> = []
	public var updated: SearchUpdated = .any
	public var sort: SearchSort = .relevance

	public init(statuses: Set<SearchStatus> = [], updated: SearchUpdated = .any, sort: SearchSort = .relevance) {
		self.statuses = statuses
		self.updated = updated
		self.sort = sort
	}

	/// Nothing set: the server's own defaults.
	public var isDefault: Bool { self == SearchFilters() }

	/// How many choices are on: each status, the time window, the order.
	public var activeCount: Int {
		statuses.count + (updated == .any ? 0 : 1) + (sort == .relevance ? 0 : 1)
	}

	/// The `updated_after` value for the server: an ISO 8601 time, or nil for Any time.
	public func updatedAfter(now: Date) -> String? {
		guard let cutoff = updated.cutoff(from: now) else { return nil }
		return ISO8601DateFormatter().string(from: cutoff)
	}
}
