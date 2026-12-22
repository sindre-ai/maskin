import Foundation
import Testing

@testable import MaskinCore

@Suite("ThreadStateText")
struct ThreadStateTextTests {
	private func item(
		_ id: Int, chat: String = "c1", count: Int = 3, unread: Int, at offset: TimeInterval
	) -> ThreadListItem {
		var root = chatMsg(id)
		root.conversationID = chat
		return ThreadListItem(
			conversationID: chat, conversationTitle: "Chat", root: root,
			summary: ThreadSummary(replyCount: count, unreadCount: unread, lastReplyID: id + 1),
			lastReply: chatMsg(id + 1, by: "relay", name: "Code Reviewer", agent: true, "Done", at: offset))
	}

	@Test("the pill says how many replies are new and when, or the total and the last time")
	func pill() {
		let unread = ThreadSummary(replyCount: 5, unreadCount: 2, lastReplyID: 9)
		let one = ThreadSummary(replyCount: 5, unreadCount: 1, lastReplyID: 9)
		let read = ThreadSummary(replyCount: 3, unreadCount: 0, lastReplyID: 9)
		let single = ThreadSummary(replyCount: 1, unreadCount: 0, lastReplyID: 9)
		#expect(ThreadStateText.pill(unread, clock: "14:52") == "2 new replies · 14:52")
		#expect(ThreadStateText.pill(one, clock: "13:40") == "1 new reply · 13:40")
		#expect(ThreadStateText.pill(read, clock: "14:52") == "3 replies · last 14:52")
		#expect(ThreadStateText.pill(single, clock: "15:12") == "1 reply · last 15:12")
	}

	@Test("without a time the time part is left out")
	func pillWithoutTime() {
		#expect(
			ThreadStateText.pill(ThreadSummary(replyCount: 5, unreadCount: 2, lastReplyID: 9), clock: nil)
				== "2 new replies")
		#expect(
			ThreadStateText.pill(ThreadSummary(replyCount: 3, unreadCount: 0, lastReplyID: 9), clock: nil)
				== "3 replies")
	}

	@Test("a row reads the unread count and time, or who spoke last")
	func row() {
		#expect(ThreadStateText.row(item(1, unread: 2, at: 5), clock: "14:52") == "2 new replies · 14:52")
		#expect(ThreadStateText.row(item(1, unread: 0, at: 5), clock: "14:52") == "3 replies · last from Code Reviewer")
		let bare = ThreadListItem(
			conversationID: "c1", conversationTitle: "Chat", root: chatMsg(1),
			summary: ThreadSummary(replyCount: 2, lastReplyID: 2), lastReply: nil)
		#expect(ThreadStateText.row(bare, clock: nil) == "2 replies")
	}

	@Test("the header button names how many threads have news")
	func headerLabel() {
		#expect(ThreadStateText.headerLabel(unreadThreads: 2) == "Threads, 2 with new replies")
		#expect(ThreadStateText.headerLabel(unreadThreads: 1) == "Threads, 1 with new replies")
		#expect(ThreadStateText.headerLabel(unreadThreads: 0) == "Threads")
	}

	@Test("one chat's threads are flat: unread first, then the rest, each newest first")
	func inChat() {
		let rows = [
			item(1, unread: 0, at: 10), item(2, unread: 1, at: 5), item(3, unread: 0, at: 20),
			item(4, unread: 2, at: 8), item(5, chat: "other", unread: 3, at: 99),
		]
		#expect(ThreadStateText.inChat(rows, conversationID: "c1").map { $0.root.serverID } == [4, 2, 3, 1])
		#expect(ThreadStateText.inChat(rows, conversationID: "none").isEmpty)
	}

	@Test("the unread count is threads with news in that chat only")
	func unreadThreads() {
		let rows = [
			item(1, unread: 0, at: 10), item(2, unread: 1, at: 5), item(4, unread: 2, at: 8),
			item(5, chat: "other", unread: 3, at: 99),
		]
		#expect(ThreadStateText.unreadThreadCount(rows, conversationID: "c1") == 2)
		#expect(ThreadStateText.unreadThreadCount(rows, conversationID: "other") == 1)
		#expect(ThreadStateText.unreadThreadCount([], conversationID: "c1") == 0)
	}

	@Test("the clock is the 24-hour wall time in the given zone")
	func clock() {
		let date = Date(timeIntervalSince1970: 1_790_000_000)  // 2026-09-21 14:13:20 UTC
		let utc = TimeZone(identifier: "UTC")!
		let oslo = TimeZone(identifier: "Europe/Oslo")!
		#expect(ThreadStateText.clock(date, timeZone: utc) == "14:13")
		#expect(ThreadStateText.clock(date, timeZone: oslo) == "16:13")
		#expect(ThreadStateText.clock(nil) == nil)
	}
}
