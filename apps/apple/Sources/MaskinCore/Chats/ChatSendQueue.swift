import Foundation
import MaskinAPI
import Observation

/// What a queued send carries. Persisted in the outbox, so every field is plain data.
struct ChatSendPayload: Codable, Sendable, Equatable {
	var clientID: String
	var conversationID: String
	var content: String
	var metadata: ChatSendMetadata?
	/// The newest server message id the sender had seen. Lets the thread tell "my message,
	/// already on the server" from an older identical one when a refetch races the response.
	var afterServerID: Int?
	var createdAt: Date
	/// Set for a reply inside a thread. Absent in payloads queued before threads existed.
	var thread: ChatSendThread?
}

/// A message the user sent that the server has not confirmed yet.
public struct PendingChatSend: Identifiable, Equatable, Sendable {
	public enum State: Equatable, Sendable {
		/// Going out (or about to).
		case sending
		/// Held back: offline, signed out, or backing off after an error. It will go by itself.
		case waiting(String)
		/// The server refused it for good. The user retries or deletes it.
		case failed(String)
	}

	public var id: String
	public var conversationID: String
	public var content: String
	public var metadata: ChatSendMetadata?
	public var afterServerID: Int?
	public var createdAt: Date
	public var state: State
	public var thread: ChatSendThread?

	/// The row as the thread renders it.
	public func asMessage(actorID: String, actorName: String) -> ChatMessage {
		let status: ChatMessage.Status
		switch state {
		case .sending: status = .sending
		case .waiting(let reason): status = .waiting(reason)
		case .failed(let reason): status = .failed(reason)
		}
		return ChatMessage(
			id: "local-\(id)", conversationID: conversationID, actorID: actorID, actorName: actorName,
			author: .human, content: content, createdAt: createdAt, metadata: metadata?.jsonValue,
			status: status, idempotencyKey: id, threadRootID: thread?.rootID,
			alsoInChannel: thread?.alsoInChannel ?? false)
	}
}

public enum ChatSendEvent: Sendable, Equatable {
	/// The server accepted the message; `message` is the persisted row.
	case delivered(clientID: String, message: ChatMessage)
	/// The server refused it permanently; it is now in the failed list.
	case failed(clientID: String, reason: String)
}

/// Durable chat writes. Every send goes through the shared `Outbox` (one lane per conversation,
/// a stable Idempotency-Key per message), so a message typed offline, or while the app is
/// killed, goes out exactly once when it can. Permanently refused sends are kept (on disk) as
/// failed rows so the user can retry or delete them instead of losing their words.
@MainActor
@Observable
public final class ChatSendQueue {
	public nonisolated static let sendKind = "chat.send"

	/// How many failed rows stay in memory. The queue keeps every refused message so the person
	/// never loses their words, which means it can grow without bound; the newest rows are held
	/// here and the rest wait in a file beside the failed-send file, coming back as rows are
	/// retried or deleted.
	public nonisolated static let failedMemoryLimit = 500

	/// The newest failed sends, oldest first, at most `failedMemoryLimit`. Filled in a moment after
	/// launch: the saved file is read off the main thread.
	public private(set) var failed: [PendingChatSend] = []
	/// False until the saved failed sends have been read (true at once when nothing is saved).
	public private(set) var failedLoaded = false

	@ObservationIgnored private let outbox: Outbox
	@ObservationIgnored private let failedFileURL: URL?
	@ObservationIgnored private let overflow: FailedOverflow?
	@ObservationIgnored private var hasOlderFailed = false
	@ObservationIgnored private var refilling = false
	/// A save asked for before the saved file was read waits, so it cannot overwrite rows not read yet.
	@ObservationIgnored private var saveWaitingForLoad = false
	@ObservationIgnored private var loader: Task<Void, Never>?
	@ObservationIgnored private let fileManager: FileManager
	@ObservationIgnored private let now: @Sendable () -> Date
	@ObservationIgnored private var subscribers: [UUID: AsyncStream<ChatSendEvent>.Continuation] = [:]
	@ObservationIgnored private var deliveryObservers: [UUID: @MainActor (String, ChatMessage) -> Void] = [:]
	@ObservationIgnored nonisolated(unsafe) private var listener: Task<Void, Never>?

	public init(
		outbox: Outbox, failedFileURL: URL? = nil, fileManager: FileManager = .default,
		now: @escaping @Sendable () -> Date = { Date() }
	) {
		self.outbox = outbox
		self.failedFileURL = failedFileURL
		overflow = failedFileURL.map { FailedOverflow(beside: $0) }
		self.fileManager = fileManager
		self.now = now
		startLoadingFailed()
	}

	/// Not main-actor-assumed: `deinit` can run on any thread. `listener` is `nonisolated(unsafe)`.
	deinit { listener?.cancel() }

	/// Begin turning outbox rejections into failed rows. Idempotent.
	public func start() {
		guard listener == nil else { return }
		let events = outbox.events()
		listener = Task { [weak self] in
			for await event in events {
				guard let self else { return }
				if case .rejected(let entry, let message) = event { self.recordFailure(entry, message: message) }
			}
		}
	}

	public func stop() {
		listener?.cancel()
		listener = nil
	}

	// MARK: Reading

	/// Everything not yet confirmed for one conversation, oldest first: failed rows, then the
	/// queued ones in send order.
	public func pending(in conversationID: String) -> [PendingChatSend] {
		let queued = outbox.entries.compactMap { entry -> PendingChatSend? in
			guard entry.kind == Self.sendKind,
				let payload = try? JSONDecoder().decode(ChatSendPayload.self, from: entry.payload),
				payload.conversationID == conversationID
			else { return nil }
			return PendingChatSend(
				id: payload.clientID, conversationID: conversationID, content: payload.content,
				metadata: payload.metadata, afterServerID: payload.afterServerID,
				createdAt: payload.createdAt, state: state(of: entry), thread: payload.thread)
		}
		return (failed.filter { $0.conversationID == conversationID } + queued)
			.sorted { $0.createdAt < $1.createdAt }
	}

	/// Whether anything is waiting to go out in any conversation (for a "sending…" hint).
	public var queuedCount: Int { outbox.entries.filter { $0.kind == Self.sendKind }.count }

	private func state(of entry: OutboxEntry) -> PendingChatSend.State {
		if outbox.isAuthBlocked { return .waiting(L10n.tr("Sign in again to send")) }
		if !outbox.isOnline { return .waiting(L10n.tr("Waiting for a connection")) }
		if entry.attempts > 0 { return .waiting(L10n.tr("Will retry shortly")) }
		return .sending
	}

	// MARK: Writing

	/// Queue a message. Returns at once; the outbox sends it (immediately when online).
	@discardableResult
	public func send(
		conversationID: String, content: String, metadata: ChatSendMetadata? = nil,
		afterServerID: Int? = nil, thread: ChatSendThread? = nil, clientID: String = UUID().uuidString
	) throws -> PendingChatSend {
		let payload = ChatSendPayload(
			clientID: clientID, conversationID: conversationID, content: content,
			metadata: metadata?.isEmpty == true ? nil : metadata, afterServerID: afterServerID,
			createdAt: now(), thread: thread)
		try outbox.enqueue(
			kind: Self.sendKind, lane: "chat:\(conversationID)", groupId: clientID,
			summary: "Message to a conversation", payload: payload)
		return pending(in: conversationID).first { $0.id == clientID }
			?? PendingChatSend(
				id: clientID, conversationID: conversationID, content: content, metadata: metadata,
				afterServerID: afterServerID, createdAt: payload.createdAt, state: .sending, thread: thread)
	}

	/// Re-queue a failed send as a fresh message (the server never accepted the old one).
	public func retry(_ clientID: String) {
		guard let row = failed.first(where: { $0.id == clientID }) else { return }
		failed.removeAll { $0.id == clientID }
		saveFailed()
		refillIfNeeded()
		_ = try? send(
			conversationID: row.conversationID, content: row.content, metadata: row.metadata,
			afterServerID: row.afterServerID, thread: row.thread, clientID: clientID)
	}

	/// Drop a send the user no longer wants. A queued one is cancelled unless it is already on
	/// the wire (returns `false` then: it will land, and the thread shows it as delivered).
	@discardableResult
	public func discard(_ clientID: String) -> Bool {
		if failed.contains(where: { $0.id == clientID }) {
			failed.removeAll { $0.id == clientID }
			saveFailed()
			refillIfNeeded()
			return true
		}
		return outbox.cancel(groupId: clientID)
	}

	public func events() -> AsyncStream<ChatSendEvent> {
		let id = UUID()
		let (stream, continuation) = AsyncStream<ChatSendEvent>.makeStream()
		subscribers[id] = continuation
		continuation.onTermination = { [weak self] _ in Task { @MainActor in self?.subscribers[id] = nil } }
		return stream
	}

	/// Runs inline, in `recordDelivery`, before the outbox drops its entry. A store that learns of a
	/// delivery only through `events()` hears about it a turn later, and for that turn the message
	/// is in neither the queue nor the confirmed list, so the bubble blinks out.
	func observeDeliveries(_ handler: @escaping @MainActor (String, ChatMessage) -> Void) -> UUID {
		let id = UUID()
		deliveryObservers[id] = handler
		return id
	}

	func stopObservingDeliveries(_ id: UUID) { deliveryObservers[id] = nil }

	/// Called by the executor the moment the server confirms a send.
	func recordDelivery(clientID: String, message: ChatMessage) {
		for handler in deliveryObservers.values { handler(clientID, message) }
		for continuation in subscribers.values {
			continuation.yield(.delivered(clientID: clientID, message: message))
		}
	}

	private func recordFailure(_ entry: OutboxEntry, message: String) {
		guard entry.kind == Self.sendKind,
			let payload = try? JSONDecoder().decode(ChatSendPayload.self, from: entry.payload)
		else { return }
		failed.removeAll { $0.id == payload.clientID }
		// A refused secret must not sit on disk in a failed row: keep the person's words, not the key.
		let kept =
			message == ChatsHTTPError.rawSecretMessage
			? SecretScanner.withoutSecrets(payload.content, SecretScanner.scan(payload.content)) : payload.content
		failed.append(
			PendingChatSend(
				id: payload.clientID, conversationID: payload.conversationID, content: kept,
				metadata: payload.metadata, afterServerID: payload.afterServerID,
				createdAt: payload.createdAt, state: .failed(message), thread: payload.thread))
		_ = moveExcessToOverflow()
		saveFailed()
		for continuation in subscribers.values {
			continuation.yield(.failed(clientID: payload.clientID, reason: message))
		}
	}

	/// Sign-out: forget everything this queue holds on disk.
	public static func deletePersistedFailures(actorId: String?, directory: URL? = nil) {
		let url = failedFileURL(actorId: actorId, directory: directory)
		try? FileManager.default.removeItem(at: url)
		FailedOverflow(beside: url).delete()
	}

	public static func failedFileURL(actorId: String?, directory: URL? = nil) -> URL {
		(directory ?? Outbox.defaultFileURL().deletingLastPathComponent())
			.appendingPathComponent("chat-failed-\(actorId ?? "anonymous").json")
	}

	// MARK: Persistence

	/// Read the saved failed sends off the main thread. A queue created while a very large file is
	/// on disk must not hold up the first frame, and nothing here may block the main thread.
	private func startLoadingFailed() {
		guard let url = failedFileURL, let overflow else {
			failedLoaded = true
			return
		}
		let limit = Self.failedMemoryLimit
		loader = Task { [weak self] in
			let loaded = await Task.detached(priority: .utility) {
				FailedRowsFile.load(window: url, overflow: overflow, limit: limit)
			}.value
			self?.finishLoadingFailed(loaded)
		}
	}

	/// Resolves once the saved failed sends have been read. For tests.
	func waitForFailedLoad() async { await loader?.value }

	private func finishLoadingFailed(_ loaded: FailedLoad) {
		// A send can be refused while the file is still being read; its row stays and wins.
		let recorded = failed
		let recordedIDs = Set(recorded.map(\.id))
		failed = loaded.rows.map(\.pending).filter { !recordedIDs.contains($0.id) } + recorded
		hasOlderFailed = hasOlderFailed || loaded.hasOlder
		failedLoaded = true
		let trimmed = moveExcessToOverflow()
		if saveWaitingForLoad || trimmed { saveFailed() }
		saveWaitingForLoad = false
		refillIfNeeded()
	}

	/// Keep memory bounded: the oldest rows past the limit go to the overflow file. The rows are
	/// written there first, and only then dropped from memory (and, in the caller's save, from the
	/// failed-send file), so no unsent words are lost. If the write fails they stay in memory.
	private func moveExcessToOverflow() -> Bool {
		guard failedLoaded, let overflow, failed.count > Self.failedMemoryLimit else { return false }
		let extra = Array(failed.prefix(failed.count - Self.failedMemoryLimit))
		guard overflow.append(extra.map(FailedRow.init)) else { return false }
		failed.removeFirst(extra.count)
		hasOlderFailed = true
		return true
	}

	/// Room has opened up: bring older rows back from the overflow file, read off the main thread.
	/// They are saved in the failed-send file before they are removed from the overflow file.
	private func refillIfNeeded() {
		guard failedLoaded, hasOlderFailed, !refilling, let overflow,
			failed.count < Self.failedMemoryLimit
		else { return }
		refilling = true
		let wanted = Self.failedMemoryLimit - failed.count
		Task { [weak self] in
			let taken = await Task.detached(priority: .utility) { overflow.peekNewest(wanted) }.value
			self?.finishRefill(taken, wanted: wanted, overflow: overflow)
		}
	}

	private func finishRefill(_ taken: FailedOverflow.Taken, wanted: Int, overflow: FailedOverflow) {
		refilling = false
		let held = Set(failed.map(\.id))
		failed = taken.rows.map(\.pending).filter { !held.contains($0.id) } + failed
		// Fewer than asked for means the file ran out.
		hasOlderFailed = taken.rows.count >= wanted
		_ = moveExcessToOverflow()
		saveFailed()
		overflow.remove(taken)
		refillIfNeeded()
	}

	private func saveFailed() {
		guard let url = failedFileURL else { return }
		guard failedLoaded else {
			saveWaitingForLoad = true
			return
		}
		FailedRowsFile.write(failed.map(FailedRow.init), to: url, fileManager: fileManager)
	}
}

/// Replays queued chat sends against the API. Register under the `chat.` prefix of an outbox's
/// executor.
public struct ChatSendExecutor: OutboxExecuting {
	private let makeAPI: @Sendable () async -> any ChatAPI
	private let onDelivered: @Sendable (_ clientID: String, _ message: ChatMessage) async -> Void

	/// `api` is resolved at replay time, so a workspace switch is picked up without rebuilding.
	public init(
		api: @escaping @Sendable () async -> any ChatAPI,
		onDelivered: @escaping @Sendable (_ clientID: String, _ message: ChatMessage) async -> Void
	) {
		makeAPI = api
		self.onDelivered = onDelivered
	}

	public init(
		api: any ChatAPI,
		onDelivered: @escaping @Sendable (_ clientID: String, _ message: ChatMessage) async -> Void
	) {
		self.init(api: { api }, onDelivered: onDelivered)
	}

	public func execute(kind: String, payload: Data) async throws {
		guard kind == ChatSendQueue.sendKind,
			let send = try? JSONDecoder().decode(ChatSendPayload.self, from: payload)
		else { throw OutboxRejection(message: "Unknown queued chat action.") }
		guard let key = IdempotencyKey.current else {
			throw OutboxRejection(message: "Missing idempotency key.")
		}
		do {
			let saved = try await makeAPI().send(
				conversationID: send.conversationID, content: send.content, metadata: send.metadata,
				thread: send.thread, idempotencyKey: key)
			await onDelivered(send.clientID, saved)
		} catch {
			throw Self.classify(error)
		}
	}

	/// 401 holds the whole queue for a re-login. Every other 4xx means this message will never be
	/// accepted (including 403: the person left the conversation), so it must not block the lane
	/// forever. Anything else (offline, 5xx, timeouts) is retried under the same key.
	static func classify(_ error: any Error) -> any Error {
		guard let http = error as? ChatsHTTPError else { return error }
		if http.status == 401 { return OutboxAuthRequired(status: 401) }
		if (400..<500).contains(http.status), http.status != 408, http.status != 429 {
			// 403 carries no status: the outbox would read it as "credentials are bad" and hold
			// the whole queue instead of dropping this one message.
			return OutboxRejection(status: http.status == 403 ? nil : http.status, message: http.message)
		}
		return error
	}
}
