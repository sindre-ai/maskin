import Foundation
import Testing

@testable import MaskinCore

private func session(_ id: String, _ status: String, at offset: TimeInterval = 0) -> SpawnedSession {
	SpawnedSession(
		id: id, status: status, actorID: "relay", actorName: "Relay", actionPrompt: "Task \(id)",
		startedAt: chatT0.addingTimeInterval(offset))
}

private func handoff(_ id: Int, _ sessions: [SpawnedSession]) -> ChatMessage {
	var message = chatMsg(id, by: "relay", agent: true, "Handed off")
	message.spawnedSessions = sessions
	return message
}

private func helperQuestion(_ id: Int, session: String) -> ChatMessage {
	chatMsg(
		id, by: "helper", agent: true, "Which one?",
		metadata: .object([
			"question": .object([
				"session_id": .string(session), "reply_to_session": .bool(true),
				"questions": .array([
					.object([
						"question": .string("Which one?"), "header": .string("Pick"),
						"multi_select": .bool(false), "options": .array([.object(["label": .string("A")])]),
					])
				]),
			])
		]))
}

@Suite("Overview background tab")
struct ChatBackgroundTests {
	@Test("sessions are grouped waiting, needs attention, working, done, newest first")
	func groups() {
		let messages = [
			handoff(1, [session("w1", "running", at: 1), session("w2", "running", at: 5), session("d1", "completed")]),
			handoff(2, [session("f1", "failed"), session("q1", "pending")]),
			helperQuestion(3, session: "q1"),
		]
		let sections = ChatBackground.sections(messages: messages, answeredQuestionIDs: [])
		#expect(sections.map(\.group) == [.waiting, .failed, .working, .done])
		#expect(sections[0].sessions.map(\.id) == ["q1"])
		#expect(sections[2].sessions.map(\.id) == ["w2", "w1"])
		#expect(ChatBackground.count(sections) == 5)
	}

	@Test("an answered question no longer holds its session in Waiting on you")
	func answeredQuestionStopsWaiting() {
		let messages = [handoff(1, [session("q1", "running")]), helperQuestion(2, session: "q1")]
		let open = ChatBackground.sections(messages: messages, answeredQuestionIDs: [])
		#expect(open.map(\.group) == [.waiting])
		let answered = ChatBackground.sections(messages: messages, answeredQuestionIDs: [2])
		#expect(answered.map(\.group) == [.working])
	}

	@Test("a session the app has no pill for is left out, and one seen twice shows once")
	func unknownAndRepeated() {
		let messages = [
			handoff(1, [session("p1", "paused"), session("s1", "running")]),
			handoff(2, [session("s1", "completed")]),
		]
		let sections = ChatBackground.sections(messages: messages, answeredQuestionIDs: [])
		#expect(sections.map(\.group) == [.done])
		#expect(sections[0].sessions.map(\.id) == ["s1"])
	}

	@Test("the summary line reads as the web's")
	func summary() {
		#expect(ChatBackground.summary([]) == "Nothing has been handed off yet.")
		let waiting = ChatBackground.sections(
			messages: [handoff(1, [session("q1", "running")]), helperQuestion(2, session: "q1")], answeredQuestionIDs: [])
		#expect(ChatBackground.summary(waiting) == "1 background session is waiting on you.")
		let working = ChatBackground.sections(
			messages: [handoff(1, [session("a", "running"), session("b", "starting")])], answeredQuestionIDs: [])
		#expect(ChatBackground.summary(working) == "2 background sessions are working.")
		let failed = ChatBackground.sections(messages: [handoff(1, [session("f", "failed")])], answeredQuestionIDs: [])
		#expect(ChatBackground.summary(failed) == "1 background session needs your attention.")
		let done = ChatBackground.sections(messages: [handoff(1, [session("d", "completed")])], answeredQuestionIDs: [])
		#expect(ChatBackground.summary(done) == "All background sessions are done.")
	}
}

@Suite("Overview computers tab")
struct ChatComputersTests {
	private func request(_ id: Int, by actor: String) -> ChatMessage {
		chatMsg(
			id, by: actor, agent: true, "Please help",
			metadata: .object(["computer_request": .object(["session_id": .string("s\(id)"), "task": .string("Solve it")])]))
	}

	@Test("an agent's latest request is open until a person writes")
	func pendingUntilAPersonWrites() {
		let open = ChatComputers.pendingRequests(messages: [chatMsg(1, by: "me"), request(2, by: "relay")])
		#expect(open.keys.sorted() == ["relay"])
		#expect(open["relay"]?.serverID == 2)
		let answered = ChatComputers.pendingRequests(messages: [request(2, by: "relay"), chatMsg(3, by: "me", "done")])
		#expect(answered.isEmpty)
	}

	@Test("two agents can each have a request open, and a newer one replaces an older one")
	func perAgent() {
		let pending = ChatComputers.pendingRequests(messages: [
			request(1, by: "relay"), request(2, by: "forge"), request(3, by: "relay"),
		])
		#expect(pending["relay"]?.serverID == 3)
		#expect(pending["forge"]?.serverID == 2)
	}
}
