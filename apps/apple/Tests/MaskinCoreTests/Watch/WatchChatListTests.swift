import Foundation
import Testing

@testable import MaskinCore

private let now = Date(timeIntervalSince1970: 1_800_000_000)
private let me = ChatParticipant(id: "me", name: "Sebastian", kind: .human)
private let forge = ChatParticipant(id: "forge", name: "Developer", kind: .agent)
private let chief = ChatParticipant(id: "cos", name: "Chief of Staff", kind: .agent)

private func convo(
	_ id: String, agents: [ChatParticipant] = [forge], minutesAgo: Double = 5, unread: Int = 0,
	snippet: String? = "Done", archived: Bool = false, external: ExternalChatSide? = nil
) -> ConversationSummary {
	ConversationSummary(
		id: id, title: id, lastMessageAt: now.addingTimeInterval(-minutesAgo * 60), archived: archived,
		unreadCount: unread, snippet: snippet, participants: [me] + agents, external: external)
}

@Suite("Watch chat list")
struct WatchChatListTests {
	@Test("a row carries the agent's name and id, the time, one plain line and the unread dot")
	func row() {
		let rows = WatchChatList.rows(
			from: [convo("a", minutesAgo: 12, unread: 2, snippet: "**PR is up** — see [the PR](https://x.io/pr/1)")],
			currentActorID: "me", now: now)
		#expect(rows.count == 1)
		#expect(rows[0].id == "a")
		#expect(rows[0].agentID == "forge")
		#expect(rows[0].name == "Developer")
		#expect(rows[0].time == "12 min")
		#expect(rows[0].line == "PR is up — see the PR")
		#expect(rows[0].unread)
	}

	@Test("unread chats come first, then the newest")
	func order() {
		let rows = WatchChatList.rows(
			from: [
				convo("old", minutesAgo: 300), convo("new", minutesAgo: 1),
				convo("unread", agents: [chief], minutesAgo: 600, unread: 1),
			], currentActorID: "me", now: now)
		#expect(rows.map(\.id) == ["unread", "new", "old"])
	}

	@Test("chats with no agent, archived chats and support chats are not on the wrist")
	func filtered() {
		let people = ConversationSummary(
			id: "people", title: "people", lastMessageAt: now, participants: [me])
		let rows = WatchChatList.rows(
			from: [people, convo("archived", archived: true), convo("support", external: .team), convo("ok")],
			currentActorID: "me", now: now)
		#expect(rows.map(\.id) == ["ok"])
	}

	@Test("the row shows the first agent that is not the wearer")
	func agentChoice() {
		let convo = convo("group", agents: [chief, forge])
		#expect(WatchChatList.agent(in: convo, currentActorID: "me")?.id == "cos")
		#expect(WatchChatList.agent(in: convo, currentActorID: "cos")?.id == "forge")
	}

	@Test("a chat with no message yet has an empty line and time")
	func emptyChat() {
		let empty = ConversationSummary(id: "e", title: "e", participants: [me, forge])
		let rows = WatchChatList.rows(from: [empty], currentActorID: "me", now: now)
		#expect(rows.first?.line == "")
		#expect(rows.first?.time == "")
	}

	@Test("the list is a glance: twelve rows at most")
	func capped() {
		let many = (0..<20).map { convo("c\($0)", minutesAgo: Double($0)) }
		#expect(WatchChatList.rows(from: many, currentActorID: "me", now: now).count == 12)
	}

	@Test("time is the fewest characters that say how long ago")
	func time() {
		#expect(WatchChatList.timeLabel(nil, now: now) == "")
		#expect(WatchChatList.timeLabel(now.addingTimeInterval(-20), now: now) == "now")
		#expect(WatchChatList.timeLabel(now.addingTimeInterval(-5 * 60), now: now) == "5 min")
		#expect(WatchChatList.timeLabel(now.addingTimeInterval(-3 * 3600), now: now) == "3 h")
		#expect(WatchChatList.timeLabel(now.addingTimeInterval(-30 * 3600), now: now) == "Yesterday")
		#expect(WatchChatList.timeLabel(now.addingTimeInterval(-4 * 86_400), now: now) == "4 d")
	}

	@Test("the offline line says when the list was last read")
	func offline() {
		#expect(WatchChatList.offlineLabel(updatedAt: now.addingTimeInterval(-12 * 60), now: now) == "Offline · updated 12 min ago")
		#expect(WatchChatList.offlineLabel(updatedAt: now.addingTimeInterval(-5), now: now) == "Offline · updated just now")
		#expect(WatchChatList.offlineLabel(updatedAt: nil, now: now) == nil)
	}
}
