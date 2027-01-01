import Foundation
import Observation

/// What the wrist's conversation with the Chief of Staff decides, kept out of the views so it is
/// testable.
public enum WatchConversation {
	/// The agent's answer to the message sent when the thread's newest server id was `baseline`:
	/// the newest message from `agentID` after it. nil until one has arrived.
	public static func answer(in messages: [ChatMessage], after baseline: Int?, from agentID: String)
		-> ChatMessage?
	{
		messages.last {
			$0.kind == "message" && $0.author == .agent && $0.actorID == agentID
				&& ($0.serverID ?? 0) > (baseline ?? 0)
		}
	}

	/// The pill under Home's microphone: how many decisions wait.
	public static func pill(count: Int) -> String {
		switch count {
		case ..<1: "All clear"
		case 1: "1 needs you"
		default: "\(count) need you"
		}
	}

	/// An answer that asks the wearer something is followed by quick replies.
	public static func asksQuestion(_ text: String) -> Bool {
		text.trimmingCharacters(in: .whitespacesAndNewlines).hasSuffix("?")
	}

	/// The label over the answer: what the speaker is doing, or why it is not.
	public static func stateLabel(speaking: Bool, muted: Bool, speechAllowed: Bool) -> String {
		// Read aloud works on the speaker too, when the wearer asks for it.
		if speaking { return "SPEAKING" }
		if !speechAllowed { return "TEXT ONLY" }
		return muted ? "MUTED" : "DONE"
	}
}

/// One open thread with an agent: the Chief of Staff for the wrist's own "Watch" thread, any agent
/// for an earlier chat opened from the Chats list. `chiefID` is the agent whose answers are read.
public struct WatchConversationThread {
	public let chat: ChatStore
	public let chiefID: String
	public let agentName: String

	public init(chat: ChatStore, chiefID: String, agentName: String = "Chief of Staff") {
		self.chat = chat
		self.chiefID = chiefID
		self.agentName = agentName
	}
}

/// The wearer asks, the Chief of Staff answers. One thread ("Watch"), found or created on the first
/// question. The question goes out as the wearer's own message and the answer is the Chief of
/// Staff's next one; nothing here pretends to answer.
@MainActor
@Observable
public final class WatchConversationStore {
	public enum Phase: Equatable, Sendable {
		case idle
		case thinking
		case answered
		case failed(String)
	}

	public struct SignedOut: Error {}

	public private(set) var phase: Phase = .idle
	/// What the wearer said, as sent.
	public private(set) var heard = ""
	/// The question was said out loud (listening or dictation), not tapped. Decides whether the
	/// answer is spoken back; see `WatchAnswerVoice`.
	public private(set) var askedBySpeech = false
	public private(set) var answer: ChatMessage?
	public private(set) var thread: WatchConversationThread?

	@ObservationIgnored private let opener: @MainActor () async throws -> WatchConversationThread
	@ObservationIgnored private let timeout: Duration
	@ObservationIgnored private let pollEvery: Duration
	@ObservationIgnored private var task: Task<Void, Never>?

	public init(
		timeout: Duration = .seconds(90), pollEvery: Duration = .milliseconds(600),
		opener: @escaping @MainActor () async throws -> WatchConversationThread
	) {
		self.timeout = timeout
		self.pollEvery = pollEvery
		self.opener = opener
	}

	/// A store that opens the signed-in actor's "Watch" thread with the Chief of Staff.
	public static func live(environment: AppEnvironment) -> WatchConversationStore {
		WatchConversationStore {
			guard let workspace = environment.workspaceId else { throw SignedOut() }
			let session = environment.auth.session
			let api = APIChatsSource(client: environment.client, workspaceID: workspace)
			let conversations = ConversationsStore(api: api, events: nil)
			let outcome = try await ChiefOfStaffThreads.openWatchThread(conversations: conversations)
			guard let chief = conversations.actors.first(where: ChiefOfStaffThreads.isChiefOfStaff)
			else { throw ChiefOfStaffThreads.NoChiefOfStaff() }
			let chat = ChatStore(
				conversationID: outcome.conversation.id, currentActorID: session?.actorId ?? "",
				currentActorName: session?.name ?? "You", api: api,
				queue: ChatsRuntime.shared(environment: environment).queue, events: environment.events,
				pollInterval: .seconds(2), cache: environment.snapshotCache)
			return WatchConversationThread(chat: chat, chiefID: chief.id)
		}
	}

	/// Who the wearer is talking to: shown on the answer.
	public var agentName: String { thread?.agentName ?? "Chief of Staff" }

	/// An earlier chat was opened from the list: show its newest answer from the agent. A chat the
	/// agent has not answered yet says so, and a reply still goes into it.
	public func showLatest() async {
		task?.cancel()
		phase = .thinking
		let opened: WatchConversationThread
		do {
			opened = try await open()
		} catch {
			if !Task.isCancelled { phase = .failed("Can't reach Maskin.") }
			return
		}
		if let latest = WatchConversation.answer(in: opened.chat.messages, after: nil, from: opened.chiefID) {
			answer = latest
			phase = .answered
		} else {
			phase = .failed("No answer in this chat yet.")
		}
	}

	/// The question is typed or dictated but the phone line is down: it sits in the outbox and goes
	/// out when the connection is back.
	public var isWaitingToSend: Bool {
		guard let last = thread?.chat.messages.last(where: { $0.author == .human }) else { return false }
		if case .waiting = last.status { return true }
		return false
	}

	/// Ask the Chief of Staff. A question in flight is dropped: the newest one wins. `bySpeech` is
	/// true when the wearer said it, false for a tapped quick reply.
	public func ask(_ text: String, bySpeech: Bool = false) {
		let spoken = text.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !spoken.isEmpty else { return }
		task?.cancel()
		askedBySpeech = bySpeech
		heard = spoken
		answer = nil
		phase = .thinking
		task = Task { await run(spoken) }
	}

	/// Back to the start: nothing asked, nothing shown.
	public func reset() {
		task?.cancel()
		task = nil
		phase = .idle
		heard = ""
		askedBySpeech = false
		answer = nil
	}

	/// Leaving the conversation stops listening to the thread.
	public func stop() {
		reset()
		thread?.chat.stop()
		thread = nil
	}

	private func run(_ spoken: String) async {
		let thread: WatchConversationThread
		do {
			thread = try await open()
		} catch is SignedOut {
			phase = .failed("Sign in to ask.")
			return
		} catch is ChiefOfStaffThreads.NoChiefOfStaff {
			phase = .failed("No Chief of Staff in this workspace.")
			return
		} catch {
			if !Task.isCancelled { phase = .failed("Can't reach Maskin.") }
			return
		}
		let baseline = thread.chat.lastServerID
		guard thread.chat.send(spoken) != nil else {
			phase = .failed("Couldn't send that.")
			return
		}
		let deadline = ContinuousClock.now.advanced(by: timeout)
		while !Task.isCancelled {
			if let reply = WatchConversation.answer(
				in: thread.chat.messages, after: baseline, from: thread.chiefID)
			{
				answer = reply
				phase = .answered
				return
			}
			if ContinuousClock.now >= deadline {
				phase = .failed("No answer yet. Try again.")
				return
			}
			try? await Task.sleep(for: pollEvery)
		}
	}

	private func open() async throws -> WatchConversationThread {
		if let thread { return thread }
		let opened = try await opener()
		await opened.chat.start()
		thread = opened
		return opened
	}
}
