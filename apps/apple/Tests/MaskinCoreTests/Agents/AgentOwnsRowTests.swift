import Testing

@testable import MaskinCore

@Suite("AgentOwnsRow")
struct AgentOwnsRowTests {
	@Test("a viewer sees no row for an agent that owns nothing")
	func viewerEmpty() {
		#expect(AgentOwnsRow.resolve(text: "", canEdit: false, editing: false) == .hidden)
		#expect(AgentOwnsRow.resolve(text: "  \n", canEdit: false, editing: false) == .hidden)
	}

	@Test("an editor gets the add line when the agent owns nothing")
	func editorEmpty() {
		#expect(AgentOwnsRow.resolve(text: "", canEdit: true, editing: false) == .addPrompt)
	}

	@Test("text shows the Owns row to everyone")
	func withText() {
		#expect(AgentOwnsRow.resolve(text: "Weekly bets", canEdit: true, editing: false) == .owns)
		#expect(AgentOwnsRow.resolve(text: "Weekly bets", canEdit: false, editing: false) == .owns)
	}

	@Test("an editor typing into an empty field keeps the field")
	func editing() {
		#expect(AgentOwnsRow.resolve(text: "", canEdit: true, editing: true) == .owns)
		#expect(AgentOwnsRow.resolve(text: "", canEdit: false, editing: true) == .hidden)
	}
}
