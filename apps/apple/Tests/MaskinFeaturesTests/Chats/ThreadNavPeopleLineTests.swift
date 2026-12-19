import MaskinCore
import Testing

@testable import MaskinFeatures

@Suite("ThreadNav people line")
struct ThreadNavPeopleLineTests {
	private let me = ChatParticipant(id: "me", name: "Me", kind: .human)
	private let dev = ChatParticipant(id: "dev", name: "Developer", kind: .agent)
	private let rev = ChatParticipant(id: "rev", name: "Code Reviewer", kind: .agent)
	private let sam = ChatParticipant(id: "sam", name: "Sam", kind: .human)

	@Test("a chat of two reads 'You and' the other, so it does not repeat the title")
	func pair() {
		#expect(ThreadNav.peopleLine(participants: [me, dev], currentActorID: "me") == "You and Developer")
	}

	@Test("a group names two people, then counts the rest")
	func group() {
		#expect(ThreadNav.peopleLine(participants: [me, dev, rev], currentActorID: "me") == "Developer, Code Reviewer")
		#expect(
			ThreadNav.peopleLine(participants: [me, dev, rev, sam], currentActorID: "me")
				== "Developer, Code Reviewer +1")
	}

	@Test("alone in a chat")
	func alone() {
		#expect(ThreadNav.peopleLine(participants: [me], currentActorID: "me") == "Just you")
	}

	@Test("the status knows whether it is live")
	func live() {
		#expect(ThreadNavStatus.live("working").isLive)
		#expect(!ThreadNavStatus.quiet("Sales flow").isLive)
	}
}
