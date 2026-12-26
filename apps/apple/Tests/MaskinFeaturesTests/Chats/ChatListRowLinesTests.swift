import CoreGraphics
import MaskinCore
import MaskinUI
import Testing

@testable import MaskinFeatures

@Suite("ChatListRowLines")
struct ChatListRowLinesTests {
	@Test("a topical chat leads with its subject and the agent name sits under it")
	func topicalChat() {
		let lines = ChatListRowLines.make(
			title: "Importer fix", isDirect: false, names: ["Chief of Staff"], fallbackName: "Chief of Staff")
		#expect(lines.primary == "Importer fix")
		#expect(lines.secondary == "Chief of Staff")
		#expect(lines.secondaryIsNames)
	}

	@Test("a direct message keeps the person or agent name and has no second line")
	func directMessage() {
		let lines = ChatListRowLines.make(
			title: "Chief of Staff", isDirect: true, names: ["Chief of Staff"], fallbackName: "Chief of Staff")
		#expect(lines.primary == "Chief of Staff")
		#expect(lines.secondary == nil)
	}

	@Test("a chat titled after its agent is not given a subject, and the name is not repeated")
	func titledAfterAgent() {
		let lines = ChatListRowLines.make(
			title: "Chief of Staff", isDirect: false, names: ["Chief of Staff"], fallbackName: "Chief of Staff")
		#expect(lines.primary == "Chief of Staff")
		#expect(lines.secondary == nil)
	}

	@Test("a chat still on the placeholder title keeps the names first and the title under them")
	func placeholderTitle() {
		let lines = ChatListRowLines.make(
			title: "New chat", isDirect: false, names: ["Relay", "Sage"], fallbackName: "Relay, Sage")
		#expect(lines.primary == "Relay, Sage")
		#expect(lines.secondary == "New chat")
		#expect(!lines.secondaryIsNames)
	}

	@Test("a group chat shows every agent name under the subject")
	func groupChat() {
		let lines = ChatListRowLines.make(
			title: "Outreach", isDirect: false, names: ["Chief of Staff", "Priya Rao"], fallbackName: "Chief of Staff, Priya Rao")
		#expect(lines.primary == "Outreach")
		#expect(lines.secondary == "Chief of Staff, Priya Rao")
	}

	@Test("people are circles and agents are rounded squares")
	func shapes() {
		#expect(ConversationAvatar.shape(for: .human) == .circle)
		#expect(ConversationAvatar.shape(for: .agent) == .roundedSquare)
	}

	@Test("a group's two plates overlap by 4 points inside the cluster width")
	func groupGeometry() {
		for size in [28, 32, 44] as [CGFloat] {
			let plate = ConversationAvatar.groupPlateSize(for: size)
			#expect(abs((2 * plate - ConversationAvatar.overlap) - size * ConversationAvatar.clusterScale) < 0.001)
		}
	}
}
