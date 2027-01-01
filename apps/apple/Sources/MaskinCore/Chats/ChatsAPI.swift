import Foundation

/// Conversation-list endpoints. A protocol so `ConversationsStore` tests without a server.
public protocol ConversationsAPI: Sendable {
	/// `pinnedOnly` / `unreadOnly` are sent only when true: the server reads any present value of
	/// a boolean query (even "false") as true.
	func list(archived: Bool, pinnedOnly: Bool, unreadOnly: Bool, limit: Int, offset: Int)
		async throws -> ConversationPage
	/// The default list. With `hideQuiet` the server leaves out empty direct messages with agents,
	/// chats with retired agents and topic chats quiet for about 14 days, unless pinned or unread.
	/// Nothing is archived: they stay in search and return when a new message arrives. Sent only
	/// when true, like the other flags.
	func list(
		archived: Bool, pinnedOnly: Bool, unreadOnly: Bool, hideQuiet: Bool, limit: Int, offset: Int
	) async throws -> ConversationPage
	/// `POST /api/conversations`. Returns the created conversation.
	func create(
		title: String, participantIDs: [String], initialMessage: String?, idempotencyKey: String
	) async throws -> ConversationSummary
	/// Same, with the first message's metadata (its attachments and mentions).
	func create(
		title: String, participantIDs: [String], initialMessage: String?,
		initialMetadata: ChatSendMetadata?, idempotencyKey: String
	) async throws -> ConversationSummary
	/// `POST /api/conversations` with `direct: true`: the one stored direct message with this actor,
	/// created on first use. `title` only names it when it is created.
	func directChat(with participantID: String, title: String, idempotencyKey: String)
		async throws -> ConversationSummary
	func updateState(
		conversationID: String, pinned: Bool?, archived: Bool?, lastReadMessageID: Int?,
		markUnread: Bool
	) async throws
	/// Workspace actors for the participant picker.
	func actors() async throws -> [ChatActor]
	/// The newest message in a conversation, which "read" is recorded against. The list rows
	/// carry no message id, so marking a chat read from the list has to ask.
	func latestMessageID(conversationID: String) async throws -> Int?
	/// Threads you started or replied in, across conversations, most recently active first.
	func threads(limit: Int) async throws -> [ThreadListItem]
	/// Put a chat on Later for the caller (true) or take it back (false). The server also clears it
	/// when a new message arrives in the chat.
	func setLater(conversationID: String, later: Bool) async throws
	/// The caller's Later chats. The default list leaves them out, so the Later pill asks for them.
	func listLater(limit: Int, offset: Int) async throws -> ConversationPage
	/// The support chats (`external=true`): the customer's copy for a customer, our copy of each
	/// customer's chat for us. The External pill shows these. A source that cannot read them has none.
	func listExternal(limit: Int, offset: Int) async throws -> ConversationPage
	/// The list with the attention fields (`needs_you`, `working`, `later`, `error`) filled in. A
	/// source that cannot read them returns the plain list, so every chat reads as quiet.
	func listWithAttention(
		archived: Bool, pinnedOnly: Bool, unreadOnly: Bool, hideQuiet: Bool, limit: Int, offset: Int
	) async throws -> ConversationPage
	/// Ask the agent to answer `messageID` again: the same route as Retry inside the thread.
	func retry(conversationID: String, messageID: Int, agentID: String?) async throws
}

extension ConversationsAPI {
	public func create(
		title: String, participantIDs: [String], initialMessage: String?,
		initialMetadata: ChatSendMetadata?, idempotencyKey: String
	) async throws -> ConversationSummary {
		try await create(
			title: title, participantIDs: participantIDs, initialMessage: initialMessage,
			idempotencyKey: idempotencyKey)
	}

	/// Sources without a stored direct message (test doubles) start a plain chat.
	public func directChat(with participantID: String, title: String, idempotencyKey: String)
		async throws -> ConversationSummary
	{
		try await create(
			title: title, participantIDs: [participantID], initialMessage: nil, idempotencyKey: idempotencyKey)
	}

	public func latestMessageID(conversationID: String) async throws -> Int? { nil }
	public func threads(limit: Int) async throws -> [ThreadListItem] { [] }
	public func setLater(conversationID: String, later: Bool) async throws {
		throw ChatsError(L10n.tr("Later isn't available here."))
	}
	public func listLater(limit: Int, offset: Int) async throws -> ConversationPage {
		ConversationPage(conversations: [], hasMore: false)
	}
	public func listExternal(limit: Int, offset: Int) async throws -> ConversationPage {
		ConversationPage(conversations: [], hasMore: false)
	}
	public func listWithAttention(
		archived: Bool, pinnedOnly: Bool, unreadOnly: Bool, hideQuiet: Bool, limit: Int, offset: Int
	) async throws -> ConversationPage {
		try await list(
			archived: archived, pinnedOnly: pinnedOnly, unreadOnly: unreadOnly, hideQuiet: hideQuiet,
			limit: limit, offset: offset)
	}
	public func retry(conversationID: String, messageID: Int, agentID: String?) async throws {
		throw ChatsError(L10n.tr("Retry isn't available here."))
	}

	/// Sources that cannot filter on the server (test doubles) return the whole list.
	public func list(
		archived: Bool, pinnedOnly: Bool, unreadOnly: Bool, hideQuiet: Bool, limit: Int, offset: Int
	) async throws -> ConversationPage {
		try await list(
			archived: archived, pinnedOnly: pinnedOnly, unreadOnly: unreadOnly, limit: limit, offset: offset)
	}

	public func list(archived: Bool, limit: Int, offset: Int) async throws -> ConversationPage {
		try await list(archived: archived, pinnedOnly: false, unreadOnly: false, limit: limit, offset: offset)
	}
}

/// Thread endpoints for one workspace.
extension ChatAPI {
	/// Sources that cannot edit (test doubles, read-only mirrors) fail with a plain message.
	public func edit(conversationID: String, messageID: Int, content: String) async throws -> ChatMessage {
		throw ChatsError(L10n.tr("Editing isn't available here."))
	}
}

public protocol ChatAPI: Sendable {
	func detail(conversationID: String) async throws -> ConversationSummary
	/// Newest page first server-side; returned oldest-first here. `beforeID` pages into the past,
	/// `afterID` fetches only what is newer than a known message.
	func messages(
		conversationID: String, beforeID: Int?, afterID: Int?, limit: Int
	) async throws -> MessagePage
	func send(
		conversationID: String, content: String, metadata: ChatSendMetadata?, idempotencyKey: String
	) async throws -> ChatMessage
	/// The same, as a reply inside a thread. A source without threads refuses rather than
	/// quietly posting it to the main timeline.
	func send(
		conversationID: String, content: String, metadata: ChatSendMetadata?, thread: ChatSendThread?,
		idempotencyKey: String
	) async throws -> ChatMessage
	/// The replies of one thread, oldest first.
	func threadReplies(conversationID: String, rootID: Int) async throws -> [ChatMessage]
	/// Add (`add`) or take back your `emoji` on a message.
	func react(conversationID: String, messageID: Int, emoji: String, add: Bool) async throws
	/// Advance the caller's read marker for a thread to `lastMessageID`.
	func markThreadRead(conversationID: String, rootID: Int, lastMessageID: Int) async throws
	/// Ask the agents to answer again (`POST …/messages/{id}/retry`).
	func retry(conversationID: String, messageID: Int, agentID: String?) async throws
	func markRead(conversationID: String, lastMessageID: Int) async throws
	/// Replace the text of a message you wrote (`PATCH …/messages/{id}`); returns the stored row.
	func edit(conversationID: String, messageID: Int, content: String) async throws -> ChatMessage
	func addParticipants(conversationID: String, actorIDs: [String]) async throws
	func removeParticipant(conversationID: String, actorID: String) async throws
	func rename(conversationID: String, title: String) async throws
	func actors() async throws -> [ChatActor]
	/// Agent sessions that belong to this conversation, newest first.
	func sessions(conversationID: String) async throws -> [ChatAgentSession]
	func stopSession(sessionID: String) async throws
	func resumeSession(sessionID: String) async throws
	/// Answers a question card without posting a message (`POST .../messages/{id}/answer`). The
	/// server stamps the card and tells the agent; the reply is the stamp it saved.
	func answerQuestionCard(conversationID: String, messageID: Int, answers: [ChatQuestionAnswer.Answer]) async throws
		-> ChatQuestionStamp
	/// Answer a question a helper agent asked (`POST /api/sessions/{id}/input` with `question_answer`).
	/// A helper is not in the chat, so the answer goes to its own session, as on web.
	func answerHelperQuestion(sessionID: String, content: String, answer: ChatQuestionAnswer) async throws
	/// The workspace's recorded events from `after` (to `before` when given), newest page first,
	/// read in pages of 100 up to `maxEvents` (`GET /api/events/history`). What the Overview's Items
	/// tab sorts into what this chat's sessions produced.
	func sessionEvents(after: Date, before: Date?, maxEvents: Int) async throws -> [ChatSessionEvent]
}

extension ChatAPI {
	public func send(
		conversationID: String, content: String, metadata: ChatSendMetadata?, thread: ChatSendThread?,
		idempotencyKey: String
	) async throws -> ChatMessage {
		guard thread == nil else { throw ChatsError(L10n.tr("Threads aren't available here.")) }
		return try await send(
			conversationID: conversationID, content: content, metadata: metadata,
			idempotencyKey: idempotencyKey)
	}
	public func threadReplies(conversationID: String, rootID: Int) async throws -> [ChatMessage] { [] }
	public func react(conversationID: String, messageID: Int, emoji: String, add: Bool) async throws {
		throw ChatsError(L10n.tr("Reactions aren't available here."))
	}
	public func markThreadRead(conversationID: String, rootID: Int, lastMessageID: Int) async throws {}
	public func removeParticipant(conversationID: String, actorID: String) async throws {
		throw ChatsError(L10n.tr("Removing people isn't available."))
	}
	public func rename(conversationID: String, title: String) async throws {
		throw ChatsError(L10n.tr("Renaming isn't available."))
	}
	public func sessions(conversationID: String) async throws -> [ChatAgentSession] { [] }
	public func stopSession(sessionID: String) async throws {
		throw ChatsError(L10n.tr("Stopping isn't available."))
	}
	public func resumeSession(sessionID: String) async throws {
		throw ChatsError(L10n.tr("Resuming isn't available."))
	}
	public func answerQuestionCard(conversationID: String, messageID: Int, answers: [ChatQuestionAnswer.Answer])
		async throws -> ChatQuestionStamp
	{
		throw ChatsError(L10n.tr("Answering from the card isn't available here."), status: 404)
	}
	public func answerHelperQuestion(sessionID: String, content: String, answer: ChatQuestionAnswer) async throws {
		throw ChatsError(L10n.tr("Answering a helper isn't available here."))
	}
	public func sessionEvents(after: Date, before: Date?, maxEvents: Int) async throws -> [ChatSessionEvent] { [] }
}

/// A non-2xx answer from a write, kept as a status so the outbox can tell "will never work"
/// (4xx) from "try again" (5xx, offline).
public struct ChatsHTTPError: Error, Equatable, Sendable {
	/// What a send refused for holding a secret says (`RAW_SECRET_DETECTED` on the server).
	public static var rawSecretMessage: String {
		L10n.tr("That message looks like it contains a secret, so it wasn't sent. Cut the secret out, or save it to the Keychain.")
	}

	public var status: Int
	public var message: String
	public init(status: Int, message: String) {
		self.status = status
		self.message = message
	}
}

/// Uploads one file to the workspace. Bytes in memory go as base64 JSON (`POST /api/files`, 10 MB cap,
/// 50 MB for video); a file on disk of any size up to 5 GB can also go straight to storage in parts.
public protocol ChatFileUploading: Sendable {
	func upload(name: String, mimeType: String, data: Data) async throws -> ChatAttachmentRef
	/// A file on disk. Conformers that can stream it override this; the default reads it whole.
	func upload(name: String, mimeType: String, fileURL: URL, sizeBytes: Int) async throws -> ChatAttachmentRef
	/// Like `upload(name:mimeType:data:)`, reporting how much has gone out. Conformers that can measure it
	/// override this; the default reports only the end.
	func upload(name: String, mimeType: String, data: Data, progress: @escaping ChatUploadProgress) async throws
		-> ChatAttachmentRef
	/// Like the file-on-disk upload, reporting how much has gone out.
	func upload(
		name: String, mimeType: String, fileURL: URL, sizeBytes: Int, progress: @escaping ChatUploadProgress
	) async throws -> ChatAttachmentRef
}

/// The share of a file's bytes sent so far, 0 to 1. Called from any thread; it only ever needs the latest value.
public typealias ChatUploadProgress = @Sendable (Double) -> Void

extension ChatFileUploading {
	public func upload(name: String, mimeType: String, fileURL: URL, sizeBytes: Int) async throws
		-> ChatAttachmentRef
	{
		guard !FileUploadLimits.needsDirectUpload(sizeBytes: sizeBytes, mimeType: mimeType) else {
			throw ChatsError(L10n.tr("Large files can't be attached here."))
		}
		return try await upload(
			name: name, mimeType: mimeType, data: try Data(contentsOf: fileURL, options: .mappedIfSafe))
	}

	public func upload(name: String, mimeType: String, data: Data, progress: @escaping ChatUploadProgress) async throws
		-> ChatAttachmentRef
	{
		let ref = try await upload(name: name, mimeType: mimeType, data: data)
		progress(1)
		return ref
	}

	public func upload(
		name: String, mimeType: String, fileURL: URL, sizeBytes: Int, progress: @escaping ChatUploadProgress
	) async throws -> ChatAttachmentRef {
		let ref = try await upload(name: name, mimeType: mimeType, fileURL: fileURL, sizeBytes: sizeBytes)
		progress(1)
		return ref
	}
}
