import Foundation

// The logic behind Siri / Shortcuts / Spotlight, with no AppIntents import. The `AppIntent`
// types (see `MaskinIntents.swift`) are thin shells over `IntentsService`, so everything that can
// go wrong is unit-tested here against stubs.
//
// PROCESS-INDEPENDENT: the service reads the signed-in session from the shared Keychain and talks
// to the API itself. It needs nothing from the running app (no stores, no EventHub), so the same
// code serves an intent that runs in the app process and one hosted by an extension.

/// An agent as the intents see it: just enough to pick it and to say its name.
public struct IntentAgent: Codable, Hashable, Sendable, Identifiable {
	public var id: String
	public var name: String
	public var role: String

	public init(id: String, name: String, role: String = "Agent") {
		self.id = id
		self.name = name
		self.role = role
	}
}

/// A decision waiting on the reader, or an open task, as the intents see it. The id is the
/// object's id, so it is also the deep link target.
public struct IntentItem: Codable, Hashable, Sendable, Identifiable {
	public enum Kind: String, Codable, Sendable { case decision, task }

	public var id: String
	public var kind: Kind
	public var title: String
	/// Who asked (a decision) or what state it is in (a task). Never an id.
	public var subtitle: String?

	public init(id: String, kind: Kind, title: String, subtitle: String? = nil) {
		self.id = id
		self.kind = kind
		self.title = title
		self.subtitle = subtitle
	}
}

/// Whose data a cache entry belongs to.
public struct IntentScope: Hashable, Sendable {
	public var actorId: String
	public var workspaceId: String
	public init(actorId: String, workspaceId: String) {
		self.actorId = actorId
		self.workspaceId = workspaceId
	}
}

/// What the intents remember between runs so they work offline: the agent list (for the picker),
/// which conversation is the direct thread with each agent (so "Ask" can queue a message without
/// a round trip), and the decisions and tasks Siri and Spotlight can name.
public struct IntentsMemory: Codable, Sendable, Equatable {
	public var agents: [IntentAgent] = []
	/// agent id to the direct conversation with that agent.
	public var threads: [String: String] = [:]
	public var decisions: [IntentItem] = []
	public var tasks: [IntentItem] = []
	public init(
		agents: [IntentAgent] = [], threads: [String: String] = [:], decisions: [IntentItem] = [],
		tasks: [IntentItem] = []
	) {
		self.agents = agents
		self.threads = threads
		self.decisions = decisions
		self.tasks = tasks
	}

	// Hand-written so a file saved before decisions and tasks existed still decodes.
	public init(from decoder: any Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		agents = try c.decodeIfPresent([IntentAgent].self, forKey: .agents) ?? []
		threads = try c.decodeIfPresent([String: String].self, forKey: .threads) ?? [:]
		decisions = try c.decodeIfPresent([IntentItem].self, forKey: .decisions) ?? []
		tasks = try c.decodeIfPresent([IntentItem].self, forKey: .tasks) ?? []
	}

	func items(_ kind: IntentItem.Kind) -> [IntentItem] { kind == .decision ? decisions : tasks }
}

public protocol IntentsMemoryStoring: Sendable {
	func load(_ scope: IntentScope) -> IntentsMemory
	func save(_ memory: IntentsMemory, for scope: IntentScope)
	func clear()
}

/// What the intents need from the network.
public protocol IntentsBackend: Sendable {
	func agents() async throws -> [IntentAgent]
	/// One page (`ChatLimits.maxConversationsPage` rows) of the caller's active conversations,
	/// newest first, starting at `offset`.
	func conversations(offset: Int) async throws -> [ConversationSummary]
	/// Creates a conversation with one agent and sends `message` as its first turn.
	func startConversation(
		agentID: String, title: String, message: String, idempotencyKey: String
	) async throws -> ConversationSummary
	func run(agentID: String, prompt: String?, idempotencyKey: String) async throws
	/// Every decision waiting on the reader, most urgent first (the For You "needs you" rule).
	func decisions() async throws -> [IntentItem]
	/// The workspace's open tasks, most recently updated first.
	func tasks() async throws -> [IntentItem]
}

/// Puts a message in the durable send queue (the same outbox the Chats screen uses).
public protocol IntentsMessageQueueing: Sendable {
	func enqueue(conversationID: String, content: String) async throws
}

/// Tells Spotlight about the agents, decisions and tasks. A no-op where CoreSpotlight is unavailable.
public protocol IntentsIndexing: Sendable {
	func replaceAll(with agents: [IntentAgent], workspaceId: String) async
	/// Replaces every indexed decision and task with `items`.
	func replaceItems(with items: [IntentItem]) async
	func removeAll() async
}

public enum IntentsError: Error, Equatable, Sendable {
	case notSignedIn
	case emptyMessage
	case messageTooLong
	case unknownAgent
	/// Needs the network (first message to an agent, running an agent) and there is none.
	case offline(String)
	case failed(String)

	/// What Siri says / the Shortcuts banner shows. Plain words, no ids.
	public var message: String {
		switch self {
		case .notSignedIn: L10n.tr("Open Maskin and sign in first.")
		case .emptyMessage: L10n.tr("There's nothing to send. Say what you want to ask.")
		case .messageTooLong: L10n.tr("That message is too long to send.")
		case .unknownAgent: L10n.tr("I couldn't find that agent in this workspace.")
		case .offline(let what): what
		case .failed(let reason): reason
		}
	}
}

public enum AskOutcome: Equatable, Sendable {
	/// Handed to the durable queue; it goes out now if online, otherwise when the connection is back.
	case queued(conversationID: String)
	/// A brand-new conversation was created with the message as its first turn.
	case started(conversationID: String)

	public var conversationID: String {
		switch self {
		case .queued(let id), .started(let id): id
		}
	}
}

public struct IntentsService: Sendable {
	public typealias SessionProvider = @Sendable () -> StoredSession?
	public typealias NeedsLoader = @Sendable () async -> WidgetState

	private let session: SessionProvider
	private let backend: @Sendable (StoredSession) -> any IntentsBackend
	private let queue: any IntentsMessageQueueing
	private let memory: any IntentsMemoryStoring
	private let index: any IntentsIndexing
	private let needs: NeedsLoader
	private let makeKey: @Sendable () -> String

	public init(
		session: @escaping SessionProvider,
		backend: @escaping @Sendable (StoredSession) -> any IntentsBackend,
		queue: any IntentsMessageQueueing, memory: any IntentsMemoryStoring,
		index: any IntentsIndexing, needs: @escaping NeedsLoader,
		makeKey: @escaping @Sendable () -> String = { UUID().uuidString }
	) {
		self.session = session
		self.backend = backend
		self.queue = queue
		self.memory = memory
		self.index = index
		self.needs = needs
		self.makeKey = makeKey
	}

	// MARK: What needs me

	/// A short summary of what is waiting on the user, from the same feed the For You tab and
	/// the widgets read.
	public func whatNeedsMe() async -> NeedsMeSummary {
		NeedsMeSummary(state: await needs().resolved(at: Date()))
	}

	/// Where "the overnight brief" lands: the For You tab of the signed-in workspace, where the
	/// briefing stories live. `nil` when signed out (the app then opens on whatever it shows).
	public func forYouLink() -> DeepLink? {
		guard let session = signedIn(), let workspace = session.workspaceId, !workspace.isEmpty else { return nil }
		return .notifications(workspaceId: workspace)
	}

	/// Forget everything cached for any account: the agent list, thread links and the Spotlight
	/// index. Called at sign-out, before the session is gone, so it never depends on one.
	public func wipe() async {
		memory.clear()
		await index.removeAll()
	}

	// MARK: Agents

	/// Cached agents first (instant, works offline); the network refreshes the cache and the
	/// Spotlight index when it answers. Signed out: nothing, and the cache and index are wiped.
	public func agents(refresh: Bool = true) async -> [IntentAgent] {
		guard let session = signedIn() else {
			memory.clear()
			await index.removeAll()
			return []
		}
		let scope = scope(of: session)
		var stored = memory.load(scope)
		if refresh || stored.agents.isEmpty, let fresh = try? await backend(session).agents() {
			stored.agents = fresh.sorted {
				$0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
			}
			// Drop thread links to agents that no longer exist.
			let ids = Set(stored.agents.map(\.id))
			stored.threads = stored.threads.filter { ids.contains($0.key) }
			memory.save(stored, for: scope)
			await index.replaceAll(with: stored.agents, workspaceId: scope.workspaceId)
		}
		return stored.agents
	}

	/// The agents whose id is in `ids`, in the order asked. Cache only: resolving a saved
	/// Shortcut must not wait for the network.
	public func agents(ids: [String]) async -> [IntentAgent] {
		let all = await agents(refresh: false)
		return ids.compactMap { id in all.first { $0.id == id } }
	}

	public func agents(matching query: String) async -> [IntentAgent] {
		let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
		let all = await agents()
		guard !needle.isEmpty else { return all }
		return all.filter { $0.name.localizedCaseInsensitiveContains(needle) }
	}

	// MARK: Decisions and tasks

	/// Cached decisions or tasks first; the network refreshes the cache and the Spotlight index
	/// when it answers. Signed out: nothing, and the cache and index are wiped.
	public func items(_ kind: IntentItem.Kind, refresh: Bool = true) async -> [IntentItem] {
		guard let session = signedIn() else {
			memory.clear()
			await index.removeAll()
			return []
		}
		let scope = scope(of: session)
		let stored = memory.load(scope)
		if refresh || stored.items(kind).isEmpty {
			return await refreshItems(stored, session: session, scope: scope).items(kind)
		}
		return stored.items(kind)
	}

	/// The items whose id is in `ids`, in the order asked. Cache first, so a saved Shortcut
	/// resolves offline; an id the cache does not know (a card that arrived since) triggers one refresh.
	public func items(_ kind: IntentItem.Kind, ids: [String]) async -> [IntentItem] {
		var all = await items(kind, refresh: false)
		if ids.contains(where: { id in !all.contains { $0.id == id } }) { all = await items(kind) }
		return ids.compactMap { id in all.first { $0.id == id } }
	}

	public func items(_ kind: IntentItem.Kind, matching query: String) async -> [IntentItem] {
		let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
		let all = await items(kind)
		guard !needle.isEmpty else { return all }
		return all.filter {
			$0.title.localizedCaseInsensitiveContains(needle)
				|| ($0.subtitle?.localizedCaseInsensitiveContains(needle) ?? false)
		}
	}

	/// Where opening a decision or task goes: its object page. `nil` when signed out.
	public func objectLink(id: String) -> DeepLink? {
		guard let session = signedIn(), let workspace = session.workspaceId, DeepLink.isSafeID(id) else {
			return nil
		}
		return .object(workspaceId: workspace, id: id)
	}

	/// Fetches both lists. One that fails keeps what was cached, so a flaky network never empties
	/// the picker or the index.
	private func refreshItems(
		_ stored: IntentsMemory, session: StoredSession, scope: IntentScope
	) async -> IntentsMemory {
		let backend = backend(session)
		async let decisions = try? backend.decisions()
		async let tasks = try? backend.tasks()
		var updated = stored
		let (freshDecisions, freshTasks) = await (decisions, tasks)
		if let freshDecisions { updated.decisions = freshDecisions }
		if let freshTasks { updated.tasks = freshTasks }
		guard freshDecisions != nil || freshTasks != nil else { return stored }
		memory.save(updated, for: scope)
		await index.replaceItems(with: updated.decisions + updated.tasks)
		return updated
	}

	// MARK: Ask

	/// Sends `message` to `agentID`. Goes through the durable chat queue whenever the direct
	/// thread is known (so it works offline); the very first message to an agent has to create the
	/// conversation, which needs the network.
	@discardableResult
	public func ask(agentID: String, message: String) async throws -> AskOutcome {
		let text = message.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !text.isEmpty else { throw IntentsError.emptyMessage }
		guard text.count <= ChatLimits.maxMessageLength else { throw IntentsError.messageTooLong }
		let session = try requireSession()
		let scope = scope(of: session)
		var stored = memory.load(scope)
		guard let agent = stored.agents.first(where: { $0.id == agentID }) else {
			throw IntentsError.unknownAgent
		}

		if stored.threads[agentID] == nil {
			// A lookup that FAILED is not "no thread": falling through to create one would
			// duplicate a conversation that exists but could not be listed.
			do {
				if let found = try await directThread(with: agent, session: session) {
					stored.threads[agentID] = found
					memory.save(stored, for: scope)
				}
			} catch {
				throw Self.classify(
					error,
					offline: L10n.tr(
						"You're offline. Finding your conversation with {{agent}} needs a connection.",
						["agent": agent.name]),
					fallback: L10n.tr("Couldn't look up your conversation with {{agent}}.", ["agent": agent.name]))
			}
		}
		if let thread = stored.threads[agentID] {
			do {
				try await queue.enqueue(conversationID: thread, content: text)
			} catch {
				throw IntentsError.failed(L10n.tr("Couldn't save that message. Open Maskin and try again."))
			}
			return .queued(conversationID: thread)
		}

		// No thread yet: create one. This is the only part that cannot be deferred.
		do {
			let created = try await backend(session).startConversation(
				agentID: agentID, title: agent.name, message: text, idempotencyKey: makeKey())
			stored.threads[agentID] = created.id
			memory.save(stored, for: scope)
			return .started(conversationID: created.id)
		} catch {
			throw Self.classify(
				error,
				offline: L10n.tr(
					"You're offline. Starting a first conversation with {{agent}} needs a connection.",
					["agent": agent.name]),
				fallback: L10n.tr("Couldn't start a conversation with {{agent}}.", ["agent": agent.name]))
		}
	}

	/// Where "open this agent's thread" goes: the `maskin://<ws>/chats/<id>` link, or `nil` when
	/// there is genuinely no direct thread yet. Throws when the lookup itself failed, so a caller
	/// never reports "you haven't talked to them" because of a network error.
	public func threadLink(agentID: String) async throws -> DeepLink? {
		guard let session = signedIn(), let workspace = session.workspaceId else { return nil }
		let scope = scope(of: session)
		var stored = memory.load(scope)
		if stored.threads[agentID] == nil, let agent = stored.agents.first(where: { $0.id == agentID }) {
			do {
				if let found = try await directThread(with: agent, session: session) {
					stored.threads[agentID] = found
					memory.save(stored, for: scope)
				}
			} catch {
				throw Self.classify(
					error,
					offline: L10n.tr(
						"You're offline. Finding your conversation with {{agent}} needs a connection.",
						["agent": agent.name]),
					fallback: L10n.tr("Couldn't look up your conversation with {{agent}}.", ["agent": agent.name]))
			}
		}
		return stored.threads[agentID].map { DeepLink.chat(workspaceId: workspace, id: $0) }
	}

	// MARK: Run

	public func run(agentID: String, prompt: String?) async throws {
		let session = try requireSession()
		let trimmed = prompt?.trimmingCharacters(in: .whitespacesAndNewlines)
		let name = memory.load(scope(of: session)).agents.first { $0.id == agentID }?.name ?? L10n.tr("the agent")
		do {
			try await backend(session).run(
				agentID: agentID, prompt: trimmed?.isEmpty == false ? trimmed : nil,
				idempotencyKey: makeKey())
		} catch {
			throw Self.classify(
				error, offline: L10n.tr("You're offline. Running {{agent}} needs a connection.", ["agent": name]),
				fallback: (error as? AgentsError)?.message ?? L10n.tr("Couldn't run {{agent}}.", ["agent": name]))
		}
	}

	// MARK: Internals

	private func signedIn() -> StoredSession? {
		guard let stored = session(), !stored.apiKey.isEmpty, let ws = stored.workspaceId, !ws.isEmpty
		else { return nil }
		return stored
	}

	private func requireSession() throws -> StoredSession {
		guard let stored = signedIn() else { throw IntentsError.notSignedIn }
		return stored
	}

	private func scope(of session: StoredSession) -> IntentScope {
		IntentScope(actorId: session.actorId, workspaceId: session.workspaceId ?? "")
	}

	/// Pages scanned for a direct thread before giving up (100 conversations each).
	static let maxConversationPages = 10

	/// The conversation that is exactly "me and this agent". Newest first, as the list returns it;
	/// pages on past the first until a short page says the list is exhausted.
	private func directThread(with agent: IntentAgent, session: StoredSession) async throws -> String? {
		let backend = backend(session)
		for page in 0..<Self.maxConversationPages {
			let rows = try await backend.conversations(offset: page * ChatLimits.maxConversationsPage)
			if let found = Self.directThread(in: rows, agentID: agent.id, me: session.actorId) {
				return found
			}
			if rows.count < ChatLimits.maxConversationsPage { return nil }
		}
		return nil
	}

	static func directThread(in rows: [ConversationSummary], agentID: String, me: String) -> String? {
		rows.first { row in
			!row.archived && row.participants.count == 2
				&& Set(row.participants.map(\.id)) == [me, agentID]
		}?.id
	}

	static func classify(_ error: any Error, offline: String, fallback: String) -> IntentsError {
		if let known = error as? IntentsError { return known }
		if let url = error as? URLError {
			switch url.code {
			case .notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotConnectToHost,
				.cannotFindHost, .dataNotAllowed:
				return .offline(offline)
			default: break
			}
		}
		if let http = error as? ChatsHTTPError, http.status == 401 { return .notSignedIn }
		return .failed(fallback)
	}
}
