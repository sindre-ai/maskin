import Foundation
import Testing

@testable import MaskinCore

private let waitingQuestionMeta: JSONValue = .object([
	"question": .object([
		"session_id": .string("s1"),
		"questions": .array([
			.object([
				"question": .string("Which field?"), "header": .string("Field"),
				"multi_select": .bool(false),
				"options": .array([.object(["label": .string("Keep")]), .object(["label": .string("Drop")])]),
			])
		]),
	])
])

@Suite("ChatStore waiting question")
@MainActor
struct ChatStoreWaitingTests {
	@Test("an older open question is not put back once the newest one is answered")
	func newestOnly() async {
		// Q1 asked, then Q2. One typed reply closes only the newest open question (Q2), so Q1 stays
		// open in the chat but is not what the agent is waiting on.
		let h = ChatHarness(server: [
			chatMsg(1, by: "relay", agent: true, "Which field?", metadata: waitingQuestionMeta),
			chatMsg(2, by: "relay", agent: true, "Which field?", metadata: waitingQuestionMeta),
			chatMsg(3, by: "me", "Keep it"),
		])
		await h.store.start()
		#expect(h.store.answeredQuestionIDs == [2])
		#expect(h.store.openQuestion(by: "relay") == nil)
		#expect(h.store.waitingQuestion(by: "relay") == nil)
	}

	@Test("the newest open question is the one the agent waits on")
	func newestOpen() async {
		let h = ChatHarness(server: [
			chatMsg(1, by: "relay", agent: true, "Which field?", metadata: waitingQuestionMeta),
			chatMsg(2, by: "relay", agent: true, "Which field?", metadata: waitingQuestionMeta),
		])
		await h.store.start()
		#expect(h.store.openQuestion(by: "relay")?.serverID == 2)
	}
}
