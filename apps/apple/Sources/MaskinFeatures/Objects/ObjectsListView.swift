import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Things the shell's Display menu asks the list to present (a sheet or an alert the menu
/// itself cannot host). Owned by the screen, like `SelectionModel`.
@MainActor
@Observable
final class ObjectsListIntents {
	var namingView = false
	var createStatus: String?
	var showCreate = false
	/// The Go to sheet (saved views and places), opened from Display now the title is plain.
	var showGoTo = false

	func create(status: String? = nil) {
		createStatus = status
		showCreate = true
	}
}

/// The list half of the Objects tab: large title, quick-filter chips (type tabs when Display turns
/// them on), groups of flat hairline rows (or the board), Select mode and the Undo toast. Rows link by value in a stack, or
/// drive `selection` in a split view (when `selection` is non-nil).
struct ObjectsListView: View {
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	@Bindable var store: ObjectsStore
	@Bindable var board: ObjectsBoardStore
	let selection: Binding<String?>?
	/// Set on iPhone, where a row pushes its detail with a zoom.
	var zoomNamespace: Namespace.ID?
	/// Owned by the screen so the Display menu's "Select" can start it.
	let picking: SelectionModel
	@Bindable var intents: ObjectsListIntents
	var askActions = ObjectAskActions()
	/// Opens an object from a board card or a context menu.
	var onOpen: (String) -> Void = { _ in }
	/// The workspace's files, shown instead of objects on the Files tab.
	var files: FilesListStore?
	/// Opens a file from the Files tab.
	var onOpenFile: (String) -> Void = { _ in }
	/// "Search everything" on the last row and in the empty block: words and the type pill go to the Search tab.
	var onSearchEverything: (String) -> Void = { _ in }

	/// Words or a type, status or driver pill narrow the list.
	private var searching: Bool {
		!store.searchText.trimmingCharacters(in: .whitespaces).isEmpty || store.typeFilter != nil
			|| store.statusFilter != nil || store.driverFilter != nil
	}

	@Environment(\.horizontalSizeClass) private var sizeClass
	@State private var undoOffer: UndoOffer?
	@State private var holdTarget: ObjectAsk?
	@State private var viewName = ""
	@State private var showFileTags = false

	var body: some View {
		Group {
			if store.scope == .files, let files {
				filesContent(files)
			} else if store.display.layout == .board {
				board_
			} else {
				content
			}
		}
		.ambientBackground()
		.animation(.snappy, value: picking.isActive)
		// Select mode ends when the layout or scope changes.
		.onChange(of: store.display.layout) { picking.exit() }
		.onChange(of: store.scope) { picking.exit() }
		.onChange(of: allIDs) { picking.prune(toVisible: allIDs) }
		.selectionToolbar(picking, allIDs: allIDs, noun: "object") { bulkActions }
		.undoToast($undoOffer)
		.sheet(isPresented: $intents.showGoTo) {
			GoToSheet(
				store: store, onSelect: { scope in Task { await store.setScope(scope) } },
				onRemoveSavedView: { removeSavedView($0) })
		}
		.sheet(item: $holdTarget) { ask in
			// The For You hold sheet (reason, presets, Dictate, Skip), so both surfaces behave alike.
			HoldReasonSheet(agent: ask.askedBy) { reason in hold(ask, reason: reason) }
		}
		.sheet(isPresented: $intents.showCreate) {
			CreateObjectSheet(store: store, status: intents.createStatus)
		}
		.alert("Save as view", isPresented: $intents.namingView) {
			TextField("Name", text: $viewName)
			Button("Save") {
				store.saveCurrentView(named: viewName)
				viewName = ""
			}
			.disabled(viewName.trimmingCharacters(in: .whitespaces).isEmpty)
			Button("Cancel", role: .cancel) { viewName = "" }
		} message: {
			Text("Keeps the current tab, status, search, grouping and sort under a name.")
		}
	}

	// MARK: Files

	/// The Files tab: the title and tabs, then the workspace's files. Object filters do not apply; files
	/// filter by tag here. This is the only place the workspace's files are listed.
	private func filesContent(_ files: FilesListStore) -> some View {
		VStack(alignment: .leading, spacing: 0) {
			Text(store.title)
				.maskinText(.largeTitle)
				.foregroundStyle(MaskinColor.ink)
				.lineLimit(1)
				.minimumScaleFactor(0.7)
				.frame(minHeight: MaskinSpace.touchMin)
				.padding(.horizontal, MaskinSpace.s11)
				.accessibilityAddTraits(.isHeader)
			if store.display.showsTypeTabs {
				ObjectTypeTabs(tabs: ObjectTypeTab.tabs(for: store), selected: store.scope) { scope in
					Task { await store.setScope(scope) }
				}
				.padding(.top, MaskinSpace.s5)
			}
			// Shown once some file carries a tag (or one is already picked).
			if files.hasTagFilter {
				Button { showFileTags = true } label: {
					Label(
						files.selectedTags.isEmpty
							? L10n.tr("Tags") : L10n.tr("Tags ({{count}})", ["count": String(files.selectedTags.count)]),
						systemImage: "tag")
				}
				.buttonStyle(.maskinPressed)
				.maskinText(.subhead)
				.foregroundStyle(MaskinColor.ink2)
				.frame(minHeight: MaskinSpace.touchMin)
				.padding(.horizontal, MaskinSpace.s11)
			}
			FileTagFilterChips(store: files)
			FilesListView(store: files, search: store.searchText, onOpen: onOpenFile)
				.refreshable {
					await files.load()
					await files.loadTags()
				}
		}
		.sheet(isPresented: $showFileTags) { FileTagFilterSheet(store: files) }
	}

	// MARK: Header

	/// The large title (tap for Go to), type tabs and the active filter chip.
	private var header: some View {
		VStack(alignment: .leading, spacing: 0) {
			// iPad with the left bar: it already says "Items", so the plain scope shows no title of its own.
			// A type or saved view still names itself.
			if !(ShellIdiom.hasRail && store.scope == .all) {
				Text(store.title)
					.maskinText(.largeTitle)
					.foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
					.minimumScaleFactor(0.7)
					.frame(minHeight: MaskinSpace.touchMin)
					.padding(.horizontal, MaskinSpace.s11)
					.accessibilityAddTraits(.isHeader)
			}
			if store.display.showsTypeTabs {
				ObjectTypeTabs(tabs: ObjectTypeTab.tabs(for: store), selected: store.scope) { scope in
					Task { await store.setScope(scope) }
				}
				.padding(.top, MaskinSpace.s5)
			}
			ObjectQuickFilterChips(store: store).padding(.top, MaskinSpace.s3)
			if store.statusFilter != nil || store.display.needsYouOnly {
				filterChips.padding(.top, MaskinSpace.s5)
			}
			if store.isOffline && !store.objects.isEmpty {
				AmberNotice.offline(since: store.freshness.updatedAt) { Task { await store.reload() } }
					.padding(.horizontal, MaskinSpace.s9).padding(.top, MaskinSpace.s5)
			}
		}
		.padding(.bottom, MaskinSpace.s4)
	}

	/// The filters that are on, each removable, and Clear all once there is anything to clear.
	private var filterChips: some View {
		ScrollView(.horizontal, showsIndicators: false) {
			HStack(spacing: MaskinSpace.s3) {
				if let status = store.statusFilter {
					removableChip(
						MaskinStatus.sentenceLabel(for: status),
						label: L10n.tr(
							"Status {{status}}. Remove filter", ["status": MaskinStatus.sentenceLabel(for: status)])
					) { Task { await store.setStatus(nil) } }
				}
				if store.display.needsYouOnly {
					removableChip(L10n.tr("Needs you"), label: L10n.tr("Needs you. Remove filter")) {
						store.setNeedsYouOnly(false)
					}
				}
				Button {
					MaskinHaptics.play(.selection)
					store.quickFilters = []
					store.setNeedsYouOnly(false)
					Task { await store.setStatus(nil) }
				} label: {
					Text("Clear all")
						.maskinText(.caption).fontWeight(.semibold)
						.foregroundStyle(MaskinColor.ink4)
						.padding(.horizontal, MaskinSpace.s7)
						.frame(minHeight: MaskinSpace.touchMin)
						.contentShape(Rectangle())
				}
				.buttonStyle(.maskinPressed(.shrink))
			}
			.padding(.horizontal, MaskinSpace.s9)
		}
	}

	private func removableChip(_ title: String, label: String, action: @escaping () -> Void) -> some View {
		Button(action: action) {
			HStack(spacing: MaskinSpace.s3) {
				Text(title)
				Image(systemName: "xmark").maskinSymbol(MaskinFontSize.t9, weight: .heavy)
			}
			.maskinText(.caption)
			.fontWeight(.semibold)
			.foregroundStyle(MaskinColor.sigInk)
			.padding(.leading, MaskinSpace.s7)
			.padding(.trailing, MaskinSpace.s4 + 1)
			.frame(height: MaskinSpace.s13 + MaskinSpace.s1)
			.background(MaskinColor.sigTint, in: Capsule())
			.frame(minHeight: MaskinSpace.touchMin)
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed(.shrink))
		.accessibilityLabel(label)
	}

	// MARK: Selection

	private var allIDs: [String] {
		if store.display.layout == .board {
			let needsYouOnly = store.needsYouOnly
			return board.shownColumns.flatMap { board.cards(in: $0, needsYouOnly: needsYouOnly).map(\.id) }
		}
		return store.groups.flatMap { $0.objects.map(\.id) }
	}

	/// Set status, Assign and Archive (primary) over the picked objects. Actions that don't apply
	/// to every picked type are disabled.
	@ViewBuilder private var bulkActions: some View {
		let ids = picking.ordered(in: allIDs)
		let statuses = store.commonStatuses(for: ids)
		Menu {
			ForEach(statuses, id: \.self) { status in
				Button(MaskinStatus.label(for: status)) {
					runRecording(ids, message: { L10n.tr("Moved {{count}}. Undo.", ["count": String($0)]) }) {
						await store.setStatusRecording(ids, to: status)
					}
				}
			}
		} label: {
			SelectionBarLabel(title: "Set status")
		}
		.disabled(picking.isEmpty || statuses.isEmpty)
		Menu {
			ForEach(assignees) { actor in
				Button(actor.name) {
					MaskinHaptics.play(.selection)
					picking.exit()
					Task { await store.assign(ids, to: actor.id) }
				}
			}
		} label: {
			SelectionBarLabel(title: "Assign")
		}
		.disabled(picking.isEmpty || assignees.isEmpty)
		Button {
			runRecording(ids, message: { L10n.tr("Archived {{count}}. Undo.", ["count": String($0)]) }) {
				await store.archive(ids)
			}
		} label: {
			SelectionBarLabel(title: "Archive", isPrimary: true)
		}
		.buttonStyle(.maskinPressed(.shrink))
		.disabled(picking.isEmpty || !store.canArchive(ids))
	}

	/// People first, then agents, each by name.
	private var assignees: [ActorRef] {
		store.directory.actors.values.sorted {
			$0.isAgent != $1.isAgent ? !$0.isAgent : $0.name.localizedStandardCompare($1.name) == .orderedAscending
		}
	}

	/// Runs a status-changing bulk action and offers `message(n)`: "Archived {n}. Undo." or "Moved {n}. Undo.".
	private func runRecording(
		_ ids: [String], message: @escaping (Int) -> String,
		_ action: @escaping () async -> (result: BulkResult, undo: StatusUndo)
	) {
		MaskinHaptics.play(.selection)
		picking.exit()
		Task {
			let outcome = await action()
			if store.display.layout == .board { await board.refresh() }
			offerUndo(outcome.undo, message: message(outcome.undo.count))
		}
	}

	private func offerUndo(_ undo: StatusUndo, message: String) {
		guard !undo.isEmpty else { return }
		undoOffer = UndoOffer(message: message) { await store.undo(undo) }
	}

	/// Removes the row now, sends the delete after the toast's window, Undo puts it back.
	private func deleteHeld(_ object: WorkObject) {
		MaskinHaptics.play(.selection)
		Task { await store.delete(object.id, holdFor: .seconds(6)) }
		undoOffer = UndoOffer(message: L10n.tr("Deleted. Undo.")) { store.undoDelete(object.id) }
	}

	private func removeSavedView(_ id: String) {
		guard let removed = store.removeSavedView(id) else { return }
		undoOffer = UndoOffer(message: L10n.tr("Removed {{name}}. Undo.", ["name": removed.view.name])) {
			store.restoreSavedView(removed.view, at: removed.index)
		}
	}

	private func hold(_ ask: ObjectAsk, reason: String?) {
		askActions.hold(ask, reason)
		undoOffer = UndoOffer(message: L10n.tr("Held. Undo.")) { askActions.undo(ask) }
	}

	// MARK: Content

	@ViewBuilder private var content: some View {
		if store.objects.isEmpty || (store.visibleObjects.isEmpty && !store.hasMore) {
			emptyContent
				.id("empty")
		} else {
			list
		}
	}

	@ViewBuilder private var emptyContent: some View {
		switch store.phase {
		case .idle, .loading:
			ScrollView {
				header
				LoadingSkeleton().padding(MaskinSpace.s9)
			}
		case .failed(let message):
			ScrollView {
				header
				Group {
					if store.isOffline {
						AmberNotice.offline(since: store.freshness.updatedAt) { Task { await store.reload() } }
					} else {
						AmberNotice(
							title: L10n.tr("Couldn't load objects"), message: message,
							actionTitle: L10n.tr("Retry")
						) { Task { await store.reload() } }
					}
				}
				.padding(MaskinSpace.s9)
			}
		case .loaded:
			ScrollView {
				header
				emptyState.padding(MaskinSpace.s9)
			}
		}
	}

	@ViewBuilder private var emptyState: some View {
		switch store.effectiveScope {
		case .needsYou where store.statusFilter == nil && store.searchText.isEmpty:
			EmptyState(
				symbol: "checkmark.circle", title: L10n.tr("Nothing needs you"),
				message: L10n.tr("You\u{2019}re all caught up. When an agent needs a decision, it shows up here.")
			) {
				Button("See all objects") { Task { await store.setScope(.all) } }
					.buttonStyle(.primaryAction)
			}
		case .favourites where store.statusFilter == nil && store.searchText.isEmpty:
			EmptyState(
				symbol: "star", title: L10n.tr("No favourites yet"),
				message: L10n.tr("Tap the star on any object to keep it here, on every device."))
		default:
			if searching {
				ListSearchEmpty(
					kind: .items, words: store.searchText, hasPills: store.typeFilter != nil || store.statusFilter != nil || store.driverFilter != nil,
					onClear: {
						Task {
							await store.setStatus(nil)
							await store.setDriver(nil)
							await store.setScope(.all)
						}
					},
					onSearchEverything: { onSearchEverything(store.searchText) })
			} else if store.isFiltered || store.display.needsYouOnly || !store.quickFilters.isEmpty {
				EmptyState(
					symbol: "magnifyingglass",
					title: store.searchText.isEmpty
						? L10n.tr("Nothing in this status")
						: L10n.tr(
							"Nothing matches \u{201C}{{words}}\u{201D}",
							["words": store.searchText.trimmingCharacters(in: .whitespaces)]),
					message: L10n.tr("Nothing fits these filters. Try a different type or status, or clear the filter.")
				) {
					Button("Clear filter") {
						store.quickFilters = []
						store.setNeedsYouOnly(false)
						Task {
							await store.setStatus(nil)
							await store.setScope(.all)
						}
					}
					.buttonStyle(.primaryAction)
				}
			} else {
				EmptyState(
					symbol: "square.stack.3d.up", title: L10n.tr("Nothing here yet"),
					message: L10n.tr(
						"Create an object, or ask an agent to. What you and your agents make shows up here.")
				) {
					Button("New object") { intents.create() }
						.buttonStyle(.primaryAction)
				}
			}
		}
	}

	private var list: some View {
		let rowSelection = Binding<String?>(
			get: { picking.isActive ? nil : selection?.wrappedValue },
			set: { id in
				if picking.isActive {
					if let id { picking.toggle(id) }
				} else {
					selection?.wrappedValue = id
				}
			})
		return List(selection: (selection != nil || picking.isActive) ? rowSelection : .constant(nil)) {
			Section {
				header
					.listRowInsets(EdgeInsets())
					.listRowBackground(Color.clear)
					.listRowSeparator(.hidden)
			}
			if let error = store.actionError {
				FormError(error)
					.onTapGesture { store.clearActionError() }
					.listRowBackground(Color.clear)
					.listRowSeparator(.hidden)
			}
			if searching {
				ListSearchCountLine(
					kind: .items, shown: store.visibleObjects.count,
					total: max(store.inventory.count, store.visibleObjects.count), narrowed: true
				)
				.listRowBackground(Color.clear)
				.listRowSeparator(.hidden)
			}
			ForEach(store.groups) { group in
				groupSection(group)
			}
			if searching {
				ListSearchHandoffRow(words: store.searchText) { onSearchEverything(store.searchText) }
					.listRowBackground(Color.clear)
			}
			if store.hasMore {
				HStack {
					Spacer()
					ProgressView()
					Spacer()
				}
				.listRowBackground(Color.clear)
				.listRowSeparator(.hidden)
				.task(id: store.objects.count) { await store.loadMore() }
			}
		}
		.listStyle(.plain)
		.compactSections()
		.scrollContentBackground(.hidden)
		.environment(\.defaultMinListRowHeight, MaskinSpace.touchMin)
	}

	/// One inset card per group with hairline separators; the header folds it.
	@ViewBuilder private func groupSection(_ group: ObjectGroup) -> some View {
		let hasHeader = group.title != nil
		let collapsed = hasHeader && store.display.isCollapsed(group.id)
		Section {
			if hasHeader {
				ObjectGroupHeader(group: group, collapsed: collapsed) {
					withAnimation(reduceMotion ? nil : MaskinMotion.standard) { store.toggleGroup(group.id) }
				}
				.padding(.horizontal, MaskinSpace.s11 - MaskinSpace.s4)
				.listRowInsets(EdgeInsets())
				.listRowBackground(Color.clear)
				.listRowSeparator(.hidden)
			}
			if !collapsed {
				let count = group.objects.count
				ForEach(Array(group.objects.enumerated()), id: \.element.id) { index, object in
					row(object)
						.listRowInsets(EdgeInsets(top: MaskinSpace.s8, leading: MaskinSpace.s9, bottom: MaskinSpace.s8, trailing: MaskinSpace.s9))
						.listRowBackground(
							(selection?.wrappedValue == object.id && !picking.isActive)
								? MaskinSurface.fillStrong : Color.clear)
						.listRowSeparatorTint(MaskinSurface.separator)
						.listRowSeparator(.visible, edges: .top)
						.listRowSeparator(index == count - 1 ? .hidden : .visible, edges: .bottom)
						.alignmentGuide(.listRowSeparatorLeading) { d in d[.leading] }
						.alignmentGuide(.listRowSeparatorTrailing) { d in d[.trailing] }
				}
			}
		}
	}

	@ViewBuilder private func row(_ object: WorkObject) -> some View {
		let ask = store.ask(for: object.id)
		let content = ObjectFlatRow(
			object: object, typeName: store.directory.typeName(object.type), showsType: store.mixesTypes,
			ask: ask, ownerName: store.directory.name(for: object.driverId),
			showsStatus: store.display.shows(.status), showsDriver: store.display.shows(.driver),
			showsUpdated: store.display.shows(.updated),
			onToggleStar: picking.isActive ? nil : { Task { _ = await store.toggleStar(object.id) } })
		Group {
			if picking.isActive {
				HStack(spacing: MaskinSpace.s5) {
					SelectionCheckbox(isPicked: picking.contains(object.id))
					content
				}
				.contentShape(Rectangle())
				.onTapGesture { picking.toggle(object.id) }
				.selectionRowAccessibility(isActive: true, isPicked: picking.contains(object.id))
				.accessibilityAddTraits(.isButton)
			} else if selection != nil {
				content.tag(object.id)
			} else {
				NavigationLink(value: ObjectRoute(id: object.id)) { content }
				.zoomSource(id: object.id, in: zoomNamespace)
			}
		}
		.swipeActions(edge: .leading, allowsFullSwipe: true) {
			if !picking.isActive {
				switch ObjectRowSwipe.leading(
					hasAsk: ask != nil, needsYou: ObjectsUrgency.needsYou(object),
					canApprove: store.approveTarget(for: object) != nil, canMarkDone: store.doneTarget(for: object) != nil)
				{
				case .approveAsk:
					if let ask {
						Button {
							MaskinHaptics.play(.success)
							askActions.approve(ask)
							undoOffer = UndoOffer(message: L10n.tr("Approved. Undo.")) { askActions.undo(ask) }
						} label: {
							Label("Approve", systemImage: "checkmark")
						}
						.tint(MaskinSurface.inverse)
					}
				case .approve:
					if let target = store.approveTarget(for: object) {
						Button {
							MaskinHaptics.play(.success)
							Task {
								if let undo = await store.approve(object.id) {
									offerUndo(
										undo,
										message: L10n.tr("Moved to {{status}}. Undo.", ["status": MaskinStatus.label(for: target)]))
								}
							}
						} label: {
							Label("Approve", systemImage: "checkmark")
						}
						.tint(MaskinSurface.inverse)
					}
				case .done:
					Button {
						MaskinHaptics.play(.success)
						Task {
							if let undo = await store.markDone(object.id) { offerUndo(undo, message: L10n.tr("Marked done. Undo.")) }
						}
					} label: {
						Label("Done", systemImage: "checkmark")
					}
					.tint(MaskinSurface.inverse)
				case .hold, .archive, .delete, nil:
					EmptyView()
				}
			}
		}
		.swipeActions(edge: .trailing, allowsFullSwipe: true) {
			if !picking.isActive {
				switch ObjectRowSwipe.trailing(hasAsk: ask != nil, canArchive: store.canArchive([object.id])) {
				case .hold:
					if let ask {
						Button {
							MaskinHaptics.play(.selection)
							holdTarget = ask
						} label: {
							Label("Hold", systemImage: "pause")
						}
						.tint(MaskinColor.ink4)
					}
				case .archive:
					Button {
						MaskinHaptics.play(.selection)
						Task {
							if let undo = await store.archive(object.id) { offerUndo(undo, message: L10n.tr("Archived. Undo.")) }
						}
					} label: {
						Label("Archive", systemImage: "archivebox")
					}
					.tint(MaskinColor.ink4)
				case .delete:
					Button {
						deleteHeld(object)
					} label: {
						Label("Delete", systemImage: "trash")
					}
					.tint(MaskinColor.ink4)
				case .approveAsk, .approve, .done:
					EmptyView()
				}
			}
		}
		.contextMenu {
			if !picking.isActive {
				ObjectMenuItems(
					object: object, ask: ask, store: store, askActions: askActions,
					onHold: { holdTarget = $0 }, offerUndo: { offerUndo($0, message: $1) },
					deleteHeld: deleteHeld, onOpen: { onOpen(object.id) },
					onSelect: { picking.enter(selecting: object.id) })
			}
		}
	}

	// MARK: Board

	private var board_: some View {
		ScrollView {
			header
			ObjectsBoardView(
				store: store, board: board, selection: selection, picking: picking, zoomNamespace: zoomNamespace,
				offerUndo: { message, undo in
					undoOffer = UndoOffer(message: message) { await undo() }
				},
				onNew: { status in intents.create(status: status) })
		}
	}
}

extension View {
	/// Tightens the gap between list sections where the platform lets us.
	fileprivate func compactSections() -> some View {
		#if os(iOS)
			return listSectionSpacing(MaskinSpace.s2)
		#else
			return self
		#endif
	}
}
