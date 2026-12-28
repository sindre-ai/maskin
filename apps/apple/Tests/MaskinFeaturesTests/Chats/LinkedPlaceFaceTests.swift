import Foundation
import MaskinCore
import Testing

@testable import MaskinFeatures

@Suite("Linked agent and chat faces")
struct LinkedPlaceFaceTests {
	private let agentTarget = LinkedTarget(kind: .agent, uuid: "11111111-2222-3333-4444-555555555555")
	private let chatTarget = LinkedTarget(kind: .chat, uuid: "33333333-2222-3333-4444-555555555555")

	@Test("an agent that is running reads Working with the Working mark; one that is not reads Idle")
	func workingAgainstIdle() {
		let working = LinkedPlaceFace(agent: LinkedAgent(target: agentTarget, name: "Developer", isWorking: true, waiting: 3))
		#expect(working.badge?.text == "Working" && working.badge?.working == true)
		#expect(working.accessibilityName == "Agent, Working: Developer")
		let idle = LinkedPlaceFace(agent: LinkedAgent(target: agentTarget, name: "Developer", isWorking: false))
		#expect(idle.badge?.text == "Idle" && idle.badge?.working == false)
	}

	@Test("an agent whose sessions could not be read has no badge, never a guess")
	func unknownState() {
		let face = LinkedPlaceFace(agent: LinkedAgent(target: agentTarget, name: "Developer", isWorking: nil))
		#expect(face.badge == nil)
		#expect(face.accessibilityName == "Agent: Developer")
	}

	@Test("an agent card shows its initials avatar and how many sessions wait, and nothing else")
	func agentFace() {
		let face = LinkedPlaceFace(
			agent: LinkedAgent(target: agentTarget, name: "Developer", summary: "Ships code.", isWorking: false, waiting: 2))
		#expect(face.avatarName == "Developer" && face.avatarSeed == agentTarget.uuid)
		#expect(face.note == "2 waiting")
	}

	@Test("the fuller agent card adds what it does now, when it was last active and its skills")
	func fullAgentFace() {
		let date = Date(timeIntervalSince1970: 1_790_000_000)
		let face = LinkedPlaceFace(
			fullAgent: LinkedAgent(
				target: agentTarget, name: "Developer", isWorking: true, waiting: 1, currentItem: "Fix login",
				lastActive: date, skills: ["a", "b", "c", "d"]))
		#expect(face.facts.map(\.label) == ["Doing now", "Last active", "Skills"])
		#expect(face.facts[0].text == "Fix login")
		#expect(face.facts[1].date == date)
		#expect(face.facts[2].text == "a, b, c +1")
		#expect(face.note == "1 waiting")
	}

	@Test("the fuller agent card leaves out the rows it has nothing for")
	func fullAgentFaceWithoutDetails() {
		let face = LinkedPlaceFace(fullAgent: LinkedAgent(target: agentTarget, name: "Developer", isWorking: false))
		#expect(face.facts.isEmpty)
	}

	@Test("an agent with nothing waiting shows no waiting line")
	func nothingWaiting() {
		let face = LinkedPlaceFace(agent: LinkedAgent(target: agentTarget, name: "Developer", isWorking: true))
		#expect(face.note == nil)
	}

	@Test("queued, pending and starting sessions count as waiting; running and finished ones do not")
	func waitingCount() {
		let statuses = ["queued", "pending", "starting", "running", "completed", "failed", "snapshotting"]
		let sessions = statuses.enumerated().map { AgentSession(id: "s\($0.offset)", actorID: "a", status: $0.element) }
		#expect(LinkedAgent.waitingCount(of: sessions) == 3)
	}

	@Test("a chat shows the last words with their author and only Archived as a state, never pinned, people or time")
	func chatFace() {
		let date = Date(timeIntervalSince1970: 1_790_000_000)
		let chat = LinkedChat(
			target: chatTarget, title: "Launch plan", isPinned: true, lastAuthorID: "a1", lastAuthorName: "Relay",
			lastAuthorIsAgent: true, lastText: "Friday.", people: ["Sam", "Relay"], updatedAt: date)
		let face = LinkedPlaceFace(chat: chat)
		#expect(face.badge == nil)
		#expect(face.summary == "Relay: Friday.")
		#expect(face.accessibilityName == "Chat: Launch plan")
		let archived = LinkedPlaceFace(chat: LinkedChat(target: chatTarget, title: "Launch plan", isPinned: true, isArchived: true))
		#expect(archived.badge?.text == "Archived" && archived.badge?.working == false)
		#expect(archived.accessibilityName == "Chat, Archived: Launch plan")
		let plain = LinkedPlaceFace(chat: LinkedChat(target: chatTarget, title: "Launch plan"))
		#expect(plain.badge == nil && plain.accessibilityName == "Chat: Launch plan")
	}
}
