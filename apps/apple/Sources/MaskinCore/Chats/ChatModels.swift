import Foundation

/// A person or agent in a conversation, or a candidate for the new-chat picker.
public struct ChatParticipant: Identifiable, Hashable, Sendable, Codable {
	public enum Kind: String, Sendable, Codable { case human, agent }

	public var id: String
	public var name: String
	public var kind: Kind

	public init(id: String, name: String, kind: Kind) {
		self.id = id
		self.name = name
		self.kind = kind
	}

	/// The backend's `actorType` is an open string; anything that isn't "agent" is a person.
	public init(id: String, name: String, actorType: String) {
		self.init(id: id, name: name, kind: actorType == "agent" ? .agent : .human)
	}
}

/// A workspace actor offered in the new-chat picker, with the run state agents report.
public struct ChatActor: Identifiable, Hashable, Sendable {
	public enum AgentState: String, Sendable { case idle, running, paused, failed, unknown }

	public var participant: ChatParticipant
	public var agentState: AgentState
	public var summary: String?
	public var isSystem: Bool
	/// An integration account (GitHub, Gmail, Google Calendar ...): actor type "system". The API does
	/// not flag these `isSystem`, and they are never someone to add to a chat.
	public var isIntegration: Bool
	/// The agent's own one-tap openers, already normalised (`StarterPrompts.normalize`). Empty for
	/// people and for an agent that set none.
	public var starterPrompts: [String]

	public var id: String { participant.id }

	public init(
		participant: ChatParticipant, agentState: AgentState = .idle, summary: String? = nil,
		isSystem: Bool = false, isIntegration: Bool = false, starterPrompts: [String] = []
	) {
		self.participant = participant
		self.agentState = agentState
		self.summary = summary
		self.isSystem = isSystem
		self.isIntegration = isIntegration
		self.starterPrompts = starterPrompts
	}
}

/// Why a chat's last turn stopped. The list row says it in red under the title.
public enum ChatStopReason: String, Hashable, Sendable, Codable {
	case usageLimit = "usage_limit"
	case connection
	case other

	/// Reads the server's open string; anything unknown is `other`.
	public init(serverValue: String?) { self = serverValue.flatMap(Self.init(rawValue:)) ?? .other }

	/// The preview line of a stopped chat, verbatim from the chat list addendum.
	public var line: String {
		switch self {
		case .usageLimit: L10n.tr("Stopped. Usage limit reached.")
		case .connection: L10n.tr("Stopped. Connection dropped.")
		case .other: L10n.tr("Stopped. Something went wrong.")
		}
	}

	/// What a screen reader says for the marker.
	public var accessibilityLabel: String {
		switch self {
		case .usageLimit: L10n.tr("Stopped, usage limit reached")
		case .connection: L10n.tr("Stopped, connection dropped")
		case .other: L10n.tr("Stopped, something went wrong")
		}
	}
}

/// An agent running in a chat right now, with the session that belongs to that chat.
public struct ChatWorkingAgent: Hashable, Sendable, Codable {
	public var agentID: String
	public var sessionID: String
	public init(agentID: String, sessionID: String) {
		self.agentID = agentID
		self.sessionID = sessionID
	}
}

/// One row of the Chats list, and the header of an open thread.
public struct ConversationSummary: Identifiable, Hashable, Sendable, Codable {
	public var id: String
	public var title: String
	public var lastMessageAt: Date?
	public var createdAt: Date?
	public var pinned: Bool
	public var archived: Bool
	public var unreadCount: Int
	/// Preview of the latest message (list responses only).
	public var snippet: String?
	public var snippetActorName: String?
	/// Who wrote the latest message (list responses only): a tick before the preview when it is you.
	public var snippetActorID: String?
	/// Set on the direct message (DM) of a pair, nil on every topical chat (list responses only).
	/// The list tells the two apart by this alone, never by title or participant count.
	public var directPairKey: String?
	public var participants: [ChatParticipant]
	/// The caller's read cursor (detail responses only).
	public var lastReadMessageID: Int?
	/// An agent in this chat waits for the person (list responses only). Read from the session that
	/// belongs to this chat, not from the agent's global state.
	public var needsYou: Bool
	/// Agents running in this chat, each with its session (list responses only).
	public var working: [ChatWorkingAgent]
	/// The caller put this chat on Later: it is out of All until a new message arrives. Per person.
	public var later: Bool
	/// Set when the last turn failed. A new reason replaces the old one when a retry fails again.
	public var stopReason: ChatStopReason?
	/// The newest message from a person, which Retry runs again. Set with `stopReason`.
	public var retryMessageID: Int?
	/// Tags on the chat, for Group by Tag.
	public var tags: [String]
	/// Set when this chat is one half of a support chat between a customer workspace and ours:
	/// `.customer` for the copy in the customer's workspace, `.team` for ours. Nil on every other
	/// chat, and on a server that does not know the field.
	public var external: ExternalChatSide?

	public init(
		id: String, title: String, lastMessageAt: Date? = nil, createdAt: Date? = nil,
		pinned: Bool = false, archived: Bool = false, unreadCount: Int = 0, snippet: String? = nil,
		snippetActorName: String? = nil, snippetActorID: String? = nil, directPairKey: String? = nil,
		participants: [ChatParticipant] = [], lastReadMessageID: Int? = nil, needsYou: Bool = false,
		working: [ChatWorkingAgent] = [], later: Bool = false, stopReason: ChatStopReason? = nil,
		retryMessageID: Int? = nil, retryAgentID: String? = nil, tags: [String] = [],
		external: ExternalChatSide? = nil
	) {
		self.external = external
		self.needsYou = needsYou
		self.working = working
		self.later = later
		self.stopReason = stopReason
		self.retryMessageID = retryMessageID
		self.tags = tags
		self.id = id
		self.title = title
		self.lastMessageAt = lastMessageAt
		self.createdAt = createdAt
		self.pinned = pinned
		self.archived = archived
		self.unreadCount = unreadCount
		self.snippet = snippet
		self.snippetActorName = snippetActorName
		self.snippetActorID = snippetActorID
		self.directPairKey = directPairKey
		self.participants = participants
		self.lastReadMessageID = lastReadMessageID
	}

	/// The date the list sorts and groups by.
	public var activityDate: Date? { lastMessageAt ?? createdAt }
	/// A stopped chat can run its last person message again.
	public var canRetry: Bool { stopReason != nil && retryMessageID != nil }
	public var isUnread: Bool { unreadCount > 0 }
	/// The title every new chat starts with. It names nothing, so a search never counts its words.
	public static let placeholderTitle = "New chat"
	/// The chat has no title of its own yet: empty, or still the placeholder.
	public var hasPlaceholderTitle: Bool { Self.isPlaceholder(title) }
	public static func isPlaceholder(_ title: String) -> Bool {
		let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
		return trimmed.isEmpty || trimmed.caseInsensitiveCompare(placeholderTitle) == .orderedSame
	}
	/// The pair's direct message, as opposed to a topical chat with the same two people.
	public var isDirect: Bool { directPairKey != nil }
}

public struct ConversationPage: Sendable, Equatable {
	public var conversations: [ConversationSummary]
	public var hasMore: Bool
	public init(conversations: [ConversationSummary], hasMore: Bool) {
		self.conversations = conversations
		self.hasMore = hasMore
	}
}

/// One message in a thread. `id` is stable for the life of the row (an optimistic message keeps
/// its id when the server confirms it), so SwiftUI never re-creates the row on send.
public struct ChatMessage: Identifiable, Equatable, Sendable {
	public enum Status: Equatable, Sendable {
		case sent
		case sending
		/// Held back (offline, signed out, backing off); the reason is for the user.
		case waiting(String)
		case failed(String)
	}

	public var id: String
	/// The server's message id; nil until the server has accepted it.
	public var serverID: Int?
	public var conversationID: String
	public var actorID: String
	public var actorName: String
	public var author: ChatParticipant.Kind
	/// `message`, or `system` for a centred divider line.
	public var kind: String
	public var content: String
	public var createdAt: Date?
	public var editedAt: Date?
	public var metadata: JSONValue?
	public var status: Status
	/// For a message this client is sending: the key that makes a retry idempotent.
	public var idempotencyKey: String?
	/// Sub-agent sessions this message handed work to; the thread shows a row for each.
	public var spawnedSessions: [SpawnedSession]
	/// The root message's server id when this is a reply inside a thread.
	public var threadRootID: Int?
	/// A thread reply the author also posted to the main timeline.
	public var alsoInChannel: Bool
	/// On a thread root that has replies: the server's summary of them.
	public var thread: ThreadSummary?
	/// Emoji on this message, in the order each was first used.
	public var reactions: [MessageReaction]
	/// The agent session that wrote this message, when the server recorded one. A question card and
	/// the words of the same turn share it.
	public var sessionID: String?

	public init(
		id: String, serverID: Int? = nil, conversationID: String, actorID: String, actorName: String,
		author: ChatParticipant.Kind, kind: String = "message", content: String, createdAt: Date? = nil,
		editedAt: Date? = nil, metadata: JSONValue? = nil, status: Status = .sent,
		idempotencyKey: String? = nil, spawnedSessions: [SpawnedSession] = [],
		threadRootID: Int? = nil, alsoInChannel: Bool = false, thread: ThreadSummary? = nil,
		reactions: [MessageReaction] = []
	) {
		self.reactions = reactions
		self.spawnedSessions = spawnedSessions
		self.threadRootID = threadRootID
		self.alsoInChannel = alsoInChannel
		self.thread = thread
		self.id = id
		self.serverID = serverID
		self.conversationID = conversationID
		self.actorID = actorID
		self.actorName = actorName
		self.author = author
		self.kind = kind
		self.content = content
		self.createdAt = createdAt
		self.editedAt = editedAt
		self.metadata = metadata
		self.status = status
		self.idempotencyKey = idempotencyKey
	}

	/// A message as the server returned it.
	public static func confirmed(
		serverID: Int, conversationID: String, actorID: String, actorName: String,
		author: ChatParticipant.Kind, kind: String = "message", content: String, createdAt: Date? = nil,
		editedAt: Date? = nil, metadata: JSONValue? = nil, spawnedSessions: [SpawnedSession] = [],
		threadRootID: Int? = nil, alsoInChannel: Bool = false, thread: ThreadSummary? = nil,
		reactions: [MessageReaction] = []
	) -> ChatMessage {
		ChatMessage(
			id: "m\(serverID)", serverID: serverID, conversationID: conversationID, actorID: actorID,
			actorName: actorName, author: author, kind: kind, content: content, createdAt: createdAt,
			editedAt: editedAt, metadata: metadata, spawnedSessions: spawnedSessions,
			threadRootID: threadRootID, alsoInChannel: alsoInChannel, thread: thread, reactions: reactions)
	}

	public var isSystem: Bool { kind == "system" }
	/// A reply inside a thread (it hangs under a root message).
	public var isThreadReply: Bool { threadRootID != nil }
	/// Replies stay out of the main timeline unless the author also sent them there.
	/// A hidden nudge that failed to send stays visible, so there is something to retry or discard: otherwise
	/// the card says "Allowed" and the agent was never told, with nothing on screen to show it.
	public var showsInTimeline: Bool { (threadRootID == nil || alsoInChannel) && (!isHiddenFromChat || isFailed) }
	public var isPending: Bool { serverID == nil }

	/// An agent's end-of-turn reply that the backend marked as an error (model API failure,
	/// credentials, …). The UI offers "Try again" on these.
	public var isErrorReply: Bool {
		metadata?["final_output"]?["is_error"]?.boolValue == true
	}

	/// The provider's own text behind a failed run, kept on the message for the card's Details fold.
	public var errorDetail: String? {
		let text = metadata?["final_output"]?["error_detail"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
		return text?.isEmpty == false ? text : nil
	}

	/// The failed-run card's cause line: the first line of the provider's text, cut short and ended with
	/// a full stop. With nothing kept, the plain fallback.
	public var failureCause: String {
		guard let first = errorDetail?.split(separator: "\n").first.map({ $0.trimmingCharacters(in: .whitespaces) }),
			!first.isEmpty
		else { return L10n.tr("Something went wrong.") }
		let cut = first.count > 160 ? String(first.prefix(159)) + "…" : first
		return cut.last.map { ".!?".contains($0) } == true ? cut : cut + "."
	}

	/// The server writes "Nothing was created." only when the turn ran no tools.
	public var failureCreatedNothing: Bool { content.contains("Nothing was created.") }

	/// The agent's end-of-turn reply (the web's `metadata.source == 'final_output'`).
	public var isFinalOutput: Bool {
		metadata?["source"]?.stringValue == "final_output" || metadata?["final_output"] != nil
	}

	/// A spoken line of a live voice call, which the server saves into the thread as the call runs
	/// (`metadata.source == 'voice'`).
	public var isVoiceTranscript: Bool { metadata?["source"]?.stringValue == "voice" }

	/// One to three emoji and nothing else: shown large, without a bubble, as chat apps do.
	public var isEmojiOnly: Bool {
		let text = content.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !text.isEmpty, text.count <= 3 else { return false }
		return text.allSatisfy { character in
			// Past U+238C skips digits, #, * and © ® ™, which Unicode also marks as emoji.
			guard let first = character.unicodeScalars.first else { return false }
			return first.properties.isEmoji && first.value > 0x238C
		}
	}

	/// A person can fix their own sent words. Agent turns are session artifacts, and a message
	/// the server hasn't accepted yet has no id to edit.
	public func canEdit(by actorID: String?) -> Bool {
		serverID != nil && kind == "message" && author == .human && actorID != nil && self.actorID == actorID
			&& !isFailed
	}

	public var isFailed: Bool {
		if case .failed = status { return true }
		return false
	}

	/// A reply quotes the message it answers as a leading markdown blockquote (`ChatQuote.make`):
	/// `> **Name**` then the quoted lines. Split it off so the bubble can draw it as a quote rule
	/// and render only the reply itself as the message body.
	public var quotedReply: QuotedReply? { QuotedReply.parse(content) }
}

/// The quote at the top of a reply bubble: who is quoted, what they said, and the reply text.
public struct QuotedReply: Equatable, Sendable {
	public var author: String
	public var text: String
	/// The message with the quote removed.
	public var body: String

	public init(author: String, text: String, body: String) {
		self.author = author
		self.text = text
		self.body = body
	}

	/// Recognises exactly the shape `ChatQuote.make` writes: a blockquote whose first line is a
	/// bold name, followed by the reply. Any other blockquote is ordinary markdown.
	public static func parse(_ content: String) -> QuotedReply? {
		// Most messages are not replies: bail before splitting a long message into lines on every row update.
		guard content.hasPrefix("> **") else { return nil }
		let lines = content.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
		guard let first = lines.first, first.hasPrefix("> **"), first.hasSuffix("**"), first.count > 6 else {
			return nil
		}
		let author = String(first.dropFirst(4).dropLast(2))
		var quoted: [String] = []
		var index = 1
		while index < lines.count, lines[index].hasPrefix(">") {
			let line = lines[index].dropFirst().trimmingCharacters(in: .whitespaces)
			if !line.isEmpty { quoted.append(line) }
			index += 1
		}
		guard !author.isEmpty, !quoted.isEmpty else { return nil }
		let body = lines[index...].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
		return QuotedReply(author: author, text: quoted.joined(separator: " "), body: body)
	}
}


public struct MessagePage: Sendable, Equatable {
	/// Oldest first.
	public var messages: [ChatMessage]
	public var hasMore: Bool
	public init(messages: [ChatMessage], hasMore: Bool) {
		self.messages = messages
		self.hasMore = hasMore
	}
}

public struct ChatsError: Error, Equatable, Sendable {
	public var message: String
	/// The HTTP status of a refused write, when there was one.
	public var status: Int?
	public init(_ message: String, status: Int? = nil) {
		self.message = message
		self.status = status
	}
}

enum ChatDates {
	static func parse(_ string: String?) -> Date? {
		guard let string else { return nil }
		let withFraction = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
		return (try? withFraction.parse(string)) ?? (try? Date.ISO8601FormatStyle().parse(string))
	}
}

extension JSONValue {
	var boolValue: Bool? {
		if case .bool(let b) = self { return b }
		return nil
	}
}

/// An agent run that belongs to a conversation (a row of `GET /api/sessions?conversation_id=`).
public struct ChatAgentSession: Identifiable, Equatable, Sendable {
	public enum Status: Equatable, Sendable {
		case pending, starting, running, paused, completed, failed, timeout, other(String)

		public init(_ raw: String) {
			switch raw {
			case "pending", "queued": self = .pending
			case "starting": self = .starting
			case "running", "snapshotting": self = .running
			case "paused": self = .paused
			case "completed": self = .completed
			case "failed": self = .failed
			case "timeout": self = .timeout
			default: self = .other(raw)
			}
		}

		/// The agent is (about to be) working on the reply.
		public var isLive: Bool { self == .pending || self == .starting || self == .running }
		public var isTroubled: Bool { self == .failed || self == .timeout }
	}

	public var id: String
	public var actorID: String
	public var status: Status
	public var currentActivity: String?
	public var startedAt: Date?
	public var updatedAt: Date?
	/// The conversation message that spawned this session, when the backend recorded it.
	public var messageID: Int?
	/// When the run finished; nil while it has not.
	public var completedAt: Date?

	public init(
		id: String, actorID: String, status: Status, currentActivity: String? = nil,
		startedAt: Date? = nil, updatedAt: Date? = nil, messageID: Int? = nil, completedAt: Date? = nil
	) {
		self.id = id
		self.actorID = actorID
		self.status = status
		self.currentActivity = currentActivity
		self.startedAt = startedAt
		self.updatedAt = updatedAt
		self.messageID = messageID
		self.completedAt = completedAt
	}
}

/// Caps the server enforces (`packages/shared/src/schemas/{conversations,sessions}.ts`).
public enum ChatLimits {
	/// `GET /conversations/{id}/messages?limit=` max.
	public static let maxMessagesPage = 200
	/// `GET /conversations?limit=` max.
	public static let maxConversationsPage = 100
	/// `GET /sessions?limit=` max.
	public static let maxSessionsPage = 100
	public static let maxMessageLength = 8000
	public static let maxAttachments = 30
	/// The largest file the app accepts (5 GiB, `MAX_LARGE_FILE_SIZE_BYTES`). Over the JSON route's own
	/// cap (`FileUploadLimits`) a file goes to storage in parts.
	public static let maxFileBytes = FileUploadLimits.maxLargeFileBytes
	/// The most a message's text can be as an attached .txt: that upload is base64 JSON.
	public static let maxTextFileBytes = FileUploadLimits.maxJSONBytes
}
