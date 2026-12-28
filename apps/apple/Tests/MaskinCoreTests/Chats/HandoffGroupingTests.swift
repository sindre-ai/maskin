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

	@Test("the summary line counts agents once each and puts failed in the line")
	func summaryCounts() {
		let entries = [
			entry("1", agent: "pd"), entry("2", agent: "pd", status: "failed"), entry("3", agent: "lead"),
			entry("4", agent: "sage", status: "running"), entry("5", agent: "forge", status: "pending"),
		]
		let result = HandoffGrouping.summary(for: entries)
		#expect(result?.agents == 4)
		// "pd" has a failed run, so it counts as failed, not done.
		#expect(result?.done == 1)
		#expect(result?.failed == 1)
		#expect(result?.working == 2)
		#expect(result?.text == "Handed to 4 agents, 1 done, 2 working, 1 failed")
		#expect(result?.lead == "Handed to 4 agents, 1 done, 2 working")
	}

	@Test("two runs of one agent read as one agent, and one run has no summary")
	func summaryOneAgent() {
		let two = [entry("1", agent: "pd"), entry("2", agent: "pd")]
		#expect(HandoffGrouping.summary(for: two)?.text == "Handed to 1 agent, 1 done")
		#expect(HandoffGrouping.summary(for: [entry("1", agent: "pd")]) == nil)
	}

	@Test("a run that waits on the person is its own count")
	func summaryWaitingCount() {
		var waiting = SpawnedSession(id: "w", status: "running", actorID: "a", actorName: "A", actionPrompt: "p")
		waiting.awaiting = true
		let result = HandoffGrouping.summary(for: [HandoffEntry(waiting), entry("2", agent: "b")])
		#expect(result?.text == "Handed to 2 agents, 1 done, 1 waiting")
	}
}
