import Foundation

/// How the Agents list is ordered (the Display sheet's "Sort by").
public enum AgentsSort: String, CaseIterable, Identifiable, Equatable, Sendable, Codable {
	/// Needs attention first, then working, then idle.
	case status
	case name
	/// Most sessions first.
	case sessions

	public var id: String { rawValue }
	public var title: String {
		switch self {
		case .status: L10n.tr("Status")
		case .name: L10n.tr("Name")
		case .sessions: L10n.tr("Sessions")
		}
	}
}

/// What the Agents list is grouped by (the Display sheet's "Group by").
public enum AgentsGrouping: String, CaseIterable, Identifiable, Equatable, Sendable, Codable {
	case team, status, none

	public var id: String { rawValue }
	public var title: String {
		switch self {
		case .team: L10n.tr("Team")
		case .status: L10n.tr("Status")
		case .none: L10n.tr("None")
		}
	}
}

/// The person's Display choices for the Agents list. The status and team chips above the list
/// write the same two filters the Display sheet does, so there is one state, not two.
public struct AgentsDisplay: Equatable, Sendable, Codable {
	public var sort: AgentsSort
	/// Flips the order of `sort`.
	public var reversed: Bool
	public var grouping: AgentsGrouping
	/// Nil shows every status.
	public var status: AgentStatus?
	/// A team's name (`AgentsStore.teams`), or nil for every team.
	public var team: String?
	/// Each row's team line. Always off while grouped by team: the header already says it.
	public var showsTeam: Bool
	/// Each row's latest activity line ("Running for 12 min", "Standing by").
	public var showsLatest: Bool

	public static let `default` = AgentsDisplay()

	public init(
		sort: AgentsSort = .status, reversed: Bool = false, grouping: AgentsGrouping = .team,
		status: AgentStatus? = nil, team: String? = nil, showsTeam: Bool = true,
		showsLatest: Bool = false
	) {
		self.sort = sort
		self.reversed = reversed
		self.grouping = grouping
		self.status = status
		self.team = team
		self.showsTeam = showsTeam
		self.showsLatest = showsLatest
	}

	/// Anything off its default, so a Display button can show it.
	public var isCustomized: Bool { self != .default }

	/// Whether a row carries its own team line.
	public var rowShowsTeam: Bool { showsTeam && grouping != .team }

	public mutating func reset() { self = .default }
}

/// One block of the Agents list. `title` is nil when the list is not grouped.
public struct AgentSection: Identifiable, Equatable, Sendable {
	public var id: String
	public var title: String?
	public var items: [AgentSummary]
}

/// A chip's label and how many agents it would show.
public struct AgentChipCount: Identifiable, Equatable, Sendable {
	public var id: String
	public var label: String
	public var count: Int
}

extension AgentStatus {
	/// The "Status" sort and group order: failed first (it needs you), then working, idle,
	/// disabled.
	var attentionRank: Int {
		switch self {
		case .failed: 0
		case .running: 1
		case .idle: 2
		case .paused: 3
		}
	}

	/// The group header when grouping by status.
	var groupTitle: String { self == .failed ? L10n.tr("Needs attention") : label }
}

/// An agent's team is its first tag (A to Z); an untagged agent has none. Tags that differ only
/// in case are one team. (The flow chips on the agent page are a different thing: `name(of:)`.)
public enum AgentTeams {
	public static var none: String { L10n.tr("No team") }

	/// Tag order, the same on web and iOS: case-insensitive, digits by value, raw text breaks ties.
	public static func tagsInOrder(_ a: String, _ b: String) -> Bool {
		switch a.compare(b, options: [.caseInsensitive, .numeric]) {
		case .orderedAscending: return true
		case .orderedDescending: return false
		case .orderedSame: return a < b
		}
	}

	/// Each agent's team by id, with tags that differ only in case merged into the spelling that
	/// sorts first across all agents.
	public static func teams(of agents: [AgentSummary]) -> [String: String] {
		var spelling: [String: String] = [:]
		var cleaned: [String: [String]] = [:]
		for agent in agents {
			let tags = agent.tags.map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
			cleaned[agent.id] = tags
			for tag in tags {
				let key = tag.lowercased()
				if let known = spelling[key], known <= tag { continue }
				spelling[key] = tag
			}
		}
		return cleaned.mapValues { tags in
			guard let first = tags.min(by: tagsInOrder) else { return none }
			return spelling[first.lowercased()] ?? first
		}
	}

	/// A flow's name as a team label: the part before a colon ("Product Delivery: bets to PRs").
	public static func name(of flow: LoopSummary) -> String {
		let full = flow.displayName
		let head = full.split(separator: ":", maxSplits: 1).first.map(String.init) ?? full
		let trimmed = head.trimmingCharacters(in: .whitespaces)
		return trimmed.isEmpty ? full : trimmed
	}
}

extension AgentSummary {
	/// The "latest" line under a row: what a working agent is doing, or why a quiet one is quiet.
	public func latestLine(now: Date = Date()) -> String {
		switch status {
		case .running:
			if let activity = latestSession?.currentActivity, !activity.isEmpty { return activity }
			if let seconds = latestSession?.duration(now: now) {
				return L10n.tr("Running for {{duration}}", ["duration": AgentDuration.words(seconds)])
			}
			return L10n.tr("Running now")
		case .failed: return L10n.tr("Last run failed")
		case .paused: return L10n.tr("Disabled")
		case .idle: return L10n.tr("Standing by")
		}
	}
}

/// "12 min", "2 h", "3 days": the spoken length of a run.
public enum AgentDuration {
	/// "40s", "14m", "2h 5m", "3d": the short form for the line under a run.
	public static func short(_ seconds: TimeInterval) -> String {
		let total = max(0, Int(seconds))
		if total < 60 { return L10n.tr("{{n}}s", ["n": String(total)]) }
		if total < 3600 { return L10n.tr("{{n}}m", ["n": String(total / 60)]) }
		if total < 86_400 {
			let hours = L10n.tr("{{n}}h", ["n": String(total / 3600)])
			let minutes = (total % 3600) / 60
			return minutes == 0 ? hours : hours + " " + L10n.tr("{{n}}m", ["n": String(minutes)])
		}
		return L10n.tr("{{n}}d", ["n": String(total / 86_400)])
	}

	public static func words(_ seconds: TimeInterval) -> String {
		let total = max(0, Int(seconds))
		if total < 60 { return L10n.tr("under a minute") }
		if total < 3600 { return L10n.tr("{{count}} min", ["count": String(total / 60)]) }
		if total < 86_400 { return L10n.tr("{{count}} h", ["count": String(total / 3600)]) }
		let days = total / 86_400
		return days == 1 ? L10n.tr("1 day") : L10n.tr("{{count}} days", ["count": String(days)])
	}
}
