import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The Objects tab: every object the workspace's people and agents share, by type and status.
/// A wide single column on every device; a row pushes its detail. Owns its navigation.
public struct ObjectsScreen: View {
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	private let environment: AppEnvironment
	private let services: ObjectsServices
	@State private var store: ObjectsStore
	@State private var board: ObjectsBoardStore
	@State private var filesStore: FilesListStore
	@State private var openFile: PresentedID?
	@State private var picking = SelectionModel()
	@State private var intents = ObjectsListIntents()
	@State private var path: [ObjectRoute] = []
	@State private var showDisplay = false
	@State private var searchText = ""
	@State private var searchPresented = false
	@Namespace private var zoom
	@Environment(AppRuntime.self) private var runtime: AppRuntime?

	public init(environment: AppEnvironment) {
		self.environment = environment
		let services = ObjectsServices(environment: environment)
		self.services = services
		_store = State(
			initialValue: ObjectsStore(
				remote: services.remote, directory: services.directory,
				cache: environment.snapshotCache, displayStorage: UserDefaultsObjectsDisplayStorage()))
		_board = State(initialValue: ObjectsBoardStore(remote: services.remote))
		_filesStore = State(
			initialValue: FilesListStore(
				remote: APIFilesRemote(
					client: environment.client, credentials: environment.auth.credentialsProvider,
					baseURL: environment.baseURL, clientSource: environment.clientSource)))
	}

	/// The For You feed: where open asks come from, and where answers go.
	private var feed: ForYouStore? { runtime?.forYou.store }

	public var body: some View {
		// One wide column at every width; a row pushes its detail (iPad handoff: no list beside detail).
		stack
		.task(id: environment.workspaceId) {
			store.reset()
			board.reset()
			path = []
			store.bindWorkspace(environment.workspaceId)
			await store.load()
		}
		.task { await store.observe(environment.events.subscribe()) }
		.task { await board.observe(environment.events.subscribe()) }
		// Files load when their tab opens, and again when the workspace changes under it.
		.task(id: "\(environment.workspaceId ?? "")/\(store.scope == .files)") {
			if store.scope == .files { await filesStore.load() }
		}
		.task(id: "\(environment.workspaceId ?? "")/\(store.scope == .files)/tags") {
			if store.scope == .files { await filesStore.loadTags() }
		}
		.task {
			if let feed, feed.phase == .idle { await feed.load() }
		}
		.onChange(of: feed?.entries, initial: true) { _, entries in
			guard let feed else { return }
			store.applyAsks((entries ?? []).compactMap { ObjectAsk($0, senderName: feed.senderName(of: $0.card)) })
		}
	}

	/// The title lives in the content; the pill holds Display and the avatar. Go to opens from Display.
	/// The magnifier opens a field that filters this page only.
	private var shellActions: ShellActions {
		ShellActions(
			// iPad: one "+" on every screen. It opens the same new item action as the Display sheet's chip.
			new: ShellIdiom.isPad ? { intents.create() } : nil, newLabel: L10n.tr("New item"),
			displaySymbol: ShellActions.slidersSymbol,
			displayActive: store.display.isCustomised || store.statusFilter != nil,
			displayToggle: { showDisplay = true },
			hidesAvatar: true,
			search: { searchPresented = true })
	}

	/// Type, Status and Driver pills read and write the store's own filters, so the Display menu and
	/// the pills are one state. Status options come from the workspace's settings for the picked type.
	private var searchFilters: ListSearchFilters {
		let directory = services.directory
		let types = store.presentTypes.map { ($0, directory.typeName($0)) }
		let statuses = store.statusOptions.map { ($0, $0.replacingOccurrences(of: "_", with: " ").capitalized) }
		let people = directory.actors.values.map { SearchPerson(id: $0.id, name: $0.name, isAgent: $0.isAgent) }
		var catalog: [ListSearchSection] = []
		if !types.isEmpty { catalog.append(ListSearchSection(id: "type", title: L10n.tr("Type"), values: types)) }
		if !statuses.isEmpty { catalog.append(ListSearchSection(id: "status", title: L10n.tr("Status"), values: statuses)) }
		if !people.isEmpty { catalog.append(ListSearchSection(id: "driver", title: L10n.tr("Driver"), people: people)) }
		var pills: [ListSearchPill] = []
		if let type = store.typeFilter {
			pills.append(ListSearchPill(sectionID: "type", valueID: type, title: L10n.tr("Type: {{name}}", ["name": directory.typeName(type)])))
		}
		if let status = store.statusFilter {
			pills.append(
				ListSearchPill(
					sectionID: "status", valueID: status,
					title: L10n.tr(
						"Status: {{name}}",
						["name": status.replacingOccurrences(of: "_", with: " ").capitalized])))
		}
		if let driver = store.driverFilter, let name = directory.name(for: driver) {
			pills.append(ListSearchPill(sectionID: "driver", valueID: driver, title: name))
		}
		return ListSearchFilters(
			catalog: catalog, pills: pills,
			pick: { option in
				Task {
					switch option.sectionID {
					case "type": await store.setType(option.valueID)
					case "status": await store.setStatus(option.valueID)
					default: await store.setDriver(option.valueID)
					}
				}
			},
			remove: { pill in
				Task {
					switch pill.sectionID {
					case "type": await store.setType(nil)
					case "status": await store.setStatus(nil)
					default: await store.setDriver(nil)
					}
				}
			},
			clearAll: {
				Task {
					await store.setStatus(nil)
					await store.setDriver(nil)
					await store.setType(nil)
				}
			})
	}

	// MARK: Asks

	/// Approve / Hold on a row go through the feed's `DecisionService`, so the receipt, Undo and
	/// queued state match what For You shows.
	private var askActions: ObjectAskActions {
		var actions = ObjectAskActions()
		actions.approve = { ask in
			guard let feed, let entry = feed.entries.first(where: { $0.id == ask.objectId }) else { return }
			withAnimation(reduceMotion ? nil : MaskinMotion.standard) {
				if let option = ask.approveOption {
					feed.choose(option, on: entry.card)
				} else {
					feed.reply("Approved", on: entry.card)
				}
			}
		}
		actions.hold = { ask, reason in
			guard let feed, let entry = feed.entries.first(where: { $0.id == ask.objectId }) else { return }
			withAnimation(reduceMotion ? nil : MaskinMotion.standard) {
				if let reason, !reason.isEmpty {
					feed.reply("Hold: \(reason)", on: entry.card)
				} else if let option = ask.holdOption {
					feed.choose(option, on: entry.card)
				} else {
					feed.reply("Hold", on: entry.card)
				}
			}
		}
		actions.undo = { ask in
			guard let feed, let entry = feed.entries.first(where: { $0.id == ask.objectId }) else { return }
			withAnimation(reduceMotion ? nil : MaskinMotion.standard) { _ = feed.undo(entry.card) }
		}
		return actions
	}

	private var stack: some View {
		NavigationStack(path: $path) {
			ObjectsListView(
				store: store, board: board, selection: nil, zoomNamespace: zoom, picking: picking, intents: intents,
				askActions: askActions, onOpen: { path.append(ObjectRoute(id: $0)) },
				files: filesStore, onOpenFile: { openFile = PresentedID(id: $0) },
				onSearchEverything: { words in
					runtime?.searchEverything(.init(words: words, scopes: store.typeFilter == nil ? [] : [.objects], itemType: store.typeFilter))
				})
				.shellToolbar(environment: environment, title: nil, actions: shellActions)
				.pageSearch(
					text: $searchText, isPresented: $searchPresented, prompt: ListSearchKind.items.placeholder,
					filters: searchFilters)
				// Filters this page only; closing the field clears the filter.
				.onChange(of: searchText) { _, text in
					Task {
						// A half-typed "@word" is a menu, not a search.
						let words = ListSearchMenu.textAfterPicking(text)
						await store.setSearch(words)
						await filesStore.setQuery(words)
					}
				}
				.sheet(item: $openFile) { file in
					DetailSheet { FileScreen(environment: environment, fileId: file.id) }
				}
				.onChange(of: searchPresented) { _, open in if !open, !searchText.isEmpty { searchText = "" } }
				.sheet(isPresented: $showDisplay) {
					ObjectsDisplaySheet(store: store, picking: picking, intents: intents)
				}
				.navigationDestination(for: ObjectRoute.self) { route in
					detail(route, onOpen: { path.append(ObjectRoute(id: $0)) }, onClose: { path.removeLast() })
					.zoomDestination(id: route.id, in: zoom)
					.hidesPadBar()
				}
		}
	}

	private func detail(
		_ route: ObjectRoute, onOpen: @escaping (String) -> Void, onClose: @escaping () -> Void
	) -> some View {
		ObjectDetailScreen(
			services: services, objectId: route.id,
			preload: store.objects.first { $0.id == route.id }, listStore: store,
			onOpenObject: onOpen, onClose: onClose,
			decision: ObjectDecisionSection(environment: services.environment, objectId: route.id))
		// Arrow-only back button on anything pushed from here (object → object).
		.backChevronOnly()
	}
}
