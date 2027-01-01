import Foundation
import Observation

/// The Loops list: every loop in the workspace grouped by what needs attention, live updates, and
/// pause/resume (optimistic, rolled back on failure).
@MainActor
@Observable
public final class LoopsStore {
	public enum Phase: Equatable, Sendable {
		case idle, loading, loaded
		case failed(String)
	}

	public private(set) var loops: [LoopSummary] = []
	public private(set) var phase: Phase = .idle
	public private(set) var directory = ActorDirectory()
	/// Loop object id → install info (only loops installed from the marketplace).
	public private(set) var installs: [String: LoopInstall] = [:]
	public var notice: String?
	/// How the list is ordered. Remembered on this device (see `LoopsSortStorage`).
	public var sort: LoopsSort {
		didSet { if sort != oldValue { sortStorage?.save(sort) } }
	}
	/// Order and Summary, remembered on this device with the sort.
	public var display: LoopsDisplay {
		didSet { if display != oldValue { displayStorage?.save(display) } }
	}
	/// Loop id → its newest post, for the card's latest update (only the bounded set is loaded).
	public private(set) var latestPosts: [String: LoopPost] = [:]
	/// How current the list on screen is (cache-hydrated until the first fetch succeeds).
	public private(set) var freshness = Freshness()

	@ObservationIgnored private let cache: SnapshotCache?
	@ObservationIgnored private let sortStorage: (any LoopsSortStorage)?
	@ObservationIgnored private let displayStorage: (any LoopsDisplayStorage)?
	@ObservationIgnored private let api: any LoopsAPI
	@ObservationIgnored private let events: EventHub?
	@ObservationIgnored private var listener: Task<Void, Never>?
	@ObservationIgnored private var refreshing = false
	@ObservationIgnored private var refreshQueued = false
	@ObservationIgnored private var inFlight: [String: LoopPill] = [:]
	@ObservationIgnored private var updatesSeenAt: [String: Date] = [:]
	@ObservationIgnored private var updatesTask: Task<Void, Never>?

	@ObservationIgnored private let debouncer: RefreshDebouncer
	@ObservationIgnored private var intents = IntentKeys()

	public init(
		api: any LoopsAPI, events: EventHub?, cache: SnapshotCache? = nil,
		sortStorage: (any LoopsSortStorage)? = nil, displayStorage: (any LoopsDisplayStorage)? = nil
	) {
		self.displayStorage = displayStorage
		self.display = displayStorage?.load() ?? LoopsDisplay()
		self.api = api
		self.events = events
		self.debouncer = RefreshDebouncer()
		self.cache = cache
		self.sortStorage = sortStorage
		self.sort = sortStorage?.load() ?? .recent
		hydrateIfNeeded()
	}

	/// What the list keeps on disk: the loops and the names their rows resolve.
	struct Snapshot: Codable, Sendable {
		var loops: [LoopSummary]
		var actors: [AutomationActor]
	}
	static let cacheName = "loops.list"

	private func hydrateIfNeeded() {
		guard phase == .idle, loops.isEmpty, let entry = cache?.read(Snapshot.self, Self.cacheName)
		else { return }
		loops = entry.value.loops
		directory = ActorDirectory(entry.value.actors)
		phase = .loaded
		freshness.hydrated(from: entry.savedAt)
	}

	private func persist() {
		cache?.write(Snapshot(loops: loops, actors: directory.all), Self.cacheName)
	}

	/// Test seam: a custom wait between a live event and the refetch it causes.
	init(
		api: any LoopsAPI, events: EventHub?, debounce: Duration,
		sleep: @escaping RefreshDebouncer.Sleep, cache: SnapshotCache? = nil,
		sortStorage: (any LoopsSortStorage)? = nil, displayStorage: (any LoopsDisplayStorage)? = nil
	) {
		self.displayStorage = displayStorage
		self.display = displayStorage?.load() ?? LoopsDisplay()
		self.api = api
		self.events = events
		self.debouncer = RefreshDebouncer(delay: debounce, sleep: sleep)
		self.cache = cache
		self.sortStorage = sortStorage
		self.sort = sortStorage?.load() ?? .recent
		hydrateIfNeeded()
	}

	public func loop(id: String) -> LoopSummary? { loops.first { $0.id == id } }

	public func agentNames(for loop: LoopSummary) -> [String] {
		loop.agentIDs.compactMap { directory.name($0) }
	}

	/// The "{n} need you ›" pill in the Flows header: on, the list shows only the flows that need
	/// the viewer. Not remembered: it is a glance, not a view.
	public var needsYouOnly = false

	/// The tag chip above the list: only flows carrying it. Nil is "All". Not remembered.
	public var tagFilter: String?

	/// Every tag on any flow, A to Z.
	public var tags: [String] { FlowTags.all(loops) }
	/// The Display sheet's "Running" filter: only flows that are running work.
	public var runningOnly = false

	/// The Display sheet's Filters row, over the pill's flag and the running flag.
	public var filter: LoopsFilter {
		get { needsYouOnly ? .needsYou : runningOnly ? .running : .everything }
		set {
			needsYouOnly = newValue == .needsYou
			runningOnly = newValue == .running
		}
	}

	/// Display's Reset: the sort, order, filter and properties back to their defaults.
	public func resetDisplay() {
		sort = .recent
		display = LoopsDisplay()
		filter = .everything
	}

	/// Whether anything is off its default, for the Display button and Reset.
	public var isDisplayCustomised: Bool { sort != .recent || display != LoopsDisplay() || filter != .everything }

	/// Every loop in the chosen order, narrowed by the search text and, when the pill is on, to the
	/// flows that need the viewer. While words are typed, `rank` (the server's best-match order) wins
	/// over the chosen sort, so the best match is the first card. Without it the chosen order stands.
	public func filtered(query: String = "", rank: [String: Int]? = nil) -> [LoopSummary] {
		let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
		let rows = sort.apply(
			to: loops.filter {
				(text.isEmpty || $0.displayName.localizedCaseInsensitiveContains(text))
					&& (!needsYouOnly || ($0.status.isLive && needsYou($0)))
					&& (!runningOnly || $0.status.isLive)
					&& (tagFilter == nil || FlowTags.has($0, tagFilter ?? ""))
			}, reversed: display.reversed)
		return PageSearchRank.sort(rows, by: rank, id: \.id)
	}

	public var waitingCount: Int { loops.reduce(0) { $0 + $1.waitingCount } }

	/// A loop needs the viewer when it is blocked on them .
	public func needsYou(_ loop: LoopSummary) -> Bool {
		loop.pill == .waitingOnYou || loop.waitingCount > 0
	}

	/// Running loops that need the viewer (a paused loop is not in motion, so it is not counted).
	/// This is the number on the header pill.
	public var needYouCount: Int { loops.filter { $0.status.isLive && needsYou($0) }.count }

	/// How many cards get a latest update: the most recently touched flows that are not drafts.
	public static let latestUpdateBound = 10

	/// The card's latest-update line for a loop, once its newest post has loaded.
	public func latestUpdate(for loop: LoopSummary) -> LoopLatestUpdate.Line? {
		guard let post = latestPosts[loop.id] else { return nil }
		return LoopLatestUpdate.line(
			post: post, author: directory.name(post.actorID), limit: LoopLatestUpdate.cardLimit)
	}

	/// Loads the newest post for the visible cards: at most `latestUpdateBound` flows, one graph
	/// read each, and a flow is only read again after its `updatedAt` moved.
	public func loadLatestUpdates() async {
		// One pass at a time; a caller that arrives mid-pass waits, then checks what is still stale.
		while let running = updatesTask { await running.value }
		// The pass clears its own slot before it finishes, so a waiter never sees a finished task.
		let task = Task {
			await fetchLatestUpdates()
			updatesTask = nil
		}
		updatesTask = task
		await task.value
	}

	private func fetchLatestUpdates() async {
		let wanted = loops
			.filter { $0.status != .draft }
			.sorted { ($0.updatedAt ?? .distantPast) > ($1.updatedAt ?? .distantPast) }
			.prefix(Self.latestUpdateBound)
		let stale = wanted.filter { loop in
			guard let seen = updatesSeenAt[loop.id] else { return true }
			return seen != (loop.updatedAt ?? .distantPast)
		}
		guard !stale.isEmpty else { return }
		let api = api
		let results = await withTaskGroup(of: (LoopSummary, [LoopPost]?).self) { group in
			for loop in stale {
				group.addTask {
					do { return (loop, try await api.posts(loopID: loop.id)) } catch {
						return (loop, nil)
					}
				}
			}
			var all: [(LoopSummary, [LoopPost]?)] = []
			for await result in group { all.append(result) }
			return all
		}
		for (loop, outcome) in results {
			// A failed read leaves the flow stale so the next refresh tries again.
			guard let posts = outcome else { continue }
			updatesSeenAt[loop.id] = loop.updatedAt ?? .distantPast
			latestPosts[loop.id] = posts.first
		}
	}

	// MARK: Loading

	public func start() async {
		hydrateIfNeeded()
		if listener == nil, let events {
			let stream = events.subscribe()
			listener = Task { [weak self] in
				for await signal in stream {
					guard let self else { return }
					switch signal {
					case .reconnected:
						await self.refresh()
					case .event(let event) where Self.affectsLoops(event.entityType):
						await self.scheduleRefresh()
					default:
						break
					}
				}
			}
		}
		async let names: Void = loadActors()
		async let installed: Void = loadInstalls()
		await refresh()
		await names
		await installed
	}

	/// Loops are objects; their counts move with objects, sessions and triggers.
	static func affectsLoops(_ type: EntityType) -> Bool {
		type == .object || type == .trigger || type == .session || type == .relationship
	}

	public func stop() {
		listener?.cancel()
		listener = nil
		debouncer.cancel()
	}

	/// `deinit` may run on any thread, so it only touches the (thread-safe) task handle. A screen
	/// that goes away without calling `stop()` must not leave its event subscription in the hub for
	/// the life of the process.
	deinit {
		listener?.cancel()
	}

	/// A burst of events becomes one reload.
	private func scheduleRefresh() {
		debouncer.schedule { [weak self] in await self?.refresh() }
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
			if loops.isEmpty { phase = .loading }
			let started = ContinuousClock.now
			do {
				var fresh = try await api.loops()
				for (id, status) in inFlight {
					if let i = fresh.firstIndex(where: { $0.id == id }) { fresh[i] = fresh[i].with(status: status) }
				}
				loops = fresh
				phase = .loaded
				freshness.refreshed(at: cache?.now() ?? Date())
				SyncLog.revalidated(Self.cacheName, ok: true, since: started)
				persist()
				CycleActivityController.shared?.sync(loops: loops, needsYou: { [self] in needsYou($0) })
				Task { await loadLatestUpdates() }
			} catch {
				freshness.revalidateFailed()
				SyncLog.revalidated(Self.cacheName, ok: false, since: started)
				if loops.isEmpty { phase = .failed(AutomationError.message(error)) }
			}
		} while refreshQueued
	}

	public func loadActors() async {
		guard directory.byID.isEmpty else { return }
		if let actors = try? await api.actors() {
			directory = ActorDirectory(actors)
			if phase == .loaded { persist() }
		}
	}

	public func loadInstalls() async {
		guard let rows = try? await api.installs() else { return }
		installs = Dictionary(
			rows.compactMap { row in row.objectID.map { ($0, row) } }, uniquingKeysWith: { a, _ in a })
	}

	// MARK: Writes

	/// Pause a running loop, or resume a paused one. Resuming goes back to `learning` as the web
	/// does; the API does not expose the rung the loop was on before it was paused.
	public func togglePause(_ id: String) async {
		// A second tap while the first is in flight would flip the optimistic state back.
		guard inFlight[id] == nil, let index = loops.firstIndex(where: { $0.id == id }) else { return }
		let before = loops[index]
		let target = before.toggledStatus
		loops[index] = before.with(status: target)
		inFlight[id] = target
		defer { inFlight[id] = nil }
		let intent = "status:\(id):\(target.rawValue)"
		do {
			try await api.setStatus(loopID: id, status: target, idempotencyKey: intents.key(for: intent))
			intents.succeeded(intent)
		} catch {
			// Undo only this loop's status; the rest of the row may have been refreshed meanwhile.
			if let i = loops.firstIndex(where: { $0.id == id }) {
				loops[i] = loops[i].with(status: before.status)
			}
			let reason = AutomationError.message(error)
			notice =
				target == .paused
				? L10n.tr("Couldn't pause this flow. {{reason}}", ["reason": reason])
				: L10n.tr("Couldn't resume this flow. {{reason}}", ["reason": reason])
		}
	}

	/// Creates a loop and puts it in the list straight away; returns its id for navigation.
	/// A retry of the same name/description reuses the idempotency key, so a lost response
	/// cannot create two loops.
	@discardableResult
	public func create(name: String, description: String) async -> String? {
		let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
		let content = description.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !title.isEmpty else { return nil }
		let intent = "create:\(title)\n\(content)"
		do {
			let id = try await api.createLoop(
				name: title, content: content, idempotencyKey: intents.key(for: intent))
			intents.succeeded(intent)
			if !loops.contains(where: { $0.id == id }) {
				loops.insert(
					LoopSummary(
						id: id, name: title, content: content.isEmpty ? nil : content, status: .pilot),
					at: 0)
				phase = .loaded
			}
			await refresh()
			return id
		} catch {
			notice = L10n.tr("Couldn't create this flow. {{reason}}", ["reason": AutomationError.message(error)])
			return nil
		}
	}

	/// Drops a loop locally after the detail screen deleted it on the server.
	public func didDelete(_ id: String) {
		loops.removeAll { $0.id == id }
		persist()
	}
}
