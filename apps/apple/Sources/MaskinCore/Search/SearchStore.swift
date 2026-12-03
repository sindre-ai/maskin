import Foundation
import Observation

/// Debounced, cancellable workspace search. Chats, flows, agents and items come from the server
/// search (`GET /api/search`) in the server's own order, the same as the web; files are searched by
/// name apart and listed last. Nothing is filtered or re-ranked on the phone.
@MainActor
@Observable
public final class SearchStore {
	public enum Phase: Equatable, Sendable {
		/// No query yet: the recents screen.
		case idle
		case searching
		case results
		/// The only failure that matters: nothing could be searched at all.
		case failed(String)
	}

	/// Rows asked of the server search, its own default and cap.
	public static let resultLimit = 150
	/// Rows asked of the files search.
	public static let fileLimit = 25

	public private(set) var query = ""
	/// The groups chosen with the chips; empty means every group. Several can be on at once.
	public var scopes: Set<SearchScope> = [] {
		didSet { if scopes != oldValue, scopes != [.objects] { objectType = nil } }
	}
	/// The single chosen group, or `.all` when none or several are on.
	public var scope: SearchScope {
		get { scopes.count == 1 ? (scopes.first ?? .all) : .all }
		set { scopes = newValue == .all ? [] : [newValue] }
	}
	/// The type sub-chip under Objects; nil means every type.
	public var objectType: String?
	/// The Filters sheet's Status, Updated and Sort. They go to the server search, so changing one
	/// searches again.
	public var filters = SearchFilters() {
		didSet { if filters != oldValue { restart() } }
	}
	/// How many rows each status holds for the words, from the server; empty until it answers.
	public private(set) var statusCounts: [SearchStatus: Int] = [:]
	public private(set) var phase: Phase = .idle
	public private(set) var allResults: [SearchResult] = []
	public private(set) var recents: [String] = []
	/// Some sources failed while others answered, so counts may be understated.
	public private(set) var isPartial = false
	public private(set) var isOffline = false
	/// People and agents picked with @. Only chats that contain every one of them are listed.
	public private(set) var participants: [SearchPerson] = []
	/// Everyone the @ menu can offer; empty until the first "@" is typed.
	public private(set) var people: [SearchPerson] = []

	@ObservationIgnored private let remote: any SearchRemote
	@ObservationIgnored private let opens: (any SearchOpensRemote)?
	@ObservationIgnored private let recentsStore: SearchRecents
	@ObservationIgnored private let workspaceId: @MainActor () -> String?
	@ObservationIgnored private let debounce: Duration
	@ObservationIgnored private var generation = 0
	@ObservationIgnored private var task: Task<Void, Never>?
	@ObservationIgnored private var peopleTask: Task<Void, Never>?
	@ObservationIgnored private let currentActorId: @MainActor () -> String?
	/// When, and for which workspace, the people list was filled.
	@ObservationIgnored private var cacheStamp: (workspace: String?, at: Date)?
	@ObservationIgnored private let directoryTTL: TimeInterval
	@ObservationIgnored private let now: @MainActor () -> Date

	public init(
		remote: any SearchRemote, recents: SearchRecents = SearchRecents(),
		workspaceId: @escaping @MainActor () -> String?, debounce: Duration = .milliseconds(300),
		directoryTTL: TimeInterval = 60, now: @escaping @MainActor () -> Date = { Date() },
		currentActorId: @escaping @MainActor () -> String? = { nil },
		opens: (any SearchOpensRemote)? = nil
	) {
		self.opens = opens
		self.currentActorId = currentActorId
		self.directoryTTL = directoryTTL
		self.now = now
		self.remote = remote
		self.recentsStore = recents
		self.workspaceId = workspaceId
		self.debounce = debounce
		reloadRecents()
	}

	// MARK: Derived

	/// Results in the chosen scope, grouped in display order. Inside a group the server's order is kept.
	public var sections: [SearchSection] {
		SearchGroup.displayOrder.compactMap { group in
			let rows = allResults.filter { $0.group == group && inScope($0) }
			return rows.isEmpty ? nil : SearchSection(group: group, results: rows)
		}
	}

	/// The sub-chips under Objects: the types the current results contain.
	public var objectTypes: [String] { SearchScope.objectTypes(in: allResults) }

	/// The results in the chosen scope, in the server's order across groups (files last).
	public var rows: [SearchResult] {
		allResults.filter(inScope)
	}

	public var visibleCount: Int { rows.count }

	/// The filters shown as pills in the search field: groups, one item type, then people.
	public var tokens: [SearchToken] {
		let groups: [SearchToken] = SearchScope.chips.filter { scopes.contains($0) }.map { (scope: SearchScope) -> SearchToken in
			if scope == .objects, let type = objectType { return .itemType(type) }
			return .scope(scope)
		}
		return groups + participants.map(SearchToken.person)
	}

	/// What the Filters button counts: groups, statuses, the time window and the order.
	public var activeFilterCount: Int { scopes.count + filters.activeCount }

	/// Anything narrowing the results: a group, a status, a time window, an order or a person.
	public var hasActiveFilters: Bool { activeFilterCount > 0 || !participants.isEmpty }

	/// The @ menu for the text typed so far: types and people. Nil when no "@word" is being typed.
	public var atMenu: SearchAtMenu? {
		let others = people.filter { $0.id != currentActorId() }
		return SearchAtMenu.make(
			for: query, people: others, excluding: participants, scopes: scopes, objectType: objectType)
	}

	/// The people the @ menu offers for the text typed so far. Empty when the "@" matches nobody,
	/// in which case it is searched as plain text.
	public var mentionSuggestions: [SearchPerson] {
		let others = people.filter { $0.id != currentActorId() }
		return SearchMention.suggestions(for: query, in: others, excluding: participants)
	}

	private func inScope(_ result: SearchResult) -> Bool {
		scopes.isEmpty || scopes.contains { $0.includes(result, objectType: objectType) }
	}

	/// A chip was tapped: All clears the choice; a group is added or taken off.
	public func toggle(_ scope: SearchScope) {
		if scope == .all {
			scopes = []
		} else if scopes.contains(scope) {
			scopes.remove(scope)
		} else {
			scopes.insert(scope)
		}
	}

	public func count(in scope: SearchScope) -> Int {
		allResults.filter { scope.includes($0) }.count
	}

	// MARK: Input

	/// Called on every keystroke. Cancels the previous request, waits out the debounce, then
	/// searches. A response from a superseded query is discarded.
	public func setQuery(_ text: String) {
		let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
		guard trimmed != query else { return }
		query = trimmed
		if trimmed.contains("@") { loadPeopleIfNeeded() }
		restart()
	}

	/// An @ suggestion was tapped: it becomes a pill and its "@word" leaves the text.
	public func pick(_ person: SearchPerson) {
		guard participants.count < SearchMention.maxPicked,
			!participants.contains(where: { $0.id == person.id })
		else { return }
		query = SearchMention.removingFragment(from: query)
		participants.append(person)
		restart()
	}

	/// An @ type was tapped: it becomes a pill and its "@word" leaves the text. One item type at a
	/// time; picking one narrows to Items.
	public func pick(_ option: SearchAtOption) {
		query = SearchMention.removingFragment(from: query)
		switch option.pick {
		case .scope(let scope): scopes.insert(scope)
		case .itemType(let type):
			scopes = [.objects]
			objectType = type
		}
		restart()
	}

	/// A pill was removed (its x, or Backspace in an empty field).
	public func remove(_ token: SearchToken) {
		switch token {
		case .scope(let scope): scopes.remove(scope)
		case .itemType:
			scopes.remove(.objects)
			objectType = nil
		case .person(let person): removeParticipant(person)
		}
		restart()
	}

	/// The field's pills changed: take away whichever are gone. A pill is never added from here.
	public func setTokens(_ new: [SearchToken]) {
		let kept = Set(new.map(\.id))
		for token in tokens where !kept.contains(token.id) { remove(token) }
	}

	/// The sheet's Reset: group, status, time window and order back to their defaults. People and
	/// words stay.
	public func resetFilters() {
		scopes = []
		objectType = nil
		filters = SearchFilters()
	}

	/// Clear filters: everything above, and the people too.
	public func clearFilters() {
		participants = []
		resetFilters()
		restart()
	}

	public func removeParticipant(_ person: SearchPerson) {
		guard participants.contains(where: { $0.id == person.id }) else { return }
		participants.removeAll { $0.id == person.id }
		restart()
	}

	/// Starts a debounced search for the current text and pills, or goes back to the recents
	/// screen when there is neither.
	private func restart() {
		generation += 1
		task?.cancel()
		guard !query.isEmpty || !participants.isEmpty || !scopes.isEmpty else {
			allResults = []
			statusCounts = [:]
			isPartial = false
			phase = .idle
			task = nil
			return
		}
		phase = .searching
		let mine = generation
		let text = query
		task = Task { [weak self, debounce] in
			do { try await Task.sleep(for: debounce) } catch { return }
			await self?.run(text, generation: mine)
		}
	}

	private func loadPeopleIfNeeded() {
		guard peopleTask == nil else { return }
		let remote = self.remote
		let startWorkspace = workspaceId()
		peopleTask = Task { [weak self] in
			let loaded = try? await remote.people()
			guard let self, !Task.isCancelled, startWorkspace == self.workspaceId() else { return }
			if let loaded {
				self.people = loaded
				self.cacheStamp = (startWorkspace, self.now())
			} else {
				self.peopleTask = nil
			}
		}
	}

	/// Waits for the in-flight debounced search (tests and pull-to-refresh).
	public func settle() async {
		await task?.value
	}

	/// Search key pressed: remember the query and skip any remaining debounce.
	public func commit() async {
		guard !query.isEmpty else { return }
		remember(query)
		task?.cancel()
		generation += 1
		phase = .searching
		await run(query, generation: generation)
	}

	/// A result was opened: its query is worth remembering.
	public func didOpen(_ result: SearchResult) {
		remember(query)
		let shown = rows
		Analytics.shared.searchResultOpened(
			entityId: result.entityId, entityType: result.kind.rawValue, resultGroup: result.group.analyticsKey,
			position: (shown.firstIndex { $0.id == result.id }).map { $0 + 1 } ?? 0, resultCount: shown.count,
			hasQuery: !query.isEmpty)
		// Only a result of a typed search counts, never a tap from the recents screen.
		guard !query.isEmpty, let opens else { return }
		Task { await opens.recordOpen(entityId: result.entityId) }
	}

	public func retry() async {
		guard !query.isEmpty || !participants.isEmpty || !scopes.isEmpty else { return }
		generation += 1
		task?.cancel()
		phase = .searching
		await run(query, generation: generation)
	}

	// MARK: Changes from a row menu

	/// Takes a result out of the list. For a chat that was archived or deleted from its menu; the
	/// server no longer returns it, so it stays gone when the words change.
	public func remove(_ result: SearchResult) {
		allResults.removeAll { $0.id == result.id }
	}

	/// Shows an object's new status on its row, after its status changed from the row menu.
	public func setStatus(_ status: String, ofObject id: String) {
		let subtitle = status.replacingOccurrences(of: "_", with: " ")
		for index in allResults.indices where allResults[index].kind == .object && allResults[index].entityId == id {
			allResults[index].subtitle = subtitle
		}
	}

	// MARK: Recents

	public func reloadRecents() {
		guard let workspace = workspaceId() else { recents = []; return }
		recents = recentsStore.load(workspaceId: workspace)
	}

	public func clearRecents() {
		guard let workspace = workspaceId() else { return }
		recentsStore.clear(workspaceId: workspace)
		recents = []
	}

	public func removeRecent(_ text: String) {
		guard let workspace = workspaceId() else { return }
		recents = recentsStore.remove(text, workspaceId: workspace)
	}

	private func remember(_ text: String) {
		guard let workspace = workspaceId() else { return }
		recents = recentsStore.push(text, workspaceId: workspace)
	}

	/// Drops the people list the @ menu offers (workspace switch).
	public func invalidateDirectories() {
		cacheStamp = nil
		peopleTask?.cancel()
		peopleTask = nil
		people = []
	}

	/// Drops the people list when it belongs to another workspace or is older than the TTL.
	/// Called before every search and when the screen appears.
	public func expireStaleDirectories() {
		guard let stamp = cacheStamp else { return }
		if stamp.workspace != workspaceId() || now().timeIntervalSince(stamp.at) >= directoryTTL {
			invalidateDirectories()
		}
	}

	// MARK: Searching

	private func run(_ text: String, generation mine: Int) async {
		let remote = self.remote
		let limit = Self.resultLimit
		let fileLimit = Self.fileLimit
		expireStaleDirectories()
		let startWorkspace = workspaceId()
		let picked = participants.map(\.id)
		let filters = self.filters
		// With people picked only chats can match, and files have no status, so files are not asked
		// then either.
		let skipFiles = !picked.isEmpty || !filters.statuses.isEmpty

		async let server = Self.attempt { () async throws -> SearchAnswer in
			try await remote.search(query: text, participants: picked, filters: filters, limit: limit)
		}
		async let files = Self.attempt { () async throws -> [SearchResult] in
			if skipFiles { return [] }
			return try await remote.searchFiles(query: text, limit: fileLimit)
		}
		let (s, f) = await (server, files)
		// A newer query (or a cancel) started while this one was in flight.
		guard mine == generation, !Task.isCancelled else { return }
		// The workspace changed while this was in flight: these rows belong to the old one.
		guard startWorkspace == workspaceId() else {
			invalidateDirectories()
			await run(text, generation: mine)
			return
		}

		let errors = [s.failureValue, skipFiles ? nil : f.failureValue].compactMap { $0 }
		if case .failure(let first) = s, skipFiles || f.failureValue != nil {
			allResults = []
			isOffline = first.isOffline
			isPartial = false
			phase = .failed(first.message)
			return
		}
		isOffline = false
		isPartial = !errors.isEmpty
		var merged: [SearchResult] = []
		if case .success(let answer) = s {
			merged += answer.results
			if answer.isPartial { isPartial = true }
			statusCounts = answer.statusCounts ?? [:]
		}
		if !skipFiles, case .success(let list) = f { merged += filters.applying(toFiles: list, now: now()) }
		allResults = merged
		phase = .results
	}

	private nonisolated static func attempt<T: Sendable>(
		_ work: @Sendable () async throws -> T
	) async -> Result<T, SearchError> {
		do { return .success(try await work()) } catch {
			return .failure((error as? SearchError) ?? RemoteFailure.searchError(error))
		}
	}
}

private extension Result {
	var failureValue: Failure? {
		if case .failure(let error) = self { return error }
		return nil
	}
}
