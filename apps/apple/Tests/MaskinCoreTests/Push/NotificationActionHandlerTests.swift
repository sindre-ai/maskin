import Foundation
import MaskinAPI
import Testing

@testable import MaskinCore

private actor Calls {
	struct Comment: Equatable {
		var entityId: String
		var content: String
		var parent: Int?
		var key: String?
	}
	var comments: [Comment] = []
	var reads: [(String, Int, String?)] = []
	func comment(_ c: Comment) { comments.append(c) }
	func read(_ entity: String, _ id: Int, _ key: String?) { reads.append((entity, id, key)) }
}

private struct FakeBackend: DecisionBackend {
	var calls: Calls
	var commentError: (any Error)?
	var readError: (any Error)?
	var hang = false
	var delay: Duration = .zero
	var hangRead = false

	func postComment(entityId: String, content: String, parentEventId: Int?) async throws {
		if hang { try await Task.sleep(for: .seconds(30)) }
		if delay > .zero { try await Task.sleep(for: delay) }
		if let commentError { throw commentError }
		await calls.comment(
			.init(entityId: entityId, content: content, parent: parentEventId, key: IdempotencyKey.current))
	}
	func markRead(entityId: String, lastEventId: Int) async throws {
		if hangRead { try await Task.sleep(for: .seconds(3600)) }
		if delay > .zero { try await Task.sleep(for: delay) }
		if let readError { throw readError }
		await calls.read(entityId, lastEventId, IdempotencyKey.current)
	}
	func markUnread(entityId: String) async throws {}
}

private actor ChatCalls {
	var sends: [(conversationId: String, content: String, key: String?)] = []
	func send(_ s: (String, String, String?)) { sends.append((s.0, s.1, s.2)) }
}

private struct FakeChatSender: ChatReplySending {
	var calls: ChatCalls
	var error: (any Error)?

	func sendMessage(conversationID: String, content: String, idempotencyKey: String) async throws {
		if let error { throw error }
		await calls.send((conversationID, content, idempotencyKey))
	}
}

private let chatPayload = PushChatReplyPayload(
	workspaceId: "ws-1", notificationId: "n-1", conversationId: "c-1")

private final class FakeQueue: DecisionQueueing, @unchecked Sendable {
	private let lock = NSLock()
	private var _writes: [QueuedDecision] = []
	var fail = false
	var writes: [QueuedDecision] { lock.withLock { _writes } }
	func enqueue(_ write: QueuedDecision) async throws {
		if fail { throw URLError(.cannotCreateFile) }
		lock.withLock { _writes.append(write) }
	}
}

private let payload = PushDecisionPayload(
	workspaceId: "ws-1", notificationId: "n-1", eventId: 42, objectId: "obj-1",
	options: [PushDecisionOption(label: "Ship it"), PushDecisionOption(label: "Hold")])

private func signedIn() -> InMemorySecretStore {
	let session = StoredSession(apiKey: "ank_test", actorId: "actor-1", name: "A", workspaceId: "ws-other")
	return InMemorySecretStore(try! JSONEncoder().encode(session))
}

private func handler(
	_ backend: FakeBackend, queue: FakeQueue = FakeQueue(), secrets: InMemorySecretStore = signedIn(),
	chat: FakeChatSender? = nil, timeout: Duration = .seconds(5),
	waitForDeadline: (@Sendable (ContinuousClock.Instant) async throws -> Void)? = nil
) -> NotificationActionHandler {
	let chatFactory: NotificationActionHandler.ChatReplyFactory?
	if let chat {
		chatFactory = { (_: StoredSession, _: String) in chat }
	} else {
		chatFactory = nil
	}
	if let waitForDeadline {
		return NotificationActionHandler(
			secrets: secrets, backend: { _, _ in backend }, queue: queue, chat: chatFactory,
			attemptTimeout: timeout, waitForDeadline: waitForDeadline)
	}
	return NotificationActionHandler(
		secrets: secrets, backend: { _, _ in backend }, queue: queue, chat: chatFactory,
		attemptTimeout: timeout)
}

/// A shared budget that lasts through the first write and is spent by the second: the first wait
/// for the deadline never ends (the write finishes first and cancels it), the second ends at once.
private final class SpentAfterOneWrite: @unchecked Sendable {
	private let lock = NSLock()
	private var waits = 0
	func wait(_ deadline: ContinuousClock.Instant) async throws {
		let nth = lock.withLock { () -> Int in waits += 1; return waits }
		if nth == 1 { try await Task.sleep(for: .seconds(3600)) }
	}
}

@Suite("NotificationActionHandler")
struct NotificationActionHandlerTests {
	@Test func optionPostsTheLabelThreadedUnderTheDecisionThenMarksRead() async {
		let calls = Calls()
		let outcome = await handler(FakeBackend(calls: calls)).perform(
			.option(label: "Ship it"), userText: nil, payload: payload)
		#expect(outcome == .answered("Ship it"))
		#expect(await calls.comments.map(\.content) == ["Ship it"])
		#expect(await calls.comments.first?.parent == 42)
		#expect(await calls.comments.first?.entityId == "obj-1")
		#expect(await calls.reads.first?.1 == 42)
	}

	@Test func replyPostsTheTypedTextTrimmed() async {
		let calls = Calls()
		let outcome = await handler(FakeBackend(calls: calls)).perform(
			.reply, userText: "  Ship it Thursday \n", payload: payload)
		#expect(outcome == .answered("Ship it Thursday"))
		#expect(await calls.comments.first?.content == "Ship it Thursday")
	}

	@Test func emptyReplyIsRefusedWithoutAnyRequest() async {
		let calls = Calls()
		let outcome = await handler(FakeBackend(calls: calls)).perform(.reply, userText: "   ", payload: payload)
		#expect(outcome == .failed("Type a reply first."))
		#expect(await calls.comments.isEmpty)
	}

	@Test func writesCarryStableIdempotencyKeys() async {
		let a = Calls(), b = Calls()
		_ = await handler(FakeBackend(calls: a)).perform(.option(label: "Ship it"), userText: nil, payload: payload)
		_ = await handler(FakeBackend(calls: b)).perform(.option(label: "Ship it"), userText: nil, payload: payload)
		let ka = await a.comments.first?.key
		#expect(ka != nil)
		#expect(ka == (await b.comments.first?.key))
		#expect(ka != (await a.reads.first?.2))
		let c = Calls()
		_ = await handler(FakeBackend(calls: c)).perform(.option(label: "Hold"), userText: nil, payload: payload)
		#expect(await c.comments.first?.key != ka)
	}

	@Test func noSessionMeansNotSignedIn() async {
		let calls = Calls()
		let outcome = await handler(FakeBackend(calls: calls), secrets: InMemorySecretStore())
			.perform(.option(label: "Ship it"), userText: nil, payload: payload)
		#expect(outcome == .notSignedIn)
		#expect(await calls.comments.isEmpty)
	}

	@Test func offlineFailureIsQueuedDurably() async {
		let queue = FakeQueue()
		let backend = FakeBackend(calls: Calls(), commentError: URLError(.notConnectedToInternet))
		let outcome = await handler(backend, queue: queue).perform(
			.option(label: "Hold"), userText: nil, payload: payload)
		#expect(outcome == .queued("Hold"))
		let write = queue.writes.first
		#expect(write?.content == "Hold")
		#expect(write?.parentEventId == 42)
		#expect(write?.lastEventId == 42)
		#expect(write?.workspaceId == "ws-1")
		#expect(write?.entityId == "obj-1")
	}

	@Test func bothWritesShareOneDeadline() async {
		// The comment fits in the budget; the mark-read that follows finds it spent.
		let queue = FakeQueue()
		let calls = Calls()
		let budget = SpentAfterOneWrite()
		let outcome = await handler(
			FakeBackend(calls: calls, hangRead: true), queue: queue,
			waitForDeadline: { try await budget.wait($0) }
		).perform(.option(label: "Ship it"), userText: nil, payload: payload)
		#expect(outcome == .answered("Ship it"))
		#expect(await calls.comments.count == 1)
		#expect(await calls.reads.isEmpty)
		// The mark-read that missed the deadline is owed to the outbox, with no second comment.
		#expect(queue.writes.count == 1)
		#expect(queue.writes.first?.content == nil)
	}

	@Test func postsTheFullOriginalLabelNeverAnEllipsis() async {
		let long = "Ship to ten percent of new workspaces first and watch activation closely"
		let p = PushDecisionPayload(
			workspaceId: "ws-1", notificationId: "n-1", eventId: 42, objectId: "obj-1",
			options: [PushDecisionOption(label: long), PushDecisionOption(label: "Hold")])
		let calls = Calls()
		let kind = NotificationActionPlan.choice(for: "maskin.option.0", in: p)
		let outcome = await handler(FakeBackend(calls: calls)).perform(
			try! #require(kind), userText: nil, payload: p)
		#expect(outcome == .answered(long))
		#expect(await calls.comments.first?.content == long)
		#expect(await calls.comments.first?.content.contains("\u{2026}") == false)
	}

	@Test func timeoutIsTreatedAsTransientAndQueued() async {
		let queue = FakeQueue()
		let outcome = await handler(FakeBackend(calls: Calls(), hang: true), queue: queue, timeout: .milliseconds(50))
			.perform(.option(label: "Hold"), userText: nil, payload: payload)
		#expect(outcome == .queued("Hold"))
		#expect(queue.writes.count == 1)
	}

	@Test func serverRejectionFailsAndIsNotQueued() async {
		let queue = FakeQueue()
		let backend = FakeBackend(
			calls: Calls(), commentError: OutboxRejection(status: 400, message: "The reply was rejected."))
		let outcome = await handler(backend, queue: queue).perform(
			.option(label: "Hold"), userText: nil, payload: payload)
		#expect(outcome == .failed("The reply was rejected."))
		#expect(queue.writes.isEmpty)
	}

	@Test func revokedKeyAsksToSignInAgain() async {
		let queue = FakeQueue()
		let backend = FakeBackend(calls: Calls(), commentError: OutboxAuthRequired(status: 401))
		let outcome = await handler(backend, queue: queue).perform(
			.option(label: "Hold"), userText: nil, payload: payload)
		#expect(outcome == .failed("Open Maskin and sign in again to send this."))
		#expect(queue.writes.isEmpty)
	}

	@Test func unsavableTransientFailureFails() async {
		let queue = FakeQueue()
		queue.fail = true
		let backend = FakeBackend(calls: Calls(), commentError: URLError(.timedOut))
		let outcome = await handler(backend, queue: queue).perform(
			.option(label: "Hold"), userText: nil, payload: payload)
		#expect(outcome == .failed("Couldn't send this. Open Maskin to answer."))
	}

	@Test func failedMarkReadStillCountsAsAnsweredAndOwesOnlyTheRead() async {
		let queue = FakeQueue()
		let calls = Calls()
		let backend = FakeBackend(calls: calls, readError: URLError(.networkConnectionLost))
		let outcome = await handler(backend, queue: queue).perform(
			.option(label: "Ship it"), userText: nil, payload: payload)
		#expect(outcome == .answered("Ship it"))
		#expect(await calls.comments.count == 1)
		#expect(queue.writes.count == 1)
		#expect(queue.writes.first?.content == nil)
		#expect(queue.writes.first?.lastEventId == 42)
	}
}

@Suite("NotificationActionHandler Later")
struct NotificationActionHandlerLaterTests {
	@Test func laterIsSavedOnThisDeviceAndSendsNothing() async {
		let calls = Calls()
		let defaults = UserDefaults(suiteName: "later-\(UUID().uuidString)")!
		let morning = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: Date())!
		let backend = FakeBackend(calls: calls)
		let handler = NotificationActionHandler(
			secrets: signedIn(), backend: { _, _ in backend }, queue: FakeQueue(), now: { morning },
			laterDefaults: defaults)
		let outcome = await handler.perform(.later, userText: nil, payload: payload)
		#expect(outcome == .deferred("This evening"))
		#expect(await calls.comments.isEmpty)
		#expect(await calls.reads.isEmpty)
		#expect(LaterStore.read(defaults: defaults, workspace: "ws-1")["obj-1"]?.label == "This evening")
	}

	@Test func laterWorksWithoutASignedInSession() async {
		let defaults = UserDefaults(suiteName: "later-\(UUID().uuidString)")!
		let backend = FakeBackend(calls: Calls())
		let handler = NotificationActionHandler(
			secrets: InMemorySecretStore(), backend: { _, _ in backend }, queue: FakeQueue(),
			laterDefaults: defaults)
		let outcome = await handler.perform(.later, userText: nil, payload: payload)
		if case .deferred = outcome {} else { Issue.record("expected .deferred, got \(outcome)") }
	}
}

@Suite("NotificationActionHandler chat reply")
struct NotificationActionHandlerChatTests {
	@Test func chatReplyPostsTheTypedTextIntoTheNamedChat() async {
		let chatCalls = ChatCalls()
		let outcome = await handler(FakeBackend(calls: Calls()), chat: FakeChatSender(calls: chatCalls))
			.performChatReply(text: "  On my way \n", payload: chatPayload)
		#expect(outcome == .sent("On my way"))
		#expect(await chatCalls.sends.map(\.conversationId) == ["c-1"])
		#expect(await chatCalls.sends.first?.content == "On my way")
	}

	@Test func emptyChatReplyIsRefusedWithoutAnyRequest() async {
		let chatCalls = ChatCalls()
		let outcome = await handler(FakeBackend(calls: Calls()), chat: FakeChatSender(calls: chatCalls))
			.performChatReply(text: "   ", payload: chatPayload)
		#expect(outcome == .failed("Type a reply first."))
		#expect(await chatCalls.sends.isEmpty)
	}

	@Test func chatReplyWithNoSessionIsNotSignedIn() async {
		let chatCalls = ChatCalls()
		let outcome = await handler(
			FakeBackend(calls: Calls()), secrets: InMemorySecretStore(),
			chat: FakeChatSender(calls: chatCalls)
		).performChatReply(text: "On my way", payload: chatPayload)
		#expect(outcome == .notSignedIn)
		#expect(await chatCalls.sends.isEmpty)
	}

	@Test func chatReplyReportsTheServerReasonAndIsNotQueued() async {
		let queue = FakeQueue()
		let chatCalls = ChatCalls()
		let sender = FakeChatSender(
			calls: chatCalls,
			error: ChatsHTTPError(status: 404, message: "This conversation no longer exists."))
		let outcome = await handler(FakeBackend(calls: Calls()), queue: queue, chat: sender)
			.performChatReply(text: "On my way", payload: chatPayload)
		#expect(outcome == .failed("This conversation no longer exists."))
		#expect(queue.writes.isEmpty)
	}

	@Test func chatReplyKeysAreStablePerNotificationAndText() async {
		let a = ChatCalls(), b = ChatCalls(), c = ChatCalls()
		_ = await handler(FakeBackend(calls: Calls()), chat: FakeChatSender(calls: a))
			.performChatReply(text: "On my way", payload: chatPayload)
		_ = await handler(FakeBackend(calls: Calls()), chat: FakeChatSender(calls: b))
			.performChatReply(text: "On my way", payload: chatPayload)
		_ = await handler(FakeBackend(calls: Calls()), chat: FakeChatSender(calls: c))
			.performChatReply(text: "Something else", payload: chatPayload)
		let ka = await a.sends.first?.key
		#expect(ka != nil)
		#expect(ka == (await b.sends.first?.key))
		#expect(ka != (await c.sends.first?.key))
	}

	@Test func chatReplyKeysDifferPerNotification() async {
		let a = ChatCalls(), b = ChatCalls()
		_ = await handler(FakeBackend(calls: Calls()), chat: FakeChatSender(calls: a))
			.performChatReply(text: "On my way", payload: chatPayload)
		let secondPush = PushChatReplyPayload(
			workspaceId: "ws-1", notificationId: "n-2", conversationId: "c-1")
		_ = await handler(FakeBackend(calls: Calls()), chat: FakeChatSender(calls: b))
			.performChatReply(text: "On my way", payload: secondPush)
		let ka = await a.sends.first?.key
		#expect(ka != nil)
		#expect(ka != (await b.sends.first?.key))
	}
}
