import Foundation
import MaskinCore
import Testing

@testable import MaskinFeatures

private func step(_ tool: String, running: Bool = false) -> ActivityStep {
	ActivityStep(
		id: tool, kind: .toolUse, label: "Using \(tool)", status: running ? .running : .completed, tool: tool)
}

@Suite("One working row")
struct WorkingRowTests {
	@Test("a one-to-one chat starts with Working, the step in lower case and the time")
	func oneToOne() {
		let text = LiveActivityView.rowText(
			agentName: "Developer", namesAgent: false, steps: [step("Read", running: true)], elapsed: "41s")
		#expect(text == "Working \u{00B7} reading files \u{00B7} 41s")
	}

	@Test("a group chat starts with the agent's name, because several can run at once")
	func group() {
		let text = LiveActivityView.rowText(
			agentName: "Developer", namesAgent: true, steps: [step("Read", running: true)], elapsed: "12s")
		#expect(text == "Developer \u{00B7} reading files \u{00B7} 12s")
	}

	@Test("with nothing plain to say yet the line is Working and the time, no repeated word")
	func noStepYet() {
		#expect(LiveActivityView.rowText(agentName: "Developer", namesAgent: false, steps: [], elapsed: "3s") == "Working \u{00B7} 3s")
		#expect(LiveActivityView.rowText(agentName: "Developer", namesAgent: false, steps: [], elapsed: nil) == "Working")
	}

	@Test("a tool with no plain line is named in the line")
	func namedTool() {
		let text = LiveActivityView.rowText(
			agentName: "Developer", namesAgent: false, steps: [step("create_chat", running: true)], elapsed: nil)
		#expect(text == "Working \u{00B7} saving changes")
	}
}
