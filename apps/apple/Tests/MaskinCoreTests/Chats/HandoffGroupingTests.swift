import Foundation
import Testing

@testable import MaskinCore

@Suite("HandoffGrouping")
struct HandoffGroupingTests {
	private func entry(_ id: String, agent: String, status: String = "completed") -> HandoffEntry {
		HandoffEntry(
			SpawnedSession(id: id, status: status, actorID: agent, actorName: agent.capitalized, actionPrompt: "p"))
	}

	@Test("runs are grouped by agent in the order the agents first appear")
	func groups() {
		let entries = [entry("1", agent: "lead"), entry("2", agent: "pd"), entry("3", agent: "pd"), entry("4", agent: "pd")]
		let groups = HandoffGrouping.groups(entries)
		#expect(groups.map(\.id) == ["lead", "pd"])
		#expect(groups.map(\.title) == ["Lead", "Pd, 3 runs"])
	}

	@Test("collapsed it shows three agents, plus any later agent with a failed run")
	func visible() {
		let entries = ["a", "b", "c", "d", "e"].map { entry($0, agent: $0) }
			+ [entry("f", agent: "f", status: "failed")]
		let groups = HandoffGrouping.groups(entries)
		let collapsed = HandoffGrouping.visible(groups, showAll: false)
		#expect(collapsed.groups.map(\.id) == ["a", "b", "c", "f"])
		#expect(collapsed.hidden == 2)
		let all = HandoffGrouping.visible(groups, showAll: true)
		#expect(all.groups.count == 6)
		#expect(all.hidden == 0)
		// Three or fewer agents are never cut.
		#expect(HandoffGrouping.visible(Array(groups.prefix(3)), showAll: false).hidden == 0)
	}

	@Test("the header counts agents, not runs, and counts what is working")
	func header() {
		let entries = [entry("1", agent: "pd"), entry("2", agent: "pd", status: "running"), entry("3", agent: "lead")]
		#expect(HandoffGrouping.header(for: entries) == "Handed to 2 agents \u{00B7} 1 working")
		#expect(HandoffGrouping.header(for: [entry("1", agent: "pd"), entry("2", agent: "pd")]) == "Handed to 1 agent")
		#expect(HandoffGrouping.header(for: [entry("1", agent: "pd")]) == nil)
	}
}
