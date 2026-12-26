import Foundation
import MaskinAPI
import Observation

/// A list API that can also delete a conversation. The HTTP API has no such route yet, so
/// `ConversationsStore.delete` removes the row locally when a source lacks this.
public protocol ConversationDeleting: Sendable {
	func delete(conversationID: String) async throws
}

/// The Team list: conversations, flow rooms, archived rows, per-user unread state, live updates,
/// and creating a conversation. One per workspace; the screen rebuilds it when the workspace
/// changes.
@MainActor
@Observable
public final class ConversationsStore {
	public enum Phase: Equatable, Sendable {
		case idle, loading, loaded
		case failed(String)
	}

	public enum Scope: Sendable { case active, archived }
	/// Narrows the active list on the server (so a filtered list pages correctly).
	public enum Filter: Sendable, CaseIterable { case all, unread, pinned }

	public private(set) var conversations: [ConversationSummary] = []
	/// Archived conversations, for the Archived row at the bottom of Team.
	public private(set) var archivedConversations: [ConversationSummary] = []
	/// More archived pages exist on the server than are loaded in `archivedConversations`.
	public private(set) var archivedHasMore = false
	/// Flow rooms for the FLOWS section; empty with no `FlowRoomsSource`.
	public private(set) var flowRooms: [TeamFlowRoom] = []
	public private(set) var phase: Phase = .idle
	public private(set) var freshness = Freshness()
	public private(set) var hasMore = false
	public private(set) var isLoadingMore = false
	public private(set) var actors: [ChatActor] = []
	/// Threads you are in, newest activity first (the Threads screen and its chip count).
	public private(set) var threads: [ThreadListItem] = []
	/// The last read of the threads failed, so `threads` may be out of date (the Threads for this
	/// chat list says so and offers Try again).
	public private(set) var threadsFailed = false
	@ObservationIgnored private var refreshingThreads = false
	public var threadSections: ThreadListSections { ThreadListSections(threads) }
	/// Unread thread replies per chat, for the line under each chat row.
	public var threadUnreadByChat: [String: Int] { ThreadUnreadLine.byChat(threads) }
	/// Last mutation error (pin/archive/read), surfaced by the screen as a transient notice.
	public var notice: String?
	/// Display > Chats > Archived: the list shows the archived chats instead of the active ones.
	public var showsArchivedList = false
	public var scope: Scope = .active {
		didSet { if scope != oldValue { Task { await refresh() } } }
	}
	/// Narrows the loaded list to conversations an agent takes part in (client-side).
	public var agentFilterID: String?
	/// The Display menu's layout: by person, or one list (the screen remembers the choice).
	public var groupBy: ConversationGroupBy = .person
	public var filter: Filter = .all {
		didSet {
			guard filter != oldValue else { return }
			conversations = []
			Task { await refresh() }
		}
	}

	// MARK: Chat list (attention markers, pills, groups)

	/// The new chat list reads the attention fields with each page (flag chat-list-v2).
	public var readsAttention = false
	/// The pill above the list. All is the default.
	public var listFilter: ChatListFilter = .all
	/// The Group by menu's choice.
	public var listGroupBy: ChatListGroupBy = .date
	/// Chats whose Retry was just tapped, with when. Their red marker stays off until the server
	/// shows the chat without one (the retry started) or the wait runs out, so a list refresh that
	/// was computed before the retry cannot put the dot back. A retry that fails again comes back
	/// through the next refresh with its new reason.
	@ObservationIgnored private var retrying: [String: Date] = [:]
	@ObservationIgnored static let retryGrace: TimeInterval = 20

	/// The caller's Later chats. The default list leaves them out; the Later pill shows these.
	public private(set) var laterConversations: [ConversationSummary] = []

	/// The support chats with people outside the workspace (the External pill): the customer's copy
	/// for a customer, our copy of each customer's chat for us. Our copy is left out by the server
	/// until it holds a message.
	public private(set) var externalConversations: [ConversationSummary] = []
	/// The External pill is selected: the list shows `externalConversations` instead of the chats.
	public var showsExternal = false
	/// The pill is there only when the person has a support chat (or while it is selected).
	public var showsExternalPill: Bool {
		ExternalChatRules.showsPill(rows: externalConversations, selected: showsExternal)
	}
	/// A dot on the pill when a support chat is unread. Never a count.
	public var externalHasUnread: Bool { ExternalChatRules.hasUnread(externalConversations) }

	/// Reload the support chats. Its own read, so the pill is whole whatever the main list leaves
	/// out. A failure keeps what is shown.
	public func refreshExternal() async {
		guard scope == .active else { return }
		var rows: [ConversationSummary] = []
		var offset = 0
		// Support chats are few; a handful of pages is more than any workspace has.
		for _ in 0..<5 {
			guard let page = try? await api.listExternal(limit: pageSize, offset: offset) else { return }
			rows += page.conversations
			offset += page.conversations.count
			if !page.hasMore || page.conversations.isEmpty { break }
		}
		externalConversations = ExternalChatRules.rows(from: rows).filter { !locallyDeleted.contains($0.id) }
	}

	/// The list as the chat list draws it: the pill's chats in the Group by groups.
	public func chatListGroups(currentActorID: String?, now: Date = Date()) -> [ChatListGroup] {
		let source = listFilter == .later ? laterConversations : conversations
		return ChatListLayout.groups(
			ConversationGrouping.filter(source, agentID: agentFilterID), filter: listFilter,
			groupBy: listGroupBy, currentActorID: currentActorID, now: now)
	}

	/// The counts on the pills (every pill but All).
	public var chatListCounts: [ChatListFilter: Int] {
		var counts = ChatListLayout.counts(ConversationGrouping.filter(conversations, agentID: agentFilterID))
		counts[.later] = ConversationGrouping.filter(laterConversations, agentID: agentFilterID).count
		return counts
	}

	/// Reload the Later chats (first page). A failure keeps what is shown.
	public func refreshLater() async {
		guard scope == .active, readsAttention else { return }
		if let page = try? await api.listLater(limit: pageSize, offset: 0) {
			laterConversations = page.conversations.filter { !locallyDeleted.contains($0.id) }.map {
				var row = $0
				row.later = true
				return row
			}
			updateWorkingPoll()
		}
	}

	// MARK: Team display state (spec 7 §6)

	/// The Display menu's choices, persisted per user.
	public var displayOptions: TeamDisplayOptions {
		didSet {
			preferences?.displayOptions = displayOptions
			if !displayOptions.showsFilterChips { chip = .all }
		}
	}
	/// The active filter chip; only meaningful while chips are shown.
	public var chip: TeamFilterChip = .all
	/// Pinned tiles in the order the user dragged them into, persisted per user.
	public private(set) var pinOrder: [String]
	/// Flows pinned on this device (flows have no server-side pin yet).
	public private(set) var pinnedFlowIDs: Set<String>
	/// Conversations where an agent is typing. No API reports this yet; the thread screen may set
	/// it for the conversation it has open.
	public var typingConversationIDs: Set<String> = []
	/// Conversations whose unread messages mention you. No API reports this yet.
	public var mentionConversationIDs: Set<String> = []

	/// Told after every successful reload of the active, unfiltered list (first load, events,
	/// pull-to-refresh). The thread prefetcher hangs off this.
	@ObservationIgnored public var onListLoaded: (@MainActor ([ConversationSummary]) -> Void)?

	@ObservationIgnored private let api: any ConversationsAPI
	@ObservationIgnored private let flowSource: (any FlowRoomsSource)?
	@ObservationIgnored private let events: EventHub?
	@ObservationIgnored private let cache: SnapshotCache?
	@ObservationIgnored private let preferences: TeamPreferences?
	@ObservationIgnored private let pageSize = 30
	@ObservationIgnored private var listener: Task<Void, Never>?
	/// The 15 second re-read that runs while a row says an agent is working. Nil when idle.
	@ObservationIgnored private var workingPoll: Task<Void, Never>?
	/// Test seam: the wait between two working re-reads.
	@ObservationIgnored var workingSleep: @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) }
	@ObservationIgnored private var refreshing = false
	@ObservationIgnored private var refreshQueued = false
	/// Spaces the refetches that chat events cause (chat list and threads list).
	@ObservationIgnored private let chatRefetch: RefreshDebouncer
	/// Spaces the refetches that session and actor events cause (actors list and flow rooms).
	@ObservationIgnored private let peopleRefetch: RefreshDebouncer
	@ObservationIgnored private var loadingArchived = false
	@ObservationIgnored private var generation = 0
	/// Rows deleted here while the API has no delete: hidden from every later page.
	@ObservationIgnored private var locallyDeleted: Set<String> = []

	/// Events refetch each group of lists at most this often.
	static let refetchInterval: Duration = .seconds(5)

	/// A quiet turn sends no conversation event, so a row can keep saying "working" until the
	/// server's 60 second window passes. While any loaded row works, the list asks again at this
	/// pace (the same 15 seconds as the web list); once none does, it stops.
	static let workingRefreshInterval: Duration = .seconds(15)

	public convenience init(
		api: any ConversationsAPI, events: EventHub?, cache: SnapshotCache? = nil,
		flowRooms: (any FlowRoomsSource)? = nil, preferences: TeamPreferences? = nil
	) {
		self.init(
			api: api, events: events, cache: cache, flowRooms: flowRooms, preferences: preferences,
			chatRefetch: RefreshDebouncer(minInterval: Self.refetchInterval),
			peopleRefetch: RefreshDebouncer(minInterval: Self.refetchInterval))
	}

	/// Test seam: the waits between a live event and the refetch it causes.
	init(
		api: any ConversationsAPI, events: EventHub?, cache: SnapshotCache? = nil,
		flowRooms: (any FlowRoomsSource)? = nil, preferences: TeamPreferences? = nil,
		chatRefetch: RefreshDebouncer, peopleRefetch: RefreshDebouncer
	) {
		self.api = api
		self.events = events
		self.chatRefetch = chatRefetch
		self.peopleRefetch = peopleRefetch
		self.cache = cache
		self.flowSource = flowRooms
		self.preferences = preferences
		self.displayOptions = preferences?.displayOptions ?? .default
		self.pinOrder = preferences?.pinOrder ?? []
		self.pinnedFlowIDs = preferences?.pinnedFlowIDs ?? []
		hydrateIfNeeded()
	}

	/// First frame from disk: the unfiltered active list, before any network call.
	func hydrateIfNeeded() {
		guard phase == .idle, conversations.isEmpty, scope == .active, filter == .all,
			let entry = cache?.read(
				ChatCaching.ListSnapshot.self, ChatCaching.listName, version: ChatCaching.version)
		else { return }
		conversations = entry.value.conversations
		phase = .loaded
		freshness.hydrated(from: entry.savedAt)
	}

	private func writeCache() {
		guard scope == .active, filter == .all else { return }
		cache?.write(
			ChatCaching.ListSnapshot(
				conversations: Array(conversations.prefix(ChatCaching.listLimit))),
			ChatCaching.listName, version: ChatCaching.version)
	}

	public var totalUnread: Int { conversations.reduce(0) { $0 + $1.unreadCount } }

	public func groups(query: String = "", now: Date = Date()) -> [ConversationGroup] {
		let filtered = ConversationGrouping.filter(
			ConversationGrouping.filter(conversations, agentID: agentFilterID), query: query)
		if scope == .archived {
			return filtered.isEmpty
				? [] : [ConversationGroup(key: .earlier, label: L10n.tr("Archived"), items: filtered)]
		}
		if !query.trimmingCharacters(in: .whitespaces).isEmpty {
			guard !filtered.isEmpty else { return [] }
			let label =
				filtered.count == 1
				? L10n.tr("1 result") : L10n.tr("{{count}} results", ["count": String(filtered.count)])
			return [ConversationGroup(key: .results, label: label, items: filtered)]
		}
		return ConversationGrouping.group(filtered, now: now)
	}

	/// The flat list as the Team screen draws it: pinned tiles, then day groups. A search or the
	/// archive has no tiles and one flat group, as in `groups`.
	public func sections(query: String = "", now: Date = Date()) -> ConversationListSections {
		let flat = groups(query: query, now: now)
		if scope == .archived || isSearching(query) { return ConversationListSections(pinned: [], groups: flat) }
		return ConversationGrouping.sections(
			ConversationGrouping.filter(conversations, agentID: agentFilterID), now: now)
	}

	/// The person view: pinned tiles, UNREAD, PEOPLE & AGENTS. Nil in the archive and while
	/// searching, which show one flat list (`sections`).
	public func teamSections(query: String = "", currentActorID: String?) -> TeamSections? {
		guard scope == .active, !isSearching(query) else { return nil }
		return ConversationGrouping.teamSections(
			ConversationGrouping.filter(conversations, agentID: agentFilterID),
			currentActorID: currentActorID)
	}

	private func isSearching(_ query: String) -> Bool {
		!query.trimmingCharacters(in: .whitespaces).isEmpty
	}

	/// The Team list for the current options, chip and query (spec 7 §6).
	public func layout(
		query: String = "", currentActorID: String?, expandedSectionIDs: Set<String> = [], now: Date = Date()
	) -> TeamLayout {
		let working = workingAgentIDs
		// A flow works when any of its agents runs; the source may not know run state itself.
		let rooms = flowRooms.map { room in
			var room = room
			room.workingCount = max(room.workingCount, room.loop?.agentIDs.filter(working.contains).count ?? 0)
			return room
		}
		return TeamLayout.build(
			TeamLayout.Input(
				conversations: ConversationGrouping.filter(conversations, agentID: agentFilterID), flowRooms: rooms,
				archived: archivedConversations, options: displayOptions,
				chip: Self.effectiveChip(displayOptions, chip), query: query, currentActorID: currentActorID,
				pinOrder: pinOrder, pinnedFlowIDs: pinnedFlowIDs, expandedSectionIDs: expandedSectionIDs,
				workingAgentIDs: working, mentionedConversationIDs: mentionConversationIDs, now: now))
	}

	/// The Unread filter in Display wins over the chip row; otherwise the chip counts only while the
	/// chips are shown.
	nonisolated static func effectiveChip(_ options: TeamDisplayOptions, _ chip: TeamFilterChip) -> TeamFilterChip {
		if options.unreadOnly { return .unread }
		return options.showsFilterChips ? chip : .all
	}

	/// Agents running right now, from the workspace actor list.
	public var workingAgentIDs: Set<String> {
		Set(actors.filter { $0.participant.kind == .agent && $0.agentState == .running }.map(\.id))
	}

	/// The second line of a conversation's row. `draft` and `tick` come from the screen (the draft
	/// store and the send queue live outside this store).
	public func status(
		for conversation: ConversationSummary, draft: String? = nil, tick: ConversationRowStatus.Tick? = nil,
		displayedTitle: String? = nil, me: String? = nil
	) -> ConversationRowStatus {
		let working = conversation.participants.filter { workingAgentIDs.contains($0.id) }
		return ConversationRowStatus.make(
			conversation: conversation, draft: draft, typing: typingConversationIDs.contains(conversation.id),
			workingAgents: working.count, workingNames: working.map { TeamLayout.firstName($0.name) }, tick: tick, mentionsYou: mentionConversationIDs.contains(conversation.id),
			displayedTitle: displayedTitle, me: me)
	}

	/// The filter menu only lists agents in the current list, so a filter on an agent that is no
	/// longer there (archived away, other scope, left the chats) would leave an empty list with no
	/// way to turn it off. Drop it. Only called once a list has actually loaded: an empty list
	/// mid-reload says nothing about the agent.
	private func reconcileAgentFilter() {
		if let id = agentFilterID, !agentsInList.contains(where: { $0.id == id }) { agentFilterID = nil }
	}

	/// Agents that appear in the loaded conversations, for the filter menu.
	public var agentsInList: [ChatParticipant] {
		var seen: Set<String> = []
		return conversations.flatMap(\.participants).filter { $0.kind == .agent && seen.insert($0.id).inserted }
			.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
	}

	/// Actor ids in order of how recently you talked with them (newest conversation first).
	public var recentCollaboratorIDs: [String] {
		var seen: Set<String> = []
		return conversations.flatMap(\.participants).map(\.id).filter { seen.insert($0).inserted }
	}

	public func conversation(id: String) -> ConversationSummary? {
		conversations.first { $0.id == id } ?? archivedConversations.first { $0.id == id }
			?? laterConversations.first { $0.id == id } ?? externalConversations.first { $0.id == id }
	}

	// MARK: - Loading

	/// Initial load plus the live subscription. Safe to call repeatedly.
	public func start() async {
		hydrateIfNeeded()
		if listener == nil, let events {
			let stream = events.subscribe()
			listener = Task { [weak self] in
				for await signal in stream {
					guard let self else { return }
					switch signal {
					case .reconnected:
						// A list refetched in the last few seconds is current: skip it.
						await self.chatRefetch.runIfStale {
							await self.refresh()
							await self.refreshLater()
							await self.refreshExternal()
							await self.refreshArchived()
							await self.refreshThreads()
						}
						await self.peopleRefetch.runIfStale {
							await self.refreshActors()
							await self.refreshFlowRooms()
						}
					case .event(let event) where event.entityType == .conversation:
						self.scheduleChatRefetch()
					case .event(let event) where event.entityType == .session || event.entityType == .actor:
						// Working state on rows and avatars follows the agents' runs.
						self.schedulePeopleRefetch()
					case .event:
						break
					}
				}
			}
		}
		async let main: Void = refresh()
		async let archived: Void = refreshArchived()
		async let later: Void = refreshLater()
		async let external: Void = refreshExternal()
		async let flows: Void = refreshFlowRooms()
		async let people: Void = refreshActors()
		async let threadRows: Void = refreshThreads()
		_ = await (main, archived, later, external, flows, people, threadRows)
	}

	public func stop() {
		listener?.cancel()
		listener = nil
		workingPoll?.cancel()
		workingPoll = nil
		chatRefetch.cancel()
		peopleRefetch.cancel()
	}

	/// `deinit` may run on any thread, so it only touches the (thread-safe) task handle. A screen
	/// that goes away without calling `stop()` must not leave its event subscription in the hub for
	/// the life of the process.
	deinit {
		listener?.cancel()
	}

	/// A burst of chat events becomes one reload of the chat list and the threads list, at most
	/// once per `refetchInterval`.
	private func scheduleChatRefetch() {
		guard !skipsInBackground() else { return }
		chatRefetch.schedule { [weak self] in
			await self?.refresh()
			await self?.refreshLater()
			await self?.refreshExternal()
			await self?.refreshThreads()
		}
	}

	/// The same for session and actor events: one reload of the actors list and the flow rooms.
	private func schedulePeopleRefetch() {
		guard !skipsInBackground() else { return }
		peopleRefetch.schedule { [weak self] in
			await self?.refreshActors()
			await self?.refreshFlowRooms()
		}
	}

	/// Any loaded row (the main list or Later) that shows an agent working.
	var hasWorkingRow: Bool {
		conversations.contains { !$0.working.isEmpty } || laterConversations.contains { !$0.working.isEmpty }
	}

	/// Starts the working re-read when a row works and none is running. It reloads the main list and
	/// Later every `workingRefreshInterval`, and ends when no row works or the app is in the
	/// background (the skip is noted, so coming back reloads once and restarts it if needed).
	private func updateWorkingPoll() {
		guard workingPoll == nil, hasWorkingRow else { return }
		workingPoll = Task { [weak self] in
			while !Task.isCancelled {
				guard let self, self.hasWorkingRow else { break }
				await self.workingSleep(Self.workingRefreshInterval)
				guard !Task.isCancelled else { return }
				guard self.hasWorkingRow, !self.skipsInBackground() else { break }
				await self.refresh()
				await self.refreshLater()
			}
			if !Task.isCancelled { self?.workingPoll = nil }
		}
	}

	/// No refetch for an event while the app is in the background; the hub asks every store to
	/// reload once when it returns.
	private func skipsInBackground() -> Bool {
		guard let events, !events.isForeground else { return false }
		events.noteSkippedInBackground()
		return true
	}

	/// Reload the first page. Overlapping calls coalesce into one trailing reload so a burst of
	/// events (every message posts one) costs two requests, not N.
	public func refresh() async {
		if refreshing {
			refreshQueued = true
			return
		}
		refreshing = true
		defer { refreshing = false }
		repeat {
			refreshQueued = false
			chatRefetch.noteRan()
			generation += 1
			let mine = generation
			if conversations.isEmpty { phase = .loading }
			do {
				let limit = ServerLimits.refreshLimit(minimum: pageSize, loaded: conversations.count)
				let page = try await fetchPage(
					archived: scope == .archived, pinnedOnly: filter == .pinned, unreadOnly: filter == .unread,
					hideQuiet: hidesQuiet, limit: limit, offset: 0)
				guard mine == generation else { continue }
				// Re-read what's on screen (capped by the server) so paged-in rows survive an event.
				let keptTail = conversations.count > limit
				conversations = ServerLimits.mergeHead(head: page.conversations, previous: conversations)
					.filter { !locallyDeleted.contains($0.id) }
					.map(applyingRetry)
				hasMore = keptTail ? hasMore || page.hasMore : page.hasMore
				phase = .loaded
				if !conversations.isEmpty { Analytics.shared.firstLaunch(.firstContent) }
				reconcileAgentFilter()
				freshness.refreshed(at: cache?.now() ?? Date())
				writeCache()
				if scope == .active, filter == .all { onListLoaded?(conversations) }
				updateWorkingPoll()
			} catch {
				freshness.revalidateFailed()
				if conversations.isEmpty { phase = .failed(Self.message(error)) }
			}
		} while refreshQueued
	}

	/// One page of the list, with the attention fields when the new chat list is on.
	private func fetchPage(
		archived: Bool, pinnedOnly: Bool, unreadOnly: Bool, hideQuiet: Bool, limit: Int, offset: Int
	) async throws -> ConversationPage {
		if readsAttention {
			return try await api.listWithAttention(
				archived: archived, pinnedOnly: pinnedOnly, unreadOnly: unreadOnly, hideQuiet: hideQuiet,
				limit: limit, offset: offset)
		}
		return try await api.list(
			archived: archived, pinnedOnly: pinnedOnly, unreadOnly: unreadOnly, hideQuiet: hideQuiet,
			limit: limit, offset: offset)
	}

	/// Only the default list leaves out empty agent DMs, retired agents and quiet topic chats; the
	/// Unread, Pinned and Archived lists show what they filter on.
	private var hidesQuiet: Bool { scope == .active && filter == .all }

	public func loadMore() async {
		guard hasMore, !isLoadingMore, phase == .loaded else { return }
		isLoadingMore = true
		defer { isLoadingMore = false }
		do {
			let page = try await fetchPage(
				archived: scope == .archived, pinnedOnly: filter == .pinned, unreadOnly: filter == .unread,
				hideQuiet: hidesQuiet, limit: pageSize, offset: conversations.count)
			let known = Set(conversations.map(\.id))
			conversations += page.conversations.filter { !known.contains($0.id) && !locallyDeleted.contains($0.id) }
			hasMore = page.hasMore
		} catch {
			notice = Self.message(error)
		}
	}

	public func loadActors() async {
		guard actors.isEmpty else { return }
		await refreshActors()
	}

	/// Reload the Threads screen's rows. A failure keeps what is shown; the screen is secondary.
	public func refreshThreads() async {
		guard !refreshingThreads else { return }
		refreshingThreads = true
		defer { refreshingThreads = false }
		if let rows = try? await api.threads(limit: 50) {
			threads = rows
			threadsFailed = false
		} else {
			threadsFailed = true
		}
	}

	public func refreshActors() async {
		peopleRefetch.noteRan()
		if let fresh = try? await api.actors() { actors = fresh }
	}

	/// The archived list (first page) for the Archived row. Failure keeps what was shown.
	public func refreshArchived() async {
		guard scope == .active else { return }
		if let page = try? await api.list(archived: true, limit: pageSize, offset: 0) {
			archivedConversations = page.conversations.filter { !locallyDeleted.contains($0.id) }
			archivedHasMore = page.hasMore
		}
	}

	/// Pages in the rest of the archived list so a search covers all of it, not just the first
	/// page. Stops at the end, at `archivedPageCap` pages, or when a page adds nothing new.
	public func loadMoreArchived() async {
		guard scope == .active, archivedHasMore, !loadingArchived else { return }
		loadingArchived = true
		defer { loadingArchived = false }
		for _ in 0..<Self.archivedPageCap {
			guard archivedHasMore,
				let page = try? await api.list(archived: true, limit: pageSize, offset: archivedConversations.count)
			else { return }
			let known = Set(archivedConversations.map(\.id))
			let fresh = page.conversations.filter { !known.contains($0.id) && !locallyDeleted.contains($0.id) }
			archivedConversations += fresh
			archivedHasMore = page.hasMore
			if fresh.isEmpty { return }
		}
	}

	/// How many extra archived pages one search will fetch (30 each).
	static let archivedPageCap = 20

	public func refreshFlowRooms() async {
		guard let flowSource else { return }
		if let rooms = try? await flowSource.flowRooms() { flowRooms = rooms }
	}

	// MARK: - Create

	/// Creates the conversation and puts it at the top of the list. Throws so the sheet can show
	/// the failure and keep the user's input.
	@discardableResult
	public func create(
		title: String, participantIDs: [String], firstMessage: String?,
		firstMessageMetadata: ChatSendMetadata? = nil
	) async throws -> ConversationSummary {
		let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
		let message = firstMessage?.trimmingCharacters(in: .whitespacesAndNewlines)
		let hasMessage = !(message?.isEmpty ?? true) || firstMessageMetadata?.attachments != nil
		let created = try await api.create(
			title: trimmed, participantIDs: participantIDs, initialMessage: hasMessage ? (message ?? "") : nil,
			initialMetadata: hasMessage ? firstMessageMetadata : nil, idempotencyKey: IdempotencyKey.make())
		if scope == .active, !conversations.contains(where: { $0.id == created.id }) {
			conversations.insert(created, at: 0)
		}
		return created
	}

	/// The person's one direct message with `participantID`, created the first time. Throws like
	/// `create`. An archived direct message comes back as it is and is opened by id, so it is only
	/// added to the list when it is already part of it.
	@discardableResult
	public func openDirect(with participantID: String, title: String) async throws -> ConversationSummary {
		let direct = try await api.directChat(
			with: participantID, title: title, idempotencyKey: IdempotencyKey.make())
		if scope == .active, !direct.archived, !conversations.contains(where: { $0.id == direct.id }) {
			conversations.insert(direct, at: 0)
		}
		return direct
	}

	// MARK: - Per-user state (optimistic, rolled back on failure)

	/// Done: the existing archive, reversible from Archived (or Undo in the toast).
	@discardableResult
	public func markDone(_ id: String) async -> Bool { await setArchived(id, true) }

	/// Later hides the chat from All until a new message arrives; the server clears it then, and the
	/// next refresh brings the chat back. The row moves between the default list and the Later list,
	/// and back if the server refuses.
	@discardableResult
	public func setLater(_ id: String, _ later: Bool) async -> Bool {
		let beforeActive = conversations
		let beforeLater = laterConversations
		if later, let index = conversations.firstIndex(where: { $0.id == id }) {
			var row = conversations.remove(at: index)
			row.later = true
			laterConversations.insert(row, at: 0)
		} else if !later, let index = laterConversations.firstIndex(where: { $0.id == id }) {
			var row = laterConversations.remove(at: index)
			row.later = false
			conversations.insert(row, at: 0)
		} else {
			return false
		}
		do {
			try await api.setLater(conversationID: id, later: later)
			return true
		} catch {
			conversations = beforeActive
			laterConversations = beforeLater
			notice = Self.message(error)
			return false
		}
	}

	/// Retry on a stopped chat: the same retry as in the thread. The marker clears at once; if the
	/// retry cannot be asked for, the marker comes back with a notice.
	@discardableResult
	public func retryStopped(_ id: String, now: Date = Date()) async -> Bool {
		guard let before = conversation(id: id), before.canRetry, let messageID = before.retryMessageID
		else { return false }
		retrying[id] = now
		update(id) { $0.stopReason = nil }
		do {
			try await api.retry(conversationID: id, messageID: messageID, agentID: nil)
			return true
		} catch {
			retrying[id] = nil
			update(id) { $0 = before }
			notice = Self.message(error)
			return false
		}
	}

	/// Keeps a just-retried chat's old red marker off while the list catches up.
	private func applyingRetry(_ row: ConversationSummary) -> ConversationSummary {
		guard let since = retrying[row.id] else { return row }
		guard row.stopReason != nil else {
			retrying[row.id] = nil
			return row
		}
		guard Date().timeIntervalSince(since) < Self.retryGrace else {
			retrying[row.id] = nil
			return row
		}
		var row = row
		row.stopReason = nil
		return row
	}

	@discardableResult
	public func setPinned(_ id: String, _ pinned: Bool) async -> Bool {
		let ok = await mutate(id, apply: { $0.pinned = pinned }) {
			try await self.api.updateState(
				conversationID: id, pinned: pinned, archived: nil, lastReadMessageID: nil, markUnread: false)
		}
		// The order follows the server's answer: a refused pin leaves the tiles as they were.
		if ok, pinned, !pinOrder.contains(id) { setPinOrder(pinOrder + [id]) }
		if ok, !pinned { setPinOrder(pinOrder.filter { $0 != id }) }
		return ok
	}

	/// Flows pin on this device only until the API has a pin for them.
	public func setFlowPinned(_ flowID: String, _ pinned: Bool) {
		let key = TeamLayout.flowPinKey(flowID)
		if pinned {
			pinnedFlowIDs.insert(flowID)
			if !pinOrder.contains(key) { setPinOrder(pinOrder + [key]) }
		} else {
			pinnedFlowIDs.remove(flowID)
			setPinOrder(pinOrder.filter { $0 != key })
		}
		preferences?.pinnedFlowIDs = pinnedFlowIDs
	}

	/// Drag reorder of the pinned tiles: moves the tile with `id` to where `target` sits. Tiles
	/// not yet in the order are appended first, so a partial order is always well defined.
	public func movePin(_ id: String, before target: String, tiles: [String]) {
		var order = pinOrder
		for key in tiles where !order.contains(key) { order.append(key) }
		guard let from = order.firstIndex(of: id), let to = order.firstIndex(of: target), from != to else { return }
		order.remove(at: from)
		order.insert(id, at: to)
		setPinOrder(order)
	}

	private func setPinOrder(_ order: [String]) {
		pinOrder = order
		preferences?.pinOrder = order
	}

	/// Moves a conversation between the active and archived lists, and back if the server refuses.
	@discardableResult
	public func setArchived(_ id: String, _ archived: Bool) async -> Bool {
		let beforeActive = conversations
		let beforeArchived = archivedConversations
		if archived, let index = conversations.firstIndex(where: { $0.id == id }) {
			var row = conversations.remove(at: index)
			row.archived = true
			if scope == .active { archivedConversations.insert(row, at: 0) }
		} else if !archived, let index = archivedConversations.firstIndex(where: { $0.id == id }) {
			var row = archivedConversations.remove(at: index)
			row.archived = false
			conversations.insert(row, at: 0)
		} else if archived {
			conversations.removeAll { $0.id == id }
		} else {
			// The archive scope lists archived rows in `conversations`: unarchiving drops the row there.
			conversations.removeAll { $0.id == id }
			archivedConversations.removeAll { $0.id == id }
		}
		reconcileAgentFilter()
		do {
			try await api.updateState(
				conversationID: id, pinned: nil, archived: archived, lastReadMessageID: nil, markUnread: false)
			return true
		} catch {
			conversations = beforeActive
			archivedConversations = beforeArchived
			notice = Self.message(error)
			return false
		}
	}

	/// Drops the row after the reader left the conversation. The server already removed them, so
	/// nothing is asked of it; the row just stays out of every later page.
	public func hideAfterLeaving(_ id: String) {
		conversations.removeAll { $0.id == id }
		archivedConversations.removeAll { $0.id == id }
		locallyDeleted.insert(id)
		setPinOrder(pinOrder.filter { $0 != id })
		reconcileAgentFilter()
	}

	/// Removes the row for good. Sources that can delete are asked to; otherwise the row is hidden
	/// on this device only (API follow-up: `DELETE /api/conversations/{id}`).
	public func delete(_ id: String) async {
		let beforeActive = conversations
		let beforeArchived = archivedConversations
		conversations.removeAll { $0.id == id }
		archivedConversations.removeAll { $0.id == id }
		locallyDeleted.insert(id)
		setPinOrder(pinOrder.filter { $0 != id })
		reconcileAgentFilter()
		guard let deleting = api as? any ConversationDeleting else { return }
		do {
			try await deleting.delete(conversationID: id)
		} catch {
			conversations = beforeActive
			archivedConversations = beforeArchived
			locallyDeleted.remove(id)
			notice = Self.message(error)
		}
	}

	/// Bulk archive/unarchive: one optimistic write per chat, each rolled back on its own failure.
	@discardableResult
	public func setArchived(_ ids: [String], _ archived: Bool) async -> BulkResult {
		var result = BulkResult()
		for id in ids {
			if await setArchived(id, archived) { result.succeeded += 1 } else { result.failed += 1 }
		}
		if let text = result.failureNotice(
			action: archived ? "archive" : "unarchive", past: archived ? "archived" : "unarchived", noun: "chat")
		{
			notice = text
		}
		return result
	}

	/// Bulk pin/unpin, per chat.
	@discardableResult
	public func setPinned(_ ids: [String], _ pinned: Bool) async -> BulkResult {
		var result = BulkResult()
		for id in ids {
			if await setPinned(id, pinned) { result.succeeded += 1 } else { result.failed += 1 }
		}
		if let text = result.failureNotice(
			action: pinned ? "pin" : "unpin", past: pinned ? "pinned" : "unpinned", noun: "chat")
		{
			notice = text
		}
		return result
	}

	/// Bulk mark-as-unread, per chat.
	@discardableResult
	public func markUnread(_ ids: [String]) async -> BulkResult {
		var result = BulkResult()
		for id in ids {
			if await markUnread(id) { result.succeeded += 1 } else { result.failed += 1 }
		}
		if let text = result.failureNotice(action: "mark", past: "marked", noun: "chat") { notice = text }
		return result
	}

	@discardableResult
	public func markUnread(_ id: String) async -> Bool {
		await mutate(id, apply: { $0.unreadCount = max($0.unreadCount, 1) }) {
			try await self.api.updateState(
				conversationID: id, pinned: nil, archived: nil, lastReadMessageID: nil, markUnread: true)
		}
	}

	/// Mark a conversation read up to `messageID`. Local-only when the thread screen already
	/// told the server (`serverAlreadyKnows`).
	public func markRead(_ id: String, upTo messageID: Int? = nil, serverAlreadyKnows: Bool = false) async {
		guard conversation(id: id)?.isUnread == true || messageID != nil else { return }
		if serverAlreadyKnows {
			update(id) { $0.unreadCount = 0 }
			// A list fetch already in flight was computed before this read: its stale unread count
			// would put the badge back, and nothing else would clear it. Discard it and re-read.
			if refreshing {
				generation += 1
				refreshQueued = true
			}
			return
		}
		guard let messageID else { return }
		await mutate(id, apply: { $0.unreadCount = 0 }) {
			try await self.api.updateState(
				conversationID: id, pinned: nil, archived: nil, lastReadMessageID: messageID, markUnread: false)
		}
	}

	/// Mark every listed chat read (the UNREAD card's "Mark all read"): one optimistic write per
	/// chat, each rolled back on its own failure. A chat that is already read is skipped.
	@discardableResult
	public func markRead(_ ids: [String]) async -> BulkResult {
		var result = BulkResult()
		for id in ids where conversation(id: id)?.isUnread == true {
			if await markReadThroughLatest(id) { result.succeeded += 1 } else { result.failed += 1 }
		}
		if let text = result.failureNotice(action: "mark", past: "marked read", noun: "chat") { notice = text }
		return result
	}

	private func markReadThroughLatest(_ id: String) async -> Bool {
		let latest: Int?
		do { latest = try await api.latestMessageID(conversationID: id) } catch { return false }
		guard let latest else { return false }
		return await mutate(id, apply: { $0.unreadCount = 0 }) {
			try await self.api.updateState(
				conversationID: id, pinned: nil, archived: nil, lastReadMessageID: latest, markUnread: false)
		}
	}

	private func update(_ id: String, _ change: (inout ConversationSummary) -> Void) {
		if let index = conversations.firstIndex(where: { $0.id == id }) {
			change(&conversations[index])
		} else if let index = archivedConversations.firstIndex(where: { $0.id == id }) {
			change(&archivedConversations[index])
		} else if let index = laterConversations.firstIndex(where: { $0.id == id }) {
			change(&laterConversations[index])
		}
		// The customer's copy is in the main list and under External: both read the same change.
		if let index = externalConversations.firstIndex(where: { $0.id == id }) {
			change(&externalConversations[index])
		}
	}

	@discardableResult
	private func mutate(
		_ id: String, apply: (inout ConversationSummary) -> Void, request: () async throws -> Void
	) async -> Bool {
		guard let before = conversation(id: id) else { return false }
		update(id, apply)
		do {
			try await request()
			return true
		} catch {
			update(id) { $0 = before }
			notice = Self.message(error)
			return false
		}
	}

	static func message(_ error: Error) -> String {
		(error as? ChatsError)?.message ?? error.localizedDescription
	}
}
