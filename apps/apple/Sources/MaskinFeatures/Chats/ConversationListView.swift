import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The Team list (spec 7 §6): pinned tiles, then UNREAD · FLOWS · PEOPLE (or time groups, or one
/// ALL card), each row with swipe actions and a long-press menu, the Archived row at the bottom,
/// and the empty states. Search and the filter chips narrow every section live. Selection mode
/// (Select in the row menu) turns rows into checkboxes with bulk actions in the bar. The list is
/// the sidebar column on iPad and Mac, the whole tab on iPhone.
struct ConversationListView: View {
	@Bindable var store: ConversationsStore
	@Binding var selection: String?
	@Binding var search: String
	let currentActorID: String?
	var isLive = true
	/// A fixed clock for snapshots; the wall clock otherwise.
	var now: Date?
	/// The state of your latest message in a conversation, from the send queue.
	var sendTick: @MainActor (ConversationSummary) -> ConversationRowStatus.Tick? = { _ in nil }
	/// Unsent text per conversation, for "Draft: …".
	var draft: @MainActor (String) -> String? = { ChatDraftStore.draft(for: $0) }
	/// New conversation, optionally with someone already in the To field.
	let onNewChat: (ChatParticipant?) -> Void
	var onSearchEverywhere: (String) -> Void = { _ in }
	/// A pill (Show, Team, With) is in the search field.
	var hasSearchPills = false
	/// Clears every pill; the empty block offers it.
	var onClearSearchPills: () -> Void = {}
	/// A suggested first message from the empty state, sent to the Chief of Staff.
	var onSuggestion: (String) -> Void = { _ in }
	/// Opens the Threads screen; nil hides its chip (previews and snapshots).
	var onThreads: (() -> Void)?
	/// Opens the workspace-wide Agents screen; nil hides its row (previews and snapshots).
	var onAgents: (() -> Void)?
	/// The list search's server side. Nil keeps the on-screen filter (previews and snapshots).
	var chatSearch: ChatListSearchModel?
	/// Where the filter chips sit; the bottom placements draw them outside this list.
	var pillPlacement: TeamPillPlacement = .top
	/// The shell's bottom pill, told how many are unread and when row selection is running.
	var pill: TeamPillModel?
	/// The new chat list (flag chat-list-v2): three-line rows with attention markers, day groups,
	/// filter pills, and Done, Later and Retry actions. Off keeps the list as it was.
	var chatListV2 = false

	@State private var picking = SelectionModel()
	@State private var undoOffer: UndoOffer?
	@State private var expandedPeople: Set<String> = []
	@State private var expandedSections: Set<String> = []
	/// "Show all pinned" was tapped: the Pinned section lists every pinned chat, not the first four.
	@State private var pinnedExpanded = false
	@State private var menuTarget: TeamRowMenuTarget?
	@State private var deleteTarget: DeleteTarget?

	private struct DeleteTarget: Identifiable {
		var id: String
		var title: String
		var conversationIDs: [String]
	}

	var body: some View {
		let now = now ?? Date()
		let layout = store.layout(
			query: search, currentActorID: currentActorID, expandedSectionIDs: expandedSections, now: now)
		let allIDs = layout.conversationIDs
		let v2Groups = chatListV2 ? store.chatListGroups(currentActorID: currentActorID, now: now) : []
		// While selecting, a tap toggles the row instead of opening it.
		let rowSelection = Binding<String?>(
			get: { picking.isActive ? nil : selection },
			set: { id in
				if picking.isActive {
					if let id, !id.hasPrefix(TeamLayout.flowPinKey("")) { picking.toggle(id) }
				} else {
					selection = id
					if chatListV2 {
						trackOpenedV2(id, groups: v2Groups)
					} else {
						trackOpened(id, layout: layout)
					}
				}
			})
		List(selection: rowSelection) {
			if !isLive {
				OfflineBanner(message: "Live updates paused. Reconnecting…").plainRow()
			}
			if let serverSearch, isSearching {
				searchResults(serverSearch)
			} else if store.showsArchivedList {
				archivedSection
			} else {
				// The External pill sits above the list on the new layout and the old one.
				if store.showsExternalPill {
					ExternalPill(
						selected: store.showsExternal, hasUnread: store.externalHasUnread,
						action: { store.showsExternal.toggle() }
					)
					.plainRow(insets: EdgeInsets(top: 0, leading: 0, bottom: MaskinSpace.s4, trailing: 0))
				}
				if store.showsExternal {
					externalContent(now: now)
				} else if chatListV2 {
					v2Content(groups: v2Groups, now: now)
				} else {
					activeContent(layout: layout, now: now)
				}
			}
		}
		#if os(iOS)
		// v3: edge-to-edge rows with hairlines on the page, not cards in an inset group.
		.listStyle(.plain)
		#else
		.listStyle(.inset)
		#endif
		.scrollContentBackground(.hidden)
		// 16 pt of air between the title and the first group.
		.contentMargins(.top, MaskinSpace.s9, for: .scrollContent)
		// Groups sit close: the plain list's header minimum and section gap are what made them drift apart.
		.environment(\.defaultMinListHeaderHeight, MaskinSpace.s1)
		#if os(iOS)
		.listSectionSpacing(.compact)
		#endif
		.ambientBackground()
		// v3 has no search field on Chats: Search is its own tab. `teamSearch` stays for callers that want it.
		// A search looks through every archived chat, so the pages past the first are fetched.
		.task(id: !search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) {
			if !search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { await store.loadMoreArchived() }
		}
		// Words in the search go to the server, which looks through every chat: titles, people and
		// message text, archived ones included. The answer replaces the list while words are typed.
		.task(id: search) { await chatSearch?.update(search) }
		// One event per search that has settled, with how many chats it found: the server's hits
		// when they replace the list, else the chats the on-screen filter shows.
		.task(id: "\(search.trimmingCharacters(in: .whitespacesAndNewlines))|\(serverSearch?.phase == .loaded)") {
			let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
			guard !query.isEmpty, (try? await Task.sleep(for: .seconds(1))) != nil else { return }
			if let serverSearch {
				guard serverSearch.phase == .loaded else { return }
				Analytics.shared.chatListSearchUsed(resultCount: serverSearch.hits.count, operators: searchOperators(query))
				return
			}
			// Read again after the wait, so pages that arrived meanwhile are counted.
			let settled = store.layout(
				query: query, currentActorID: currentActorID, expandedSectionIDs: expandedSections, now: Date())
			Analytics.shared.chatListSearchUsed(resultCount: settled.shownChatCount, operators: searchOperators(query))
		}
		.task(id: store.showsArchivedList) {
			if store.showsArchivedList {
				await store.refreshArchived()
				await store.loadMoreArchived()
			}
		}
		.overlay { overlay }
		.animation(.snappy, value: picking.isActive)
		.onChange(of: allIDs) { picking.prune(toVisible: allIDs) }
		.selectionToolbar(picking, allIDs: allIDs, noun: "chat") { bulkActions(allIDs: allIDs) }
		.undoToast($undoOffer)
		.safeAreaInset(edge: .bottom, spacing: MaskinSpace.s4) {
			if !chatListV2, pillPlacement == .floating, store.displayOptions.showsFilterChips, !picking.isActive {
				TeamFloatingPill(
					chip: $store.chip, unreadCount: layout.unreadCount,
					threadsUnread: store.threadSections.unreadCount, onThreads: onThreads)
			}
		}
		.onChange(of: layout.unreadCount, initial: true) { _, count in pill?.unreadCount = count }
		.onChange(of: picking.isActive, initial: true) { _, active in pill?.isSelecting = active }
		.teamRowMenu($menuTarget)
		.confirmationDialog(
			deleteTarget.map { $0.conversationIDs.count > 1 ? "Delete \($0.conversationIDs.count) conversations with \($0.title)?" : "Delete this conversation?" } ?? "",
			isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
			titleVisibility: .visible, presenting: deleteTarget
		) { target in
			Button("Delete", role: .destructive) {
				MaskinHaptics.play(.warning)
				Task { for id in target.conversationIDs { await store.delete(id) } }
			}
		} message: { _ in
			Text("It disappears from your chats. This can't be undone.")
		}
	}

	// MARK: Search

	private var isSearching: Bool { !search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

	/// The list search model when it can ask the server; nil keeps the on-screen filter.
	private var serverSearch: ChatListSearchModel? { chatSearch.flatMap { $0.isAvailable ? $0 : nil } }

	/// The server's hits for the typed words. A hit the default list leaves out (archived, or quiet
	/// for a long while) is marked Archived; tapping any hit opens it, loaded or not.
	@ViewBuilder
	private func searchResults(_ model: ChatListSearchModel) -> some View {
		let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
		let loaded = Dictionary(store.conversations.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
		let oldest = store.conversations.compactMap { $0.lastMessageAt ?? $0.createdAt }.min()
		let hasMore = store.hasMore || store.phase != .loaded
		if model.phase == .failed, model.hits.isEmpty {
			Text("Couldn't search chats. Check your connection and try again.")
				.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
				.plainRow(insets: EdgeInsets(top: MaskinSpace.s9, leading: MaskinSpace.s9, bottom: MaskinSpace.s4, trailing: MaskinSpace.s9))
		} else if model.phase == .loaded, model.hits.isEmpty {
			if chatListV2 {
				ListSearchEmpty(
					kind: .chats, words: ChatListSearchQuery.words(in: query),
					hasPills: hasSearchPills, onClear: onClearSearchPills,
					onSearchEverything: { onSearchEverywhere(query) }
				).plainRow()
			} else {
				EmptyState(
					symbol: "magnifyingglass", title: "No chats found",
					message: "No chat has that in its title, its people or its messages.")
					.plainRow()
			}
		} else {
			if chatListV2 {
				ListSearchCountLine(kind: .chats, shown: model.hits.count, total: max(store.conversations.count, model.hits.count), narrowed: true)
					.plainRow(insets: EdgeInsets(top: MaskinSpace.s3, leading: MaskinSpace.s9, bottom: MaskinSpace.s3, trailing: MaskinSpace.s9))
			}
			Section {
				ForEach(model.hits) { hit in
					ChatSearchRow(
						hit: hit, query: query,
						participants: loaded[hit.id].map { $0.others(excluding: currentActorID) } ?? [],
						isArchived: ChatSearchRules.isArchived(
							hit, loadedIDs: Set(loaded.keys), hasMore: hasMore, oldestActivity: oldest))
						.tag(hit.id)
						.rowChrome()
				}
			}
			.opacity(model.phase == .loading ? 0.6 : 1)
			if chatListV2 {
				ListSearchHandoffRow(words: query) { onSearchEverywhere(query) }
					.plainRow(insets: EdgeInsets(top: MaskinSpace.s3, leading: MaskinSpace.s9, bottom: MaskinSpace.s3, trailing: MaskinSpace.s9))
			}
		}
	}

	// MARK: Rows

	@ViewBuilder
	private func rowView(_ row: TeamLayout.Row, now: Date, pinned: [String]? = nil) -> some View {
		let rowActions = pinned.map { actions(for: row, among: $0) } ?? actions(for: row)
		let isOpen = expandedPeople.contains(row.id)
		let base = HStack(spacing: MaskinSpace.s5) {
			if picking.isActive, let id = selectionID(of: row) {
				SelectionCheckbox(isPicked: picking.contains(id))
					.transition(.move(edge: .leading).combined(with: .opacity))
			}
			TeamRow(
				row: row, status: status(for: row), currentActorID: currentActorID, now: now,
				workingAgentIDs: store.workingAgentIDs, expanded: isOpen,
				onToggleExpanded: {
					withAnimation(MaskinMotion.standard) {
						if isOpen { expandedPeople.remove(row.id) } else { expandedPeople.insert(row.id) }
					}
				})
		}
		.selectionRowAccessibility(isActive: picking.isActive, isPicked: selectionID(of: row).map(picking.contains) ?? false)
		.rowChrome()
		.teamRowActions(rowActions, enabled: !picking.isActive)
		.pinReorder(id: row.id, enabled: pinned != nil && !picking.isActive) { dragged, target in
			store.movePin(dragged, before: target, tiles: pinned ?? [])
		}
		.onAppear { loadMoreIfLast(row) }
		switch row.kind {
		case .conversation(let c):
			base.tag(c.id)
		case .person(let p):
			// Tapping a person opens their latest conversation; the chevron expands the rest.
			base.tag(p.latest.id)
			if isOpen {
				ForEach(p.conversations) { conversation in
					TeamConversationRow(
						conversation: conversation, currentActorID: currentActorID, now: now, draft: draft(conversation.id))
						.tag(conversation.id)
						.rowChrome()
						.teamRowActions(actions(for: conversation), enabled: !picking.isActive)
				}
				Button { onNewChat(p.participants.first) } label: {
					Label("New conversation", systemImage: "plus")
						.maskinText(.subhead).fontWeight(.semibold)
						.foregroundStyle(MaskinColor.sigInk)
						.padding(.leading, ConversationRow.clusterWidth + MaskinSpace.s8)
						.frame(maxWidth: .infinity, alignment: .leading)
						.contentShape(Rectangle())
				}
				.buttonStyle(.maskinPressed)
				.rowChrome()
			}
		case .flow(let f):
			// Selecting a flow row shows the flow in the detail column (`flow:<id>`).
			base.tag(f.pinKey)
		}
	}

	/// A person's tap opened a chat from the list. Flow rows are not chats and send nothing.
	private func trackOpened(_ id: String?, layout: TeamLayout) {
		guard let id, !id.hasPrefix(TeamLayout.flowPinKey("")) else { return }
		let searching = isSearching
		// A hit of the server search sits among the hits, not in the grouped list.
		let place =
			searching && serverSearch != nil
			? ChatListTracking.searchPlace(of: id, among: serverSearch?.hits ?? [])
			: layout.chatListPlace(of: id, searching: searching)
		guard let place else { return }
		Analytics.shared.chatOpenedFromList(place)
	}

	// MARK: External (support chats)

	/// The support chats under the External pill, newest first. Our copy only shows once it holds a
	/// message, and a customer message never pushes, so the pill's dot is how our side learns of one.
	@ViewBuilder
	private func externalContent(now: Date) -> some View {
		let rows = store.externalConversations.sorted {
			($0.activityDate ?? .distantPast) > ($1.activityDate ?? .distantPast)
		}
		ForEach(rows) { c in
			ChatListRowV2(conversation: c, currentActorID: currentActorID, now: now)
				.rowChrome()
				.tag(c.id)
		}
		if rows.isEmpty, store.phase == .loaded {
			EmptyState(symbol: "tray", title: ExternalChatCopy.empty).plainRow()
		}
	}

	// MARK: New chat list (flag chat-list-v2)

	/// The pills, then the groups with one row per chat. Done, Later and Retry are swipe actions and
	/// sit in the row's menu too, so every action has a way in without a swipe.
	@ViewBuilder
	private func v2Content(groups: [ChatListGroup], now: Date) -> some View {
		ChatListPills(filter: $store.listFilter, counts: store.chatListCounts)
			.plainRow(insets: EdgeInsets(top: 0, leading: 0, bottom: MaskinSpace.s4, trailing: 0))
		// Threads has no pill in the new list, so its row stays at the top while there are threads.
		if let onThreads, !store.threads.isEmpty {
			ThreadsEntryRow(unread: store.threadSections.unreadCount, onOpen: onThreads)
				.plainRow(insets: EdgeInsets(top: 0, leading: MaskinSpace.s9, bottom: MaskinSpace.s4, trailing: MaskinSpace.s9))
		}
		// One entry to the workspace's agents in the Chats area, none inside a chat.
		if let onAgents {
			AgentsEntryRow(onOpen: onAgents)
				.plainRow(insets: EdgeInsets(top: 0, leading: MaskinSpace.s9, bottom: MaskinSpace.s4, trailing: MaskinSpace.s9))
		}
		if store.phase != .loaded, store.conversations.isEmpty {
			ChatListSkeleton().plainRow()
		}
		let pinnedCut = ChatListLayout.collapsingPinned(groups, expanded: pinnedExpanded)
		ForEach(pinnedCut.groups) { group in
			Section {
				ForEach(group.items) { c in
					v2Row(c, isLast: c.id == groups.last?.items.last?.id, now: now)
				}
				if group.section == .pinned, pinnedCut.hidden > 0 {
					pinnedToggle(label: "Show all pinned", detail: "\(pinnedCut.hidden) more", symbol: "chevron.down")
				} else if group.section == .pinned, pinnedExpanded, group.items.count > ChatListLayout.pinnedLimit {
					pinnedToggle(label: "Show fewer pinned", detail: nil, symbol: "chevron.up")
				}
			} header: {
				if !group.label.isEmpty { ChatListGroupHeader(label: group.label) }
			}
		}
		if groups.isEmpty, store.phase == .loaded {
			EmptyState(symbol: "tray", title: store.listFilter.emptyText).plainRow()
		}
	}

	/// The row at the end of a long Pinned section: opens it to every pinned chat, or folds it back.
	private func pinnedToggle(label: String, detail: String?, symbol: String) -> some View {
		Button {
			withAnimation(MaskinMotion.standard) { pinnedExpanded.toggle() }
		} label: {
			HStack(spacing: MaskinSpace.s4) {
				Text(label)
					.font(MaskinTypeface.sans(MaskinFontSize.t15, weight: .semibold, relativeTo: .subheadline))
					.foregroundStyle(MaskinColor.ink)
				if let detail {
					Text(detail)
						.font(MaskinTypeface.sans(MaskinFontSize.t13, relativeTo: .footnote))
						.foregroundStyle(MaskinColor.ink4)
				}
				Spacer(minLength: 0)
				Image(systemName: symbol)
					.maskinSymbol(MaskinFontSize.t13, weight: .semibold)
					.foregroundStyle(MaskinColor.ink5)
					.accessibilityHidden(true)
			}
			.frame(minHeight: MaskinSpace.touchMin)
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.plainRow(insets: EdgeInsets(top: 0, leading: MaskinSpace.s9, bottom: 0, trailing: MaskinSpace.s9))
	}

	private func v2Row(_ c: ConversationSummary, isLast: Bool, now: Date) -> some View {
		ChatListRowV2(
			conversation: c, currentActorID: currentActorID, now: now,
			threadUnread: store.threadUnreadByChat[c.id] ?? 0)
			.rowChrome()
			.tag(c.id)
			// Swipe right: Retry on a chat that stopped.
			.swipeActions(edge: .leading, allowsFullSwipe: false) {
				if c.stopReason != nil {
					Button { retryStopped(c, via: .swipe) } label: {
						Label(ChatListCopy.retry, systemImage: "arrow.clockwise")
					}
					.tint(MaskinSurface.inverse)
				}
			}
			// Swipe left: Later, Pin, Read or Unread, Archive (Archive is the one at the edge).
			.swipeActions(edge: .trailing, allowsFullSwipe: false) {
				Button { markDone(c, via: .swipe) } label: { Label("Archive", systemImage: "archivebox") }
					.tint(MaskinSurface.inverse)
				Button { toggleRead(c) } label: {
					Label(c.isUnread ? "Read" : "Unread", systemImage: c.isUnread ? "envelope.open" : "envelope.badge")
				}
				.tint(MaskinColor.sig)
				Button { Task { await store.setPinned(c.id, !c.pinned) } } label: {
					Label(c.pinned ? "Unpin" : "Pin", systemImage: c.pinned ? "pin.slash" : "pin")
				}
				.tint(MaskinColor.ink4)
				if !c.later {
					Button { moveToLater(c, via: .swipe) } label: { Label("Later", systemImage: "clock") }
						.tint(MaskinColor.ink3)
				}
			}
			.contextMenu {
				if c.stopReason != nil {
					Button { retryStopped(c, via: .menu) } label: {
						Label(ChatListCopy.retry, systemImage: "arrow.clockwise")
					}
				}
				Button { markDone(c, via: .menu) } label: { Label("Archive", systemImage: "archivebox") }
				if !c.later {
					Button { moveToLater(c, via: .menu) } label: { Label("Later", systemImage: "clock") }
				}
				Button { Task { await store.setPinned(c.id, !c.pinned) } } label: {
					Label(c.pinned ? "Unpin" : "Pin", systemImage: c.pinned ? "pin.slash" : "pin")
				}
				Button { toggleRead(c) } label: {
					Label(
						c.isUnread ? "Mark read" : "Mark unread",
						systemImage: c.isUnread ? "envelope.open" : "envelope.badge")
				}
			}
			.onAppear { if isLast { Task { await store.loadMore() } } }
	}

	/// Archive: the existing archive (still tracked as done, so past counts line up). The toast offers Undo for six seconds.
	private func markDone(_ c: ConversationSummary, via: ChatListTracking.RowActionVia) {
		Analytics.shared.chatRowAction(.done, via: via)
		MaskinHaptics.play(.selection)
		Task {
			guard await store.markDone(c.id) else { return }
			undoOffer = UndoOffer(message: ChatListCopy.archived) {
				Analytics.shared.chatRowAction(.undo, via: via)
				_ = await store.setArchived(c.id, false)
			}
		}
	}

	/// Later: out of All until a new message arrives. The toast offers Undo for six seconds.
	private func moveToLater(_ c: ConversationSummary, via: ChatListTracking.RowActionVia) {
		Analytics.shared.chatRowAction(.later, via: via)
		MaskinHaptics.play(.selection)
		Task {
			guard await store.setLater(c.id, true) else { return }
			undoOffer = UndoOffer(message: ChatListCopy.movedToLater) {
				Analytics.shared.chatRowAction(.undo, via: via)
				_ = await store.setLater(c.id, false)
			}
		}
	}

	/// Retry: the same retry as in the thread. The marker clears at once; if the turn fails again the
	/// next list update brings it back with its new reason.
	private func retryStopped(_ c: ConversationSummary, via: ChatListTracking.RowActionVia) {
		Analytics.shared.chatRowAction(.retry, via: via)
		MaskinHaptics.play(.selection)
		undoOffer = UndoOffer(message: ChatListCopy.retrying, undo: nil)
		Task { await store.retryStopped(c.id) }
	}

	private func toggleRead(_ c: ConversationSummary) {
		Task { if c.isUnread { await store.markRead([c.id]) } else { await store.markUnread(c.id) } }
	}

	/// Where a row opened from the new list sat, and what it carried. A hit of the server search
	/// reads as a search open.
	private func trackOpenedV2(_ id: String?, groups: [ChatListGroup]) {
		guard let id else { return }
		if isSearching, serverSearch != nil {
			guard var place = ChatListTracking.searchPlace(of: id, among: serverSearch?.hits ?? []) else { return }
			place.filter = store.listFilter
			place.groupBy = store.listGroupBy
			Analytics.shared.chatOpenedFromList(place)
			return
		}
		guard let found = ChatListLayout.place(of: id, in: groups),
			let chat = groups.flatMap(\.items).first(where: { $0.id == id })
		else { return }
		Analytics.shared.chatOpenedFromList(
			.init(
				source: .list, section: found.section, position: found.position,
				marker: ChatListTracking.marker(of: chat), filter: store.listFilter, groupBy: store.listGroupBy))
	}

	/// The operators a typed search used, for the event. Only the new list reads them.
	private func searchOperators(_ query: String) -> [ChatListTracking.SearchOperator] {
		chatListV2 ? ChatListSearchOperators.used(in: query) : []
	}

	private func selectionID(of row: TeamLayout.Row) -> String? {
		switch row.kind {
		case .conversation(let c): c.id
		case .person(let p): p.latest.id
		case .flow: nil
		}
	}

	private func status(for row: TeamLayout.Row) -> ConversationRowStatus {
		rawStatus(for: row).applying(store.displayOptions)
	}

	private func rawStatus(for row: TeamLayout.Row) -> ConversationRowStatus {
		switch row.kind {
		case .conversation(let c):
			return store.status(
				for: c, draft: draft(c.id), tick: sendTick(c),
				displayedTitle: TeamLayout.displayedTitle(of: row.kind, me: currentActorID), me: currentActorID)
		case .person(let p):
			if p.hasSeveral {
				var status = store.status(
					for: p.latest, displayedTitle: TeamLayout.displayedTitle(of: row.kind, me: currentActorID),
					me: currentActorID)
				status.preview = "\(p.conversations.count) conversations · \(ChatPreviewText.plain(p.latest.title))"
				return status
			}
			return store.status(
				for: p.latest, draft: draft(p.latest.id), tick: sendTick(p.latest),
				displayedTitle: TeamLayout.displayedTitle(of: row.kind, me: currentActorID), me: currentActorID)
		case .flow(let f):
			return ConversationRowStatus.make(flow: f)
		}
	}

	private func loadMoreIfLast(_ row: TeamLayout.Row) {
		let ids: [String]
		switch row.kind {
		case .conversation(let c): ids = [c.id]
		case .person(let p): ids = p.conversations.map(\.id)
		case .flow: return
		}
		if let last = store.conversations.last?.id, ids.contains(last) { Task { await store.loadMore() } }
	}

	// MARK: Actions

	private func actions(for row: TeamLayout.Row) -> TeamRowActions {
		switch row.kind {
		case .conversation(let c): actions(for: c)
		case .person(let p): actions(for: p)
		case .flow(let f): actions(for: f)
		}
	}

	/// A pinned row's actions: the ordinary ones plus Move earlier / later within the pinned order.
	private func actions(for row: TeamLayout.Row, among ids: [String]) -> TeamRowActions {
		var base = actions(for: row)
		if let i = ids.firstIndex(of: row.id) {
			if i > 0 { base.moveEarlier = { store.movePin(row.id, before: ids[i - 1], tiles: ids) } }
			if i < ids.count - 1 { base.moveLater = { store.movePin(row.id, before: ids[i + 1], tiles: ids) } }
		}
		return base
	}

	private func actions(for c: ConversationSummary) -> TeamRowActions {
		TeamRowActions(
			isPinned: c.pinned, isUnread: c.isUnread,
			pin: { Task { await store.setPinned(c.id, !c.pinned) } },
			toggleRead: { Task { if c.isUnread { await store.markRead([c.id]) } else { await store.markUnread(c.id) } } },
			archive: { archive([c.id]) },
			delete: { deleteTarget = DeleteTarget(id: c.id, title: TeamLayout.title(of: c, me: currentActorID), conversationIDs: [c.id]) },
			more: { menuTarget = TeamRowMenuTarget(id: c.id, title: TeamLayout.title(of: c, me: currentActorID), actions: actions(for: c)) },
			select: { picking.enter(selecting: c.id) })
	}

	private func actions(for p: TeamPerson) -> TeamRowActions {
		let ids = p.conversations.map(\.id)
		let latest = p.latest
		return TeamRowActions(
			isPinned: latest.pinned, isUnread: p.isUnread,
			pin: { Task { await store.setPinned(latest.id, !latest.pinned) } },
			toggleRead: {
				Task {
					if p.isUnread { await store.markRead(ids) } else { await store.markUnread(latest.id) }
				}
			},
			archive: { archive(ids) },
			delete: { deleteTarget = DeleteTarget(id: "person:\(p.id)", title: p.name, conversationIDs: ids) },
			more: { menuTarget = TeamRowMenuTarget(id: "person:\(p.id)", title: p.name, actions: actions(for: p)) },
			select: { picking.enter(selecting: latest.id) })
	}

	private func actions(for f: TeamFlowRoom) -> TeamRowActions {
		let pinned = store.pinnedFlowIDs.contains(f.id)
		return TeamRowActions(
			isPinned: pinned, isUnread: f.unreadCount > 0, canToggleRead: false, canArchive: false, canDelete: false,
			pin: { store.setFlowPinned(f.id, !pinned) }, toggleRead: {}, archive: {}, delete: {},
			more: { menuTarget = TeamRowMenuTarget(id: f.pinKey, title: f.name, actions: actions(for: f)) })
	}

	private func archive(_ ids: [String]) {
		Task {
			let result = await store.setArchived(ids, true)
			offerArchiveUndo(ids: ids, result: result)
		}
	}

	private func offerArchiveUndo(ids: [String], result: BulkResult) {
		guard let undo = ChatBulkActions.archiveUndo(ids: ids, result: result) else { return }
		undoOffer = UndoOffer(message: undo.message) { _ = await store.setArchived(undo.idsToRestore, false) }
	}

	private func act(on empty: TeamLayout.Empty, query: String) {
		switch empty {
		case .nothing: onNewChat(nil)
		case .noResults: onSearchEverywhere(query.trimmingCharacters(in: .whitespacesAndNewlines))
		case .caughtUp, .noKind:
			store.chip = .all
			store.displayOptions.unreadOnly = false
		}
	}

	/// Bulk actions in the selection bar. Archive is the primary; the rest sit in a text menu.
	@ViewBuilder
	private func bulkActions(allIDs: [String]) -> some View {
		let bulk = ChatBulkActions(ids: picking.ordered(in: allIDs))
		Menu {
			ForEach(bulk.moreItems, id: \.self) { item in
				Button(item.title, systemImage: item.systemImage) { run(bulk.ids, item) }
			}
		} label: {
			SelectionBarLabel(title: "More")
		}
		.disabled(!bulk.isEnabled)
		Button {
			run(bulk.ids, bulk.primary)
		} label: {
			SelectionBarLabel(title: bulk.primary.title, isPrimary: true)
		}
		.buttonStyle(.maskinPressed(.shrink))
		.disabled(!bulk.isEnabled)
	}

	@ViewBuilder
	private func sectionFooter(_ section: TeamLayout.Section) -> some View {
		if let footer = section.canCollapse ? "Show fewer" : section.moreLabel {
			Button {
				withAnimation(MaskinMotion.standard) {
					if section.canCollapse { expandedSections.remove(section.id) } else { expandedSections.insert(section.id) }
				}
			} label: {
				HStack(spacing: MaskinSpace.s5) {
					Text(footer)
						.font(MaskinTypeface.sans(MaskinFontSize.t15, weight: .semibold, relativeTo: .subheadline))
						.foregroundStyle(MaskinColor.ink2)
					Spacer()
					Image(systemName: "chevron.right")
						.maskinSymbol(MaskinFontSize.t13, weight: .semibold)
						.foregroundStyle(MaskinColor.inkPlaceholder)
						.rotationEffect(.degrees(section.canCollapse ? -90 : 90))
				}
				.frame(minHeight: MaskinSpace.touchMin - MaskinSpace.s12)
				.contentShape(Rectangle())
			}
			.buttonStyle(.maskinPressed)
			.rowChrome()
		}
	}

	/// The active chats: filter chips, the Pinned rows, then the day or person sections.
	@ViewBuilder
	private func activeContent(layout: TeamLayout, now: Date) -> some View {
			if store.displayOptions.showsFilterChips, pillPlacement == .top, !picking.isActive {
				TeamFilterChips(
					chip: $store.chip, unreadCount: layout.unreadCount,
					threadsUnread: store.threadSections.unreadCount, onThreads: onThreads)
					.plainRow(insets: EdgeInsets(top: 0, leading: 0, bottom: MaskinSpace.s4, trailing: 0))
			}
			if let onThreads, !store.displayOptions.showsFilterChips, !store.threads.isEmpty, !picking.isActive {
				ThreadsEntryRow(unread: store.threadSections.unreadCount, onOpen: onThreads)
					.plainRow(insets: EdgeInsets(top: 0, leading: MaskinSpace.s9, bottom: MaskinSpace.s4, trailing: MaskinSpace.s9))
			}
			if !layout.tiles.isEmpty {
				Section {
					ForEach(layout.tiles) { tile in
						rowView(tile.row, now: now, pinned: layout.tiles.map(\.id))
					}
				} header: {
					TeamSectionHeader(label: "Pinned", count: layout.tiles.count)
				}
			}
			ForEach(layout.sections) { section in
				Section {
					ForEach(section.rows) { row in
						rowView(row, now: now)
					}
					sectionFooter(section)
				} header: {
					TeamSectionHeader(
						label: section.label, count: section.count,
						countColor: section.kind == .unread ? MaskinColor.sig : MaskinColor.inkPlaceholder)
				}
			}
			if let empty = layout.empty, store.phase == .loaded {
				TeamEmptyState(empty: empty, onSuggestion: onSuggestion) { act(on: empty, query: search) }.plainRow()
			}
	}

	/// The archive, reached from Display > Chats > Archived: a flat list, each row opens or unarchives.
	@ViewBuilder
	private var archivedSection: some View {
		Section {
			if store.archivedConversations.isEmpty {
				Text("No archived chats")
					.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
					.plainRow(insets: EdgeInsets(top: MaskinSpace.s4, leading: MaskinSpace.s9, bottom: MaskinSpace.s4, trailing: MaskinSpace.s9))
			} else {
				ArchivedRow(
					items: store.archivedConversations, currentActorID: currentActorID,
					expanded: .constant(true), showsHeader: false,
					onUnarchive: { item in
						Task {
							if await store.setArchived(item.id, false) {
								undoOffer = UndoOffer(message: "Unarchived. Undo.") { _ = await store.setArchived(item.id, true) }
							}
						}
					},
					onOpen: { item in
						selection = item.id
						// The archive is a flat list, so a row's place is its place in that list.
						if let index = store.archivedConversations.firstIndex(where: { $0.id == item.id }) {
							Analytics.shared.chatOpenedFromList(
								.init(source: .list, section: .recent, position: index + 1))
						}
					})
				.plainRow(insets: EdgeInsets(top: 0, leading: MaskinSpace.s9, bottom: 0, trailing: MaskinSpace.s9))
			}
		} header: {
			TeamSectionHeader(label: "Archived", count: store.archivedConversations.count)
		}
	}

	private func run(_ ids: [String], _ item: ChatBulkActions.Item) {
		MaskinHaptics.play(.selection)
		picking.exit()
		Task {
			switch item {
			case .pin: _ = await store.setPinned(ids, true)
			case .unpin: _ = await store.setPinned(ids, false)
			case .markRead: _ = await store.markRead(ids)
			case .markUnread: _ = await store.markUnread(ids)
			case .archive: offerArchiveUndo(ids: ids, result: await store.setArchived(ids, true))
			}
		}
	}

	/// Plain wording for people; debug builds add the underlying error so a bad response is findable.
	private static func failureMessage(_ reason: String) -> String {
		let plain = "Check your connection and try again."
		#if DEBUG
			return "\(plain)\n\(reason)"
		#else
			return plain
		#endif
	}

	@ViewBuilder
	private var overlay: some View {
		switch store.phase {
		case .idle, .loading:
			// The new list draws its own six skeleton rows under the pills.
			if store.conversations.isEmpty, !chatListV2 { LoadingSkeleton(rows: 4).padding(MaskinSpace.s9) }
		case .failed(let reason):
			if chatListV2 {
				EmptyState(symbol: "wifi.exclamationmark", title: ChatListCopy.listFailed) {
					Button(ChatListCopy.retry) { Task { await store.refresh() } }.buttonStyle(.secondaryAction)
				}
			} else {
				EmptyState(
					symbol: "wifi.exclamationmark", title: "Couldn't load chats", message: Self.failureMessage(reason)) {
					Button("Try again") { Task { await store.refresh() } }.buttonStyle(.secondaryAction)
				}
			}
		case .loaded:
			EmptyView()
		}
	}
}

/// The Chats Display sheet (handoff v15): Group by Sections or None, Show All chats or Unread, and
/// the Preview and Working line properties. The store persists the choice per user.
struct ChatsDisplaySheet: View {
	@Bindable var store: ConversationsStore
	/// The new chat list (flag chat-list-v2): Group by offers the six groupings, and the preview and
	/// quick-filter choices of the old list go.
	var chatListV2 = false

	var body: some View {
		if chatListV2 {
			DisplaySheet(canReset: store.listGroupBy != .date, onReset: { store.listGroupBy = .date }) {
				DisplaySection(title: "Grouping", showsDivider: false) {
					DisplayChoice(
						label: "Group by", options: ChatListGroupBy.allCases.map { ($0, $0.label) },
						selection: $store.listGroupBy)
				}
				DisplaySection(title: "Filters") {
					DisplayChoice(
						label: "Chats", options: [(false, "Active"), (true, "Archived")],
						selection: $store.showsArchivedList)
				}
			}
		} else {
			legacySheet
		}
	}

	private var legacySheet: some View {
		DisplaySheet(canReset: store.displayOptions.isCustomised, onReset: { store.displayOptions = .default }) {
			DisplaySection(title: "Grouping", showsDivider: false) {
				DisplayChoice(
					label: "Group by", options: [(true, "Sections"), (false, "None")],
					selection: $store.displayOptions.isSectioned)
				if store.displayOptions.isSectioned {
					DisplayChoice(
						label: "Sections",
						options: TeamDisplayOptions.Grouping.allCases.map { ($0, $0.label) },
						selection: $store.displayOptions.grouping)
				}
			}
			DisplaySection(title: "Filters") {
				DisplayChoice(
					label: "Chats", options: [(false, "Active"), (true, "Archived")],
					selection: $store.showsArchivedList)
				DisplayChoice(
					label: "Show", options: [(false, "All chats"), (true, "Unread")],
					selection: $store.displayOptions.unreadOnly)
				DisplayChoice(
					label: "Quick filters", options: [(false, "Hide"), (true, "Show")],
					selection: $store.displayOptions.showsFilterChips)
			}
			DisplaySection(title: "Properties") {
				DisplayToggles(
					label: "Show",
					items: [
						.init(id: "preview", title: "Preview", isOn: $store.displayOptions.showsPreview),
						.init(id: "working", title: "Working line", isOn: $store.displayOptions.showsWorkingLine),
					])
			}
		}
	}
}

extension View {
	/// The list row look every Team row shares: edge to edge, hairline, 12 x 16 padding.
	fileprivate func rowChrome() -> some View {
		listRowBackground(Color.clear)
			.listRowSeparator(.hidden)
			.listRowInsets(
				EdgeInsets(
					top: MaskinSpace.s7, leading: MaskinSpace.s9, bottom: MaskinSpace.s7,
					trailing: MaskinSpace.s9))
	}

	/// A list row that is its own card (tiles, chips, the Archived row, an empty state).
	fileprivate func plainRow(insets: EdgeInsets = EdgeInsets()) -> some View {
		listRowInsets(insets)
			.listRowBackground(Color.clear)
			.listRowSeparator(.hidden)
	}
}

/// A section header in the Team list: a sentence-case label, its count and an optional action (v3).
struct TeamSectionHeader<Trailing: View>: View {
	let label: String
	let count: Int?
	var countColor: Color = MaskinColor.inkPlaceholder
	@ViewBuilder var trailing: Trailing

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
			Text(label)
				.font(MaskinTypeface.sans(MaskinFontSize.t15, weight: .semibold, relativeTo: .subheadline))
				.foregroundStyle(MaskinColor.ink)
			if let count {
				Text("\(count)")
					.maskinText(.subhead)
					.monospacedDigit()
					.foregroundStyle(countColor)
			}
			Spacer(minLength: 0)
			trailing
		}
		.textCase(nil)
		.padding(.top, MaskinSpace.s12)
		.accessibilityElement(children: .combine)
		.accessibilityAddTraits(.isHeader)
	}
}

extension TeamSectionHeader where Trailing == EmptyView {
	init(label: String, count: Int?, countColor: Color = MaskinColor.inkPlaceholder) {
		self.init(label: label, count: count, countColor: countColor) { EmptyView() }
	}
}

/// One conversation under an opened person row: its title over the newest line (or the draft),
/// the time and the unread count, indented under the person's name.
struct TeamConversationRow: View {
	let conversation: ConversationSummary
	/// Who "You:" is, and which participant a preview may leave unnamed.
	var currentActorID: String?
	var now = Date()
	var draft: String?

	var body: some View {
		HStack(alignment: .top, spacing: MaskinSpace.s4) {
			VStack(alignment: .leading, spacing: MaskinSpace.s2) {
				Text(ChatPreviewText.plain(conversation.title))
					.maskinText(.body)
					.fontWeight(conversation.isUnread ? .bold : .semibold)
					.foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
				preview.maskinText(.subhead).foregroundStyle(MaskinColor.ink4).lineLimit(1)
			}
			Spacer(minLength: MaskinSpace.s3)
			VStack(alignment: .trailing, spacing: MaskinSpace.s2) {
				if let date = conversation.activityDate {
					Text(ChatListTime.label(for: date, now: now))
						.maskinText(.caption).foregroundStyle(MaskinColor.inkPlaceholder)
				}
				if conversation.isUnread { UnreadBadge(count: conversation.unreadCount) }
			}
		}
		.padding(.leading, ConversationRow.clusterWidth + MaskinSpace.s8)
		.contentShape(Rectangle())
		.maskinHover()
		.accessibilityElement(children: .combine)
	}

	private var preview: Text {
		if let draft, !draft.isEmpty { return Text(verbatim: "Draft: \(draft)") }
		let pieces = conversation.snippet.map(ChatPreviewText.linePieces) ?? []
		guard !pieces.isEmpty else { return Text(ConversationRowStatus.noMessages) }
		// This row shows the conversation's own title, so that is what the author is compared with.
		let lead = conversation.snippetAuthorLead(
			displayedTitle: ChatPreviewText.plain(conversation.title), me: currentActorID)
		return ChatPreviewLine.text("", pieces: (lead.map { [ChatPreviewText.Piece($0)] } ?? []) + pieces)
	}
}
