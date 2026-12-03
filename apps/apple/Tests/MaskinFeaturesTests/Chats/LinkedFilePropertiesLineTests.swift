import Foundation
import Testing

@testable import MaskinCore
@testable import MaskinFeatures

@Suite("Linked file properties line")
struct LinkedFilePropertiesLineTests {
	private let now = Date(timeIntervalSince1970: 100_000)
	private let strategist = ActorRef(id: "a1", name: "Strategist", isAgent: true)

	@Test("driver, attached object and age read in that order")
	func fullLine() {
		let properties = FileProperties(
			creatorID: "a1", createdAt: now.addingTimeInterval(-49 * 60), attachedTitle: "Chat redesign")
		#expect(
			LinkedFileLineItems.items(properties, creator: strategist, now: now)
				== ["Driver Strategist", "Attached to Chat redesign", "49m ago"])
	}

	@Test("an item the file does not have is left out")
	func skipsEmpty() {
		let properties = FileProperties(creatorID: "a1", createdAt: nil, attachedTitle: "  ")
		#expect(LinkedFileLineItems.items(properties, creator: strategist, now: now) == ["Driver Strategist"])
	}

	@Test("a creator not read yet is left out, never shown as an id")
	func unknownCreator() {
		let properties = FileProperties(creatorID: "a1", createdAt: now.addingTimeInterval(-3 * 3600), attachedTitle: nil)
		#expect(LinkedFileLineItems.items(properties, creator: nil, now: now) == ["3h ago"])
	}

	@Test("nothing read yet gives no line")
	func notRead() {
		#expect(LinkedFileLineItems.items(nil, creator: strategist, now: now).isEmpty)
	}
}
