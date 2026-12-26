import Foundation
import Testing

@testable import MaskinCore

@Suite("ChatsPadSelection")
struct ChatsPadSelectionTests {
	private func chat(_ id: String, at seconds: Double, unread: Int = 0, later: Bool = false, archived: Bool = false)
		-> ConversationSummary
	{
		var c = ConversationSummary(
			id: id, title: id, lastMessageAt: Date(timeIntervalSince1970: seconds), archived: archived, unreadCount: unread)
		c.later = later
		return c
	}

	@Test("the chat you had open comes back")
	func lastOpen() {
		let chats = [chat("a", at: 300, unread: 2), chat("b", at: 100)]
		#expect(ChatsPadSelection.chatToOpen(lastOpenID: "b", in: chats) == "b")
	}

	@Test("without one, the newest unread chat, then the newest chat")
	func fallbacks() {
		let chats = [chat("new", at: 300), chat("unread", at: 200, unread: 1), chat("older-unread", at: 100, unread: 5)]
		#expect(ChatsPadSelection.chatToOpen(lastOpenID: nil, in: chats) == "unread")
		#expect(ChatsPadSelection.chatToOpen(lastOpenID: "gone", in: chats) == "unread")
		#expect(ChatsPadSelection.chatToOpen(lastOpenID: nil, in: [chat("x", at: 1), chat("y", at: 2)]) == "y")
	}

	@Test("Later and archived chats are not opened for the person, and no chats means no choice")
	func skipsHidden() {
		let chats = [chat("later", at: 300, unread: 1, later: true), chat("arch", at: 200, archived: true), chat("ok", at: 100)]
		#expect(ChatsPadSelection.chatToOpen(lastOpenID: nil, in: chats) == "ok")
		#expect(ChatsPadSelection.chatToOpen(lastOpenID: "arch", in: chats) == "ok")
		#expect(ChatsPadSelection.chatToOpen(lastOpenID: nil, in: []) == nil)
	}
}
