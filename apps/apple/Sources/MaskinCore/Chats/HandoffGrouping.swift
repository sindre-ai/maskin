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
	public var title: String { runs > 1 ? "\(name), \(runs) runs" : name }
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

	/// "Handed to 2 agents · 1 working". One run has no header.
	public static func header(for entries: [HandoffEntry]) -> String? {
		guard entries.count > 1 else { return nil }
		let agents = Set(entries.map(\.session.actorID)).count
		let working = entries.filter { $0.session.pill == .working }.count
		return "Handed to \(agents) \(agents == 1 ? "agent" : "agents")" + (working > 0 ? " \u{00B7} \(working) working" : "")
	}
}
