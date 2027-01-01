import Foundation
import Testing

@testable import MaskinCore

private func actor(
	_ id: String, _ name: String, kind: ChatParticipant.Kind = .agent, system: Bool = false,
	integration: Bool = false
) -> ChatActor {
	ChatActor(
		participant: ChatParticipant(id: id, name: name, kind: kind), isSystem: system, isIntegration: integration)
}

@Suite("Watch agent picker")
struct WatchAgentChoiceTests {
	@Test("agents are offered A to Z, by name only")
	func agentsSorted() {
		let choices = WatchAgentChoice.choices(from: [
			actor("2", "Strategist"), actor("1", "developer"), actor("3", "Code Reviewer"),
		])
		#expect(choices.map(\.name) == ["Code Reviewer", "developer", "Strategist"])
		#expect(choices.map(\.id) == ["3", "1", "2"])
	}

	@Test("people and integration accounts are never offered")
	func noPeopleNoIntegrations() {
		let choices = WatchAgentChoice.choices(from: [
			actor("p", "Sebastian", kind: .human), actor("g", "GitHub", integration: true), actor("a", "Developer"),
		])
		#expect(choices.map(\.name) == ["Developer"])
	}

	@Test("the Chief of Staff is let back in, another system agent is not")
	func chiefOfStaff() {
		let choices = WatchAgentChoice.choices(from: [
			actor("cos", "Chief of Staff", system: true), actor("sys", "Workspace Driver", system: true),
			actor("a", "Developer"),
		])
		#expect(choices.map(\.name) == ["Chief of Staff", "Developer"])
	}

	@Test("a workspace with no agents offers nobody")
	func none() {
		#expect(WatchAgentChoice.choices(from: []).isEmpty)
	}
}
