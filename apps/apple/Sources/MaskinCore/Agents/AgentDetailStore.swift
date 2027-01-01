import Foundation
import Observation

/// One agent's screen: profile, recent sessions, and the run/pause/reset/stop actions. Every
/// action is optimistic and rolls back (with a `notice`) when the server refuses.
@MainActor
@Observable
public final class AgentDetailStore {
	public enum Phase: Equatable, Sendable {
		case idle, loading, loaded
		case failed(String)
	}

	public let agentID: String
	public private(set) var profile: AgentProfile?
	public private(set) var sessions: [AgentSession] = []
	/// The agent's queued and working runs, from the active-sessions request.
	public private(set) var activeRuns: [AgentSession] = []
	/// How many sessions the agent has had in all, once the server has said.
	public private(set) var sessionTotal: Int?
	/// True while "Load more" is fetching a further page of history.
	public private(set) var loadingMore = false
	public private(set) var phase: Phase = .idle
	/// Which action is in flight, so the screen can disable its buttons.
	public private(set) var busy: Action?
	/// Last action failure, surfaced by the screen as a transient notice.
	public var notice: String?

	public enum Action: Equatable, Sendable { case run, pause, reset, stop(String), save, delete }
	/// Set once the server confirmed the delete; the screen pops itself.
	public private(set) var isDeleted = false

	/// Rows of recent history on the overview at first, and added by each "Load more".
	public static let recentPageSize = 12
	/// History fetched at a time: the first page and every further page.
	static let historyPageSize = 30
	private var recentShown = AgentDetailStore.recentPageSize
	/// The last page of history came back full, so there may be older rows.
	private var historyHasMore = true

	@ObservationIgnored private let api: any AgentDetailAPI
	@ObservationIgnored private let events: EventHub?
	@ObservationIgnored private var listener: Task<Void, Never>?
	@ObservationIgnored private var refreshing = false
	@ObservationIgnored private var refreshQueued = false
	/// Bumped by every local mutation so a refetch that started before it can't overwrite it.
	@ObservationIgnored private var mutationEpoch = 0
	@ObservationIgnored private var intents = IntentKeys()

	public init(agentID: String, api: any AgentDetailAPI, events: EventHub?) {
		self.agentID = agentID
		self.api = api
		self.events = events
	}

	public var storedState: AgentStatus { profile?.storedState ?? .idle }

	public var status: AgentStatus {
		AgentStatusResolver.resolve(stored: storedState, latest: liveSession ?? sessions.first)
	}

	/// The session currently alive for this agent, if any.
	public var liveSession: AgentSession? { sessions.first(where: \.isActive) ?? sessions.first(where: \.isPaused) }

	public var canRun: Bool { AgentActions.canRun(status) && busy == nil }
	public var canPause: Bool { AgentActions.canPause(status) && busy == nil }
	public var canReset: Bool { AgentActions.canReset(isSystem: profile?.isSystem ?? false) && busy == nil }

	/// Disable is offered while the agent is working: its live session is held where it stopped
	/// and Enable picks it up again. (An idle agent has nothing to hold, and the server's Enable
	/// would start a fresh run, so the button is not offered there.)
	public var canDisable: Bool { canPause }
	public var canEnable: Bool { status == .paused && busy == nil }

	// MARK: - Workload

	/// What the agent is working on and what waits behind it.
	public var workload: AgentWorkload { AgentWorkload(active: activeRuns, history: sessions) }

	/// The word under the agent's name. A queued run reads Queued, never Working.
	public var displayState: AgentDisplayState { AgentDisplayState(status: status, workload: workload) }

	/// Finished and waiting-on-nothing runs, newest first: the Recent list, before paging.
	public var recent: [AgentSession] { sessions.filter { !$0.isInFlight && !$0.isWaitingOnPerson } }

	/// The Recent rows on screen now.
	public var visibleRecent: [AgentSession] { Array(recent.prefix(recentShown)) }

	/// More rows than are on screen: held already, or waiting on the server.
	public var canLoadMore: Bool { recent.count > recentShown || historyHasMore }

	/// "Showing 12 of 140", or "Showing 12" while the total is not known.
	public var recentFooter: String {
		let shown = visibleRecent.count
		guard shown > 0 else { return "" }
		if let total = sessionTotal, total >= shown {
			return L10n.tr("Showing {{shown}} of {{total}}", ["shown": String(shown), "total": String(total)])
		}
		return L10n.tr("Showing {{shown}}", ["shown": String(shown)])
	}

	/// Show twelve more rows, fetching the next page of history when what is held runs out.
	public func loadMore() async {
		guard !loadingMore else { return }
		recentShown += Self.recentPageSize
		guard recent.count < recentShown, historyHasMore else { return }
		loadingMore = true
		defer { loadingMore = false }
		do {
			let page = try await api.sessions(
				agentID: agentID, limit: Self.historyPageSize, offset: sessions.count)
			historyHasMore = page.count >= Self.historyPageSize
			let held = Set(sessions.map(\.id))
			sessions += page.filter { !held.contains($0.id) }
		} catch {
			recentShown -= Self.recentPageSize
			notice = AgentsStore.message(error)
		}
	}

	// MARK: - Loading

	public func start() async {
		if listener == nil, let events {
			let stream = events.subscribe()
			let id = agentID
			listener = Task { [weak self] in
				for await signal in stream {
					guard let self else { return }
					switch signal {
					case .reconnected:
						await self.refresh()
					case .event(let event):
						let relevant =
							(event.entityType == .actor && event.entityId == id)
							|| event.entityType == .session
						if relevant { await self.refresh() }
					}
				}
			}
		}
		await refresh()
	}

	public func stop() {
		listener?.cancel()
		listener = nil
	}

	/// `deinit` may run on any thread, so it only touches the (thread-safe) task handle. A screen
	/// that goes away without calling `stop()` must not leave its event subscription in the hub for
	/// the life of the process.
	deinit {
		listener?.cancel()
	}

	public func refresh() async {
		if refreshing {
			refreshQueued = true
			return
		}
		refreshing = true
		defer { refreshing = false }
		repeat {
			refreshQueued = false
			if profile == nil { phase = .loading }
			let epoch = mutationEpoch
			do {
				async let loadedProfile = api.profile(agentID: agentID)
				// Runs are context: a session list that won't load keeps what is shown, so the agent
				// still opens.
				// Pages already loaded stay loaded: a refresh asks for as many rows as are held.
				let wanted = min(max(Self.historyPageSize, sessions.count), 200)
				async let loadedSessions = try? api.sessions(agentID: agentID, limit: wanted)
				async let loadedActive = try? api.activeSessions(agentID: agentID)
				// The total only changes slowly: ask once, not on every session event.
				let needTotal = sessionTotal == nil
				async let loadedTotal: Int? = needTotal ? (try? await api.sessionTotal(agentID: agentID)) : nil
				let (fresh, loadedRuns) = try await (loadedProfile, loadedSessions)
				let runs = loadedRuns ?? sessions
				let active = await loadedActive
				let total = await loadedTotal
				// A local action landed while this was in flight: its result is newer than ours.
				if epoch == mutationEpoch {
					profile = fresh
					sessions = runs
					if let loadedRuns { historyHasMore = loadedRuns.count >= wanted }
					if let active { activeRuns = active }
					if let total { sessionTotal = total }
				} else {
					refreshQueued = true
				}
				phase = .loaded
			} catch {
				if profile == nil { phase = .failed(AgentsStore.message(error)) }
			}
		} while refreshQueued
	}

	// MARK: - Actions

	/// Start a fresh session with `prompt`, or resume a paused one (the server decides).
	@discardableResult
	public func run(prompt: String?) async -> Bool {
		guard canRun else { return false }
		let trimmed = prompt?.trimmingCharacters(in: .whitespacesAndNewlines)
		let text = (trimmed?.isEmpty ?? true) ? nil : trimmed
		return await perform(.run, intent: "run:\(text ?? "")", to: .running) { key in
			try await self.api.run(agentID: self.agentID, prompt: text, idempotencyKey: key)
		}
	}

	@discardableResult
	public func pause() async -> Bool {
		guard canPause else { return false }
		return await perform(.pause, intent: "pause", to: .paused) { key in
			try await self.api.pause(agentID: self.agentID, idempotencyKey: key)
		}
	}

	/// "Disable agent": holds the live session where it stopped.
	@discardableResult
	public func disable() async -> Bool { await pause() }

	/// "Enable agent": picks the held session up again.
	@discardableResult
	public func enable() async -> Bool {
		guard canEnable else { return false }
		return await run(prompt: nil)
	}

	/// Start the same work again from a failed or stopped session.
	@discardableResult
	public func retry(_ session: AgentSession) async -> Bool {
		await run(prompt: session.prompt)
	}

	@discardableResult
	public func reset() async -> Bool {
		guard canReset else { return false }
		return await perform(.reset, intent: "reset", to: .idle) { key in
			try await self.api.reset(agentID: self.agentID, idempotencyKey: key)
		}
	}

	/// Stop one session; it leaves the live set immediately and returns if the server refuses.
	@discardableResult
	public func stopSession(_ sessionID: String) async -> Bool {
		let held = sessions.firstIndex(where: { $0.id == sessionID })
		let live = activeRuns.firstIndex(where: { $0.id == sessionID })
		guard busy == nil, held != nil || live != nil,
			(held.map { sessions[$0].isStoppable } ?? false) || (live.map { activeRuns[$0].isStoppable } ?? false)
		else { return false }
		let before = sessions
		let liveBefore = activeRuns
		mutationEpoch += 1
		busy = .stop(sessionID)
		if let held {
			sessions[held].status = "stopped"
			sessions[held].completedAt = Date()
		}
		activeRuns.removeAll { $0.id == sessionID }
		defer { busy = nil }
		let intent = "stop:\(sessionID)"
		do {
			try await api.stop(sessionID: sessionID, idempotencyKey: intents.key(for: intent))
			intents.succeeded(intent)
			await refresh()
			return true
		} catch {
			sessions = before
			activeRuns = liveBefore
			notice = AgentsStore.message(error)
			return false
		}
	}

	// MARK: - Editing

	/// Save changed fields. The profile updates at once; if the server refuses, it goes back and
	/// `notice` says why. A refetch that was already in flight can't overwrite the edit.
	@discardableResult
	public func save(_ edit: AgentEdit) async -> Bool {
		guard !edit.isEmpty, let before = profile, busy == nil else { return false }
		mutationEpoch += 1
		busy = .save
		profile = edit.applied(to: before)
		defer { busy = nil }
		let intent = "save:\(String(describing: edit))"
		do {
			let saved = try await api.update(
				agentID: agentID, edit: edit, idempotencyKey: intents.key(for: intent))
			intents.succeeded(intent)
			mutationEpoch += 1
			profile = saved
			return true
		} catch {
			profile = before
			notice = AgentsStore.message(error)
			return false
		}
	}

	/// Add one MCP server (a no-op when the name is taken).
	@discardableResult
	public func addTool(_ tool: AgentTool) async -> Bool {
		guard let profile, !profile.tools.contains(where: { $0.name == tool.name }) else { return false }
		return await save(AgentEdit(tools: profile.tools + [tool]))
	}

	@discardableResult
	public func removeTool(named name: String) async -> Bool {
		guard let profile, profile.tools.contains(where: { $0.name == name }) else { return false }
		return await save(AgentEdit(tools: profile.tools.filter { $0.name != name }))
	}

	/// Add one tag. Returns why it was refused (blank, already there, too many) without calling the
	/// server (or `.busy` while another save is running), or nil once it is saved: the chip shows at once and is taken back if the save fails.
	@discardableResult
	public func addTag(_ raw: String) async -> AgentTagRules.Failure? {
		guard let tags = profile?.tags else { return .blank }
		// Another save is running: say so and keep what was typed, rather than dropping it.
		guard busy == nil else { return .busy }
		switch AgentTagRules.adding(raw, to: tags) {
		case .failure(let failure): return failure
		case .success(let next):
			_ = await save(AgentEdit(tags: next))
			return nil
		}
	}

	@discardableResult
	public func removeTag(_ tag: String) async -> Bool {
		guard let tags = profile?.tags, tags.contains(tag) else { return false }
		return await save(AgentEdit(tags: tags.filter { $0 != tag }))
	}

	public var canDelete: Bool { !(profile?.isSystem ?? true) && busy == nil && !isDeleted }

	/// Delete the agent for good. `isDeleted` flips only once the server agrees, so the screen
	/// can leave without a flash of an agent that is still there.
	@discardableResult
	public func delete() async -> Bool {
		guard canDelete else { return false }
		busy = .delete
		defer { busy = nil }
		do {
			try await api.delete(agentID: agentID, idempotencyKey: intents.key(for: "delete"))
			intents.succeeded("delete")
			isDeleted = true
			return true
		} catch {
			notice = AgentsStore.message(error)
			return false
		}
	}

	private func perform(
		_ action: Action, intent: String, to optimistic: AgentStatus,
		request: (String) async throws -> AgentStatus
	) async -> Bool {
		let before = profile
		let sessionsBefore = sessions
		mutationEpoch += 1
		busy = action
		profile?.storedState = optimistic
		if optimistic == .paused {
			for index in sessions.indices where sessions[index].isActive { sessions[index].status = "paused" }
		}
		defer { busy = nil }
		do {
			let confirmed = try await request(intents.key(for: intent))
			intents.succeeded(intent)
			profile?.storedState = confirmed
			// Pause/run change the live session; pull the truth.
			await refresh()
			return true
		} catch {
			profile = before
			sessions = sessionsBefore
			notice = AgentsStore.message(error)
			return false
		}
	}
}

extension AgentSession {
	/// The word beside a session: Queued, Working, Done, Failed, Stopped.
	public var stateLabel: String {
		if isQueued { return L10n.tr("Queued") }
		if isWorkingNow || isActive { return L10n.tr("Working") }
		if isWaitingOnPerson { return L10n.tr("Waiting on you") }
		if isPaused { return L10n.tr("Disabled") }
		switch status {
		case "completed": return L10n.tr("Done")
		case "failed", "timeout": return L10n.tr("Failed")
		case "stopped", "cancelled", "user_stopped": return L10n.tr("Stopped")
		default: return status.capitalized
		}
	}

	/// A run that can be started again (it failed or was stopped).
	public var canRetry: Bool { isFailure || status == "stopped" || status == "cancelled" || status == "user_stopped" }
}
