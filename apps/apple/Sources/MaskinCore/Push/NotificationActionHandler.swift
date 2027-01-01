import CryptoKit
import Foundation
import MaskinAPI

// Performs a decision tapped on a push notification, with no UI and no running app.
//
// WHEN IT RUNS: iOS launches the app in the background for an action tap (about 30 seconds), so
// this must not depend on any live runtime: credentials come from the shared Keychain, the
// client is built here, and a write that cannot go out is parked in the durable outbox file.
//
// THE SAME DECISION PATH: the write is exactly what `DecisionService` does for the For You
// card, through the same `DecisionBackend` (`POST /api/events` with the option label as the
// comment, `parent_event_id` = the agent's comment, then `POST /api/subscriptions/read`).
// The difference is the Undo window: there is none. A tap on a notification button is an
// explicit, deliberate act, and the user may be looking at a lock screen, not at our UI, so the
// write goes out immediately.
//
// RETRY SAFETY: every write carries a deterministic Idempotency-Key derived from the decision
// and the answer, so a double tap, an OS retry, or this attempt timing out on the wire and then
// being replayed from the outbox cannot post the answer twice.
//
// OUTBOX FILE: the fallback appends to the actor's outbox file. If the app process is still alive
// (suspended or running), its own outbox adopts entries it did not write the next time it saves or
// drains, so the answer is neither overwritten nor left unsent until the process dies.

public enum NotificationActionOutcome: Sendable, Equatable {
	/// The answer was posted and the thread marked read.
	case answered(String)
	/// A reply typed on a chat push was posted into the chat.
	case sent(String)
	/// No network (or the request timed out): saved, and sent the next time the app runs.
	case queued(String)
	/// The server refused it, or it could not even be saved. The notification stays.
	case failed(String)
	/// Deferred on this device with Later (the string says until when). Nothing was sent.
	case deferred(String)
	/// No stored session; the user has to open the app and sign in.
	case notSignedIn
}

/// A decision write that could not go out now.
public struct QueuedDecision: Sendable, Equatable {
	/// Only so the outbox's own immediate replay attempt is authenticated; never persisted.
	public var session: StoredSession
	public var actorId: String
	public var workspaceId: String
	public var entityId: String
	/// `nil` when the comment already went out and only the mark-read is owed.
	public var content: String?
	public var parentEventId: Int?
	public var lastEventId: Int?
}

public protocol DecisionQueueing: Sendable {
	func enqueue(_ write: QueuedDecision) async throws
}

/// One chat message posted from a push Reply. The idempotency key travels with it, so a retry
/// after a lost response is recognised by the server instead of posting the message twice.
public protocol ChatReplySending: Sendable {
	func sendMessage(conversationID: String, content: String, idempotencyKey: String) async throws
}

/// `UserDefaults` is thread-safe; this only says so to the compiler.
private struct DefaultsBox: @unchecked Sendable { let value: UserDefaults }

public struct NotificationActionHandler: Sendable {
	public typealias BackendFactory = @Sendable (_ session: StoredSession, _ workspaceId: String) -> any DecisionBackend
	/// A chat sender aimed at the notification's own workspace, built from the stored session.
	/// `nil` where chat replies are not wired (the handler then reports it in the re-posted push).
	public typealias ChatReplyFactory = @Sendable (
		_ session: StoredSession, _ workspaceId: String
	) -> any ChatReplySending

	private let secrets: any SecretStore
	private let backend: BackendFactory
	private let chat: ChatReplyFactory?
	private let queue: any DecisionQueueing
	/// ONE budget for the whole tap (comment + mark-read), not per write: two sequential 20 s
	/// attempts could outlast the ~30 s background window.
	private let attemptTimeout: Duration
	/// Waits out a deadline; tests replace it so "the budget ran out" is an event, not a race
	/// against the wall clock.
	private let waitForDeadline: @Sendable (ContinuousClock.Instant) async throws -> Void
	private let now: @Sendable () -> Date
	private let laterDefaults: DefaultsBox

	public init(
		secrets: any SecretStore, backend: @escaping BackendFactory, queue: any DecisionQueueing,
		chat: ChatReplyFactory? = nil,
		attemptTimeout: Duration = .seconds(20), now: @escaping @Sendable () -> Date = { Date() },
		laterDefaults: UserDefaults = .standard,
		waitForDeadline: @escaping @Sendable (ContinuousClock.Instant) async throws -> Void = {
			try await Task.sleep(until: $0, clock: .continuous)
		}
	) {
		self.waitForDeadline = waitForDeadline
		self.now = now
		self.laterDefaults = DefaultsBox(value: laterDefaults)
		self.secrets = secrets
		self.backend = backend
		self.chat = chat
		self.queue = queue
		self.attemptTimeout = attemptTimeout
	}

	/// What to do for a tapped option or typed reply. `NotificationActionPlan.choice` decides
	/// which of the two a tap is; `.open` and the default tap are the app's business, not this.
	public func perform(
		_ kind: NotificationActionPlan.Action.Kind, userText: String?, payload: PushDecisionPayload
	) async -> NotificationActionOutcome {
		let content: String
		switch kind {
		case .option(let label): content = label
		case .reply:
			let text = userText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
			guard !text.isEmpty else { return .failed(L10n.tr("Type a reply first.")) }
			content = text
		case .open: return .failed(L10n.tr("Nothing to send."))
		case .later:
			// No network and no sign-in needed: it is saved on this device, and the For you list
			// reads it the next time the app is up.
			let preset = LaterPreset.suggested(at: now())
			LaterStore.record(
				entityId: payload.objectId, workspace: payload.workspaceId, preset: preset,
				now: now(), defaults: laterDefaults.value)
			return .deferred(preset.label)
		}

		guard let data = try? secrets.read(),
			let session = try? JSONDecoder().decode(StoredSession.self, from: data)
		else { return .notSignedIn }

		let backend = backend(session, payload.workspaceId)
		let key = Self.idempotencyKey(payload: payload, content: content)
		let deadline = ContinuousClock.now.advanced(by: attemptTimeout)

		// 1. The answer. 2. Mark the thread read, which is what clears it from the feed.
		do {
			try await attempt(until: deadline) { [payload] in
				try await IdempotencyKey.bind(key + "-comment") {
					try await backend.postComment(
						entityId: payload.objectId, content: content, parentEventId: payload.eventId)
				}
			}
		} catch {
			return await fallback(
				error, label: content, session: session, payload: payload, content: content)
		}
		do {
			try await attempt(until: deadline) { [payload] in
				try await IdempotencyKey.bind(key + "-read") {
					try await backend.markRead(entityId: payload.objectId, lastEventId: payload.eventId)
				}
			}
		} catch {
			// The answer is already out. A failed mark-read only leaves the card in the feed, so
			// owe it to the outbox and still report success.
			_ = try? await queue.enqueue(
				QueuedDecision(
					session: session, actorId: session.actorId, workspaceId: payload.workspaceId,
					entityId: payload.objectId, content: nil, parentEventId: nil,
					lastEventId: payload.eventId))
		}
		return .answered(content)
	}

	/// A reply typed on a chat push: one message into the chat the push names. It shares the
	/// decision path's budget and its re-post-on-failure (the push comes back with the reason and
	/// the Reply field still works), but not its outbox: a chat message has no card to clear, and a
	/// "Later" or a rescope makes no sense for it, so a failure is reported rather than parked.
	public func performChatReply(
		text: String?, payload: PushChatReplyPayload
	) async -> NotificationActionOutcome {
		let content = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
		guard !content.isEmpty else { return .failed(L10n.tr("Type a reply first.")) }
		guard let data = try? secrets.read(),
			let session = try? JSONDecoder().decode(StoredSession.self, from: data)
		else { return .notSignedIn }
		guard let chat else { return .failed(L10n.tr("Open Maskin to reply in this chat.")) }

		let sender = chat(session, payload.workspaceId)
		let key = Self.chatIdempotencyKey(payload: payload, content: content)
		let deadline = ContinuousClock.now.advanced(by: attemptTimeout)
		do {
			try await attempt(until: deadline) {
				try await sender.sendMessage(
					conversationID: payload.conversationId, content: content, idempotencyKey: key)
			}
		} catch {
			// The reason the server gave is worth showing; anything else (offline, timeout) can
			// only ask the person to open the app.
			let reason = (error as? ChatsHTTPError)?.message ?? L10n.tr("Open Maskin to reply in this chat.")
			return .failed(reason)
		}
		return .sent(content)
	}

	private func fallback(
		_ error: any Error, label: String, session: StoredSession, payload: PushDecisionPayload,
		content: String
	) async -> NotificationActionOutcome {
		if error is OutboxAuthRequired {
			return .failed(L10n.tr("Open Maskin and sign in again to send this."))
		}
		if let rejection = error as? OutboxRejection {
			if OutboxRejection.isAuthFailure(status: rejection.status ?? 0) {
				return .failed(L10n.tr("Open Maskin and sign in again to send this."))
			}
			return .failed(rejection.message)
		}
		// Anything else (offline, timeout, 5xx) is transient: keep it for the next launch.
		do {
			try await queue.enqueue(
				QueuedDecision(
					session: session, actorId: session.actorId, workspaceId: payload.workspaceId,
					entityId: payload.objectId, content: content, parentEventId: payload.eventId,
					lastEventId: payload.eventId))
			return .queued(label)
		} catch {
			return .failed(L10n.tr("Couldn't send this. Open Maskin to answer."))
		}
	}

	/// Run one write, giving up (as a transient failure) at the shared `deadline` so the OS's
	/// background budget is never what ends us mid-request.
	private func attempt(
		until deadline: ContinuousClock.Instant, _ work: @escaping @Sendable () async throws -> Void
	) async throws {
		let waitForDeadline = waitForDeadline
		try await withThrowingTaskGroup(of: Void.self) { group in
			group.addTask { try await work() }
			group.addTask {
				try await waitForDeadline(deadline)
				throw URLError(.timedOut)
			}
			defer { group.cancelAll() }
			_ = try await group.next()
		}
	}

	/// Stable for one (decision, answer): the server collapses replays of it into one write.
	static func idempotencyKey(payload: PushDecisionPayload, content: String) -> String {
		let material = "\(payload.workspaceId)|\(payload.objectId)|\(payload.eventId)|\(content)"
		let digest = SHA256.hash(data: Data(material.utf8))
		return "push-" + digest.prefix(16).map { String(format: "%02x", $0) }.joined()
	}

	/// Stable for one (notification, reply text), so the same reasoning holds for a chat send.
	/// The notification id is part of the material: the same words sent from two different pushes
	/// in one chat are two messages, and without it the server would replay the first one's answer.
	static func chatIdempotencyKey(payload: PushChatReplyPayload, content: String) -> String {
		let material =
			"\(payload.workspaceId)|\(payload.conversationId)|\(payload.notificationId)|\(content)"
		let digest = SHA256.hash(data: Data(material.utf8))
		return "push-chat-" + digest.prefix(16).map { String(format: "%02x", $0) }.joined()
	}
}

/// Sends a push Reply into a chat through the same generated client the Chats screen uses.
public struct APIChatReplySender: ChatReplySending, Sendable {
	private let chats: APIChatsSource

	public init(client: MaskinAPI.Client, workspaceID: String) {
		self.chats = APIChatsSource(client: client, workspaceID: workspaceID)
	}

	public func sendMessage(conversationID: String, content: String, idempotencyKey: String) async throws {
		_ = try await chats.send(
			conversationID: conversationID, content: content, metadata: nil,
			idempotencyKey: idempotencyKey)
	}
}

// MARK: - Production wiring

extension NotificationActionHandler {
	/// The real handler: the generated client with the stored key, aimed at the notification's
	/// own workspace (not whichever one the app last selected), and the durable outbox as the
	/// offline fallback.
	public static func production(
		baseURL: URL, clientSource: String, secrets: any SecretStore, outboxDirectory: URL? = nil
	) -> NotificationActionHandler {
		let backend: BackendFactory = { session, workspaceId in
			let client = MaskinClient.make(
				serverURL: baseURL, clientSource: clientSource,
				credentials: { MaskinCredentials(apiKey: session.apiKey, workspaceId: workspaceId) })
			return APIForYouBackend(client: client, workspaceId: { workspaceId })
		}
		let chat: ChatReplyFactory = { session, workspaceId in
			let client = MaskinClient.make(
				serverURL: baseURL, clientSource: clientSource,
				credentials: { MaskinCredentials(apiKey: session.apiKey, workspaceId: workspaceId) })
			return APIChatReplySender(client: client, workspaceID: workspaceId)
		}
		return NotificationActionHandler(
			secrets: secrets, backend: backend, queue: OutboxDecisionQueue(backend: backend, directory: outboxDirectory),
			chat: chat)
	}
}

/// Parks a decision write in the actor's outbox file, where the app's own outbox picks it up.
public struct OutboxDecisionQueue: DecisionQueueing {
	private let backend: NotificationActionHandler.BackendFactory
	private let directory: URL?

	public init(backend: @escaping NotificationActionHandler.BackendFactory, directory: URL? = nil) {
		self.backend = backend
		self.directory = directory
	}

	public func enqueue(_ write: QueuedDecision) async throws {
		let backend = backend
		let directory = directory
		try await MainActor.run {
			let outbox = Outbox(
				fileURL: ForYouRuntime.outboxFileURL(actorId: write.actorId, directory: directory),
				executor: DecisionOutboxExecutor(backend: backend(write.session, write.workspaceId)),
				workspaceId: { write.workspaceId })
			let group = UUID().uuidString
			let lane = "object:\(write.entityId)"
			if let content = write.content {
				try outbox.enqueue(
					kind: DecisionService.commentKind, lane: lane, groupId: group,
					summary: L10n.tr(
						"Your reply on \u{201C}{{excerpt}}\u{201D}", ["excerpt": DecisionService.excerpt(content)]),
					payload: CommentPayload(
						entityId: write.entityId, content: content, parentEventId: write.parentEventId))
			}
			if let last = write.lastEventId {
				try outbox.enqueue(
					kind: DecisionService.markReadKind, lane: lane, groupId: group,
					summary: L10n.tr("Mark thread as read"),
					payload: MarkReadPayload(entityId: write.entityId, lastEventId: last))
			}
		}
	}
}
