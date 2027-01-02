import Foundation
import Observation

/// One row of the wrist's Chats list: the agent, when it last spoke, one plain line, an unread dot.
public struct WatchChatRow: Identifiable, Equatable, Sendable {
	/// The conversation's id.
	public let id: String
	/// The agent in the chat, whose answer the wrist shows.
	public let agentID: String
	public let name: String
	/// "5 min", "2 h", "Yesterday": empty when the chat has no message yet.
	public let time: String
	/// The latest message as one line of plain text (no markdown).
	public let line: String
	public let unread: Bool

	public init(id: String, agentID: String, name: String, time: String, line: String, unread: Bool) {
		self.id = id
		self.agentID = agentID
		self.name = name
		self.time = time
		self.line = line
		self.unread = unread
	}
}

/// One agent in the New chat picker: a name and nothing else (no role line has a source).
public struct WatchAgentChoice: Identifiable, Hashable, Sendable {
	public let id: String
	public let name: String

	public init(id: String, name: String) {
		self.id = id
		self.name = name
	}

	/// The agents a person can start a chat with: every agent, A to Z. Integration accounts and
	/// people are never offered. The Chief of Staff is flagged as a system actor, so it is let back
	/// in on purpose (the iPhone's Add people leaves it out because it is always there).
	public static func choices(from actors: [ChatActor]) -> [WatchAgentChoice] {
		actors.filter {
			$0.participant.kind == .agent && !$0.isIntegration && (!$0.isSystem || ChiefOfStaffThreads.isChiefOfStaff($0))
		}
		.map { WatchAgentChoice(id: $0.id, name: $0.participant.name) }
		.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
	}
}

/// What the Chats list decides, kept out of the views so it is testable.
public enum WatchChatList {
	/// The recent chats worth a glance: chats with a digital employee, unread first and then newest
	/// (the same rules as `WatchChat.glance`). Support chats with people outside the workspace and
	/// chats with no agent in them are not on the wrist.
	public static func rows(from conversations: [ConversationSummary], currentActorID: String?, now: Date = Date())
		-> [WatchChatRow]
	{
		let withAgent = conversations.filter { $0.external == nil && agent(in: $0, currentActorID: currentActorID) != nil }
		return WatchChat.glance(withAgent).compactMap { conversation in
			guard let agent = agent(in: conversation, currentActorID: currentActorID) else { return nil }
			return WatchChatRow(
				id: conversation.id, agentID: agent.id, name: agent.name,
				time: timeLabel(conversation.lastMessageAt, now: now),
				line: ChatPreviewText.plain(conversation.snippet ?? ""), unread: conversation.unreadCount > 0)
		}
	}

	/// The agent a row stands for: the first agent in the chat that is not the wearer.
	public static func agent(in conversation: ConversationSummary, currentActorID: String?) -> ChatParticipant? {
		conversation.participants.first { $0.kind == .agent && $0.id != currentActorID }
	}

	/// How long ago, in the fewest characters: "now", "5 min", "2 h", "Yesterday", "3 d".
	public static func timeLabel(_ date: Date?, now: Date) -> String {
		guard let date else { return "" }
		let seconds = max(0, now.timeIntervalSince(date))
		switch seconds {
		case ..<60: return "now"
		case ..<3600: return "\(Int(seconds / 60)) min"
		case ..<86_400: return "\(Int(seconds / 3600)) h"
		case ..<172_800: return "Yesterday"
		default: return "\(Int(seconds / 86_400)) d"
		}
	}

	/// The line over an old list: "Offline · updated 12 min ago". Nil when no time is known.
	public static func offlineLabel(updatedAt: Date?, now: Date) -> String? {
		guard let updatedAt else { return nil }
		let ago = timeLabel(updatedAt, now: now)
		return ago == "now" ? "Offline · updated just now" : "Offline · updated \(ago) ago"
	}
}

/// The wrist's list of earlier chats, read through the same shared chat loading the iPhone uses
/// (`ConversationsStore`), so the same chats show on iPhone and web.
@MainActor
@Observable
public final class WatchChatsStore {
	/// The New chat picker's agents: loading, loaded (maybe none), or the read failed.
	public enum AgentsPhase: Equatable, Sendable {
		case idle, loading, loaded
		case failed
	}

	private let conversations: ConversationsStore
	private let currentActorID: String?
	@ObservationIgnored private let makeChat: @MainActor (String) -> ChatStore
	@ObservationIgnored private let readActors: @MainActor () async throws -> [ChatActor]
	public private(set) var agents: [WatchAgentChoice] = []
	public private(set) var agentsPhase: AgentsPhase = .idle

	public init(
		conversations: ConversationsStore, currentActorID: String?,
		makeChat: @escaping @MainActor (String) -> ChatStore,
		readActors: @escaping @MainActor () async throws -> [ChatActor] = { [] }
	) {
		self.conversations = conversations
		self.currentActorID = currentActorID
		self.makeChat = makeChat
		self.readActors = readActors
	}

	/// A store for the signed-in person in the current workspace, with the list cached on disk so
	/// it still opens offline. Nil when nobody is signed in.
	public static func live(environment: AppEnvironment) -> WatchChatsStore? {
		guard let workspace = environment.workspaceId, let session = environment.auth.session else { return nil }
		let api = APIChatsSource(client: environment.client, workspaceID: workspace)
		let conversations = ConversationsStore(api: api, events: nil, cache: environment.snapshotCache)
		return WatchChatsStore(
			conversations: conversations, currentActorID: session.actorId,
			makeChat: { id in
				ChatStore(
					conversationID: id, currentActorID: session.actorId, currentActorName: session.name, api: api,
					queue: ChatsRuntime.shared(environment: environment).queue, events: environment.events,
					pollInterval: .seconds(2), cache: environment.snapshotCache)
			},
			readActors: { try await api.actors() })
	}

	public var phase: ConversationsStore.Phase { conversations.phase }
	public func rows(now: Date = Date()) -> [WatchChatRow] {
		WatchChatList.rows(from: conversations.conversations, currentActorID: currentActorID, now: now)
	}

	/// The list on screen is the last one known, because the latest read failed or only the disk copy
	/// has loaded. The screen says so with `offlineLabel`.
	public var isOffline: Bool { conversations.phase == .loaded && conversations.freshness.isStale }
	public func offlineLabel(now: Date = Date()) -> String? {
		isOffline ? WatchChatList.offlineLabel(updatedAt: conversations.freshness.updatedAt, now: now) : nil
	}

	/// Read the list again: on launch, when the area shows, and after a chat is closed.
	public func load() async {
		await conversations.refresh()
	}

	/// The wrist's conversation with the agent of one row: reading the chat's last answer, replying
	/// into the same chat.
	public func thread(for row: WatchChatRow) -> WatchConversationThread {
		WatchConversationThread(chat: makeChat(row.id), chiefID: row.agentID, agentName: row.name)
	}

	/// A chat was tapped in the list: the thread to show, and the opening counted once.
	public func open(_ row: WatchChatRow) -> WatchConversationThread {
		WatchEvents.sink.record(WatchChatOpenedEvent(chatID: row.id))
		return thread(for: row)
	}
}

extension WatchChatsStore {
	/// Read the agents for the picker. Every visit reads again, so a new agent shows up.
	public func loadAgents() async {
		if agents.isEmpty { agentsPhase = .loading }
		do {
			agents = WatchAgentChoice.choices(from: try await readActors())
			agentsPhase = .loaded
		} catch {
			if agents.isEmpty { agentsPhase = .failed }
		}
	}

	/// The wearer's one direct chat with this agent, found or created, as a thread to ask in. It is
	/// the same chat iPhone and web show, and it joins the Chats list.
	public func newChatThread(with agent: WatchAgentChoice) async throws -> WatchConversationThread {
		let chat = try await conversations.openDirect(with: agent.id, title: agent.name)
		WatchEvents.sink.record(WatchChatStartedEvent(chatID: chat.id))
		return WatchConversationThread(chat: makeChat(chat.id), chiefID: agent.id, agentName: agent.name)
	}
}
