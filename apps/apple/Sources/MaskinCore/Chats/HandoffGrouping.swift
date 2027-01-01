import Foundation

/// The runs one agent was handed in a message, together: "Presentation Designer, 9 runs".
public struct HandoffAgentGroup: Identifiable, Equatable, Sendable {
	public var id: String
	public var name: String
	public var entries: [HandoffEntry]

	public var runs: Int { entries.count }
	public var failed: Int { entries.filter { $0.session.pill == .failed }.count }
	public var working: Int { entries.filter { $0.session.pill == .working }.count }

	/// The name alone for one run, "Name, 9 runs" for several.
	public var title: String { runs > 1 ? L10n.tr("{{name}}, {{count}} runs", ["name": name, "count": String(runs)]) : name }
}

/// How a handoff card with many runs reads: one row per agent, the first few agents shown and the
/// rest behind "Show all". Pure, so the rules are tested without a view.
public enum HandoffGrouping {
	/// Agents shown before "Show all".
	public static let collapsedLimit = 3

	/// Groups by agent, in the order each agent first appears.
	public static func groups(_ entries: [HandoffEntry]) -> [HandoffAgentGroup] {
		var order: [String] = []
		var byAgent: [String: HandoffAgentGroup] = [:]
		for entry in entries {
			let key = entry.session.actorID
			if byAgent[key] == nil {
				order.append(key)
				byAgent[key] = HandoffAgentGroup(id: key, name: entry.session.actorName, entries: [])
			}
			byAgent[key]?.entries.append(entry)
		}
		return order.compactMap { byAgent[$0] }
	}

	/// The groups shown while collapsed: the first `limit`, and any later agent with a failed run, so a
	/// failure is never behind "Show all". `hidden` is how many groups are left out.
	public static func visible(
		_ groups: [HandoffAgentGroup], showAll: Bool, limit: Int = collapsedLimit
	) -> (groups: [HandoffAgentGroup], hidden: Int) {
		guard !showAll, groups.count > limit else { return (groups, 0) }
		let shown = groups.enumerated().filter { $0.offset < limit || $0.element.failed > 0 }.map(\.element)
		return (shown, groups.count - shown.count)
	}

	/// How the agents stand, for the one collapsed line of the card. Each agent counts once, as the worst
	/// of its runs: failed, then waiting on the person, then still working (or queued), else done.
	/// One run has no summary: its row is the card.
	public static func summary(for entries: [HandoffEntry]) -> HandoffSummary? {
		guard entries.count > 1 else { return nil }
		var summary = HandoffSummary()
		for group in groups(entries) {
			summary.agents += 1
			let pills = group.entries.map { $0.session.shownPill }
			if pills.contains(HandoffPill.failed) {
				summary.failed += 1
			} else if pills.contains(HandoffPill.waiting) {
				summary.waiting += 1
			} else if pills.contains(HandoffPill.working) || pills.contains(HandoffPill.queued) {
				summary.working += 1
			} else {
				summary.done += 1
			}
		}
		return summary
	}
}

/// What the collapsed handoff card says: "Handed to 11 agents, 9 done, 2 failed". Failed is in the line,
/// so nobody has to open the card to find it.
public struct HandoffSummary: Equatable, Sendable {
	public var agents = 0
	public var done = 0
	public var failed = 0
	public var waiting = 0
	public var working = 0

	public init() {}

	/// "Handed to 11 agents, 9 done": the line without its failed count, which the view draws in warning.
	public var lead: String {
		var parts = [
			agents == 1
				? L10n.tr("Handed to 1 agent") : L10n.tr("Handed to {{count}} agents", ["count": String(agents)])
		]
		if done > 0 { parts.append(L10n.tr("{{count}} done", ["count": String(done)])) }
		if working > 0 { parts.append(L10n.tr("{{count}} working", ["count": String(working)])) }
		if waiting > 0 { parts.append(L10n.tr("{{count}} waiting", ["count": String(waiting)])) }
		return parts.joined(separator: ", ")
	}

	/// ", 2 failed", or nothing.
	public var failedTail: String { failed > 0 ? ", " + L10n.tr("{{count}} failed", ["count": String(failed)]) : "" }

	/// The whole line, as a screen reader hears it.
	public var text: String { lead + failedTail }
}
