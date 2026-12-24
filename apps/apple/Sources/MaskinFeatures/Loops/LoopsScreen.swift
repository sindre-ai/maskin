import MaskinAPI
import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The Flows tab: installed flows of agents. A `NavigationSplitView` — list and detail side by side
/// on iPad and Mac, a push stack on iPhone. Owns its navigation and applies the shell toolbar.
/// Triggers are not here: they open from the profile sheet (or from a flow's detail).
public struct LoopsScreen: View {
	private let environment: AppEnvironment
	/// A loop link asks for a flow by id; the screen opens it and resets this to nil.
	@Binding private var requestedLoopId: String?

	public init(environment: AppEnvironment, requestedLoopId: Binding<String?> = .constant(nil)) {
		self.environment = environment
		_requestedLoopId = requestedLoopId
	}

	public var body: some View {
		if let workspaceID = environment.workspaceId {
			// Rebuilt per workspace so nothing from the previous one lingers.
			LoopsContainer(environment: environment, workspaceID: workspaceID, requestedLoopId: $requestedLoopId)
				.id(workspaceID)
		} else {
			NavigationStack {
				EmptyState(symbol: "arrow.triangle.2.circlepath", title: L10n.tr("Choose a workspace"))
					.shellToolbar(environment: environment, title: "Flows")
			}
		}
	}
}

private struct LoopsContainer: View {
	let environment: AppEnvironment
	let workspaceID: String
	@Binding var requestedLoopId: String?
	@State private var loops: LoopsStore
	/// Orders the search results by the server's best match while words are typed.
	@State private var rank: PageSearchRank
	@State private var loopSelection: String?
	@State private var triggersRequest: TriggersRequest?
	@State private var search = ""
	@State private var searchPresented = false
	@Namespace private var zoom
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@State private var showMarketplace = false
	@State private var showDisplay = false
	@Environment(\.horizontalSizeClass) private var sizeClass

	init(environment: AppEnvironment, workspaceID: String, requestedLoopId: Binding<String?>) {
		self.environment = environment
		self.workspaceID = workspaceID
		_requestedLoopId = requestedLoopId
		_loops = State(
			initialValue: LoopsStore(
				api: APILoopsSource(
					client: environment.client, workspaceID: workspaceID,
					// The card's latest update reads each flow's graph through the objects remote.
					objects: APIObjectsRemote(
						client: environment.client, credentials: environment.auth.credentialsProvider)),
				events: environment.events, cache: environment.snapshotCache,
				sortStorage: UserDefaultsLoopsSortStorage(), displayStorage: UserDefaultsLoopsDisplayStorage()))
		_rank = State(
			initialValue: PageSearchRank(
				remote: APISearchRemote(
					client: environment.client, baseURL: environment.baseURL, clientSource: environment.clientSource,
					credentials: environment.auth.credentialsProvider),
				type: .loop))
	}

	var body: some View {
		Group {
			if sizeClass == .regular {
				// Regular width: a 2-3 across card grid; a card pushes the flow full width.
				NavigationStack {
					sidebar
						.navigationDestination(item: $loopSelection) { id in
							pushedDetail(id)
								.hidesPadBar()
						}
				}
			} else {
				NavigationSplitView {
					sidebar
						.navigationSplitViewColumnWidth(min: 300, ideal: 360, max: 440)
				} detail: {
					detail
				}
			}
		}
		.task { await loops.start() }
		// A loop link: open that flow, then clear the request so it fires once.
		.onChange(of: requestedLoopId, initial: true) {
			guard let id = requestedLoopId else { return }
			loopSelection = id
			requestedLoopId = nil
		}
		.onDisappear { loops.stop() }
		.sheet(item: $triggersRequest) { request in
			TriggersSheet(
				environment: environment, workspaceID: workspaceID, initialSelection: request.triggerID)
		}
		.sheet(isPresented: $showMarketplace) {
			MarketplaceSheet(
				environment: environment, workspaceID: workspaceID,
				onInstalled: { Task { await loops.refresh() } },
				onOpenLoop: { id in
					loopSelection = id
					Task { await loops.refresh() }
				})
		}
	}

	/// Loops are built by describing them in chat, never through a form.
	private func buildLoopInChat() {
		runtime?.buildInChat(L10n.tr("I'd like to build a new flow. "))
	}

	private var isLive: Bool { environment.events.connection != .failed }

	private var sidebar: some View {
		LoopsListView(
			store: loops, selection: $loopSelection, search: search, isLive: isLive, isGrid: sizeClass == .regular, zoomNamespace: zoom,
			onNew: { buildLoopInChat() }, rank: rank,
			onSearchEverything: { runtime?.searchEverything(.init(words: $0, scopes: [.flows])) }
		)
		// Search is a button in the top bar that opens into a field and looks only through the
		// flows on this page; it folds back into the button when dismissed.
		.pageSearch(
			text: $search, isPresented: $searchPresented, prompt: ListSearchKind.flows.placeholder, filters: searchFilters)
		// Closing the field can't leave a stale query behind.
		.onChange(of: searchPresented) { if !searchPresented, !search.isEmpty { search = "" } }
		.onChange(of: search) { _, text in rank.update(text: text) }
		// Flows carry no tags, so there is no tag filter bar; Display holds the sort, filter and Summary.
		// iPad with the left bar: it names the screen, so the header row is the actions alone.
		.shellToolbar(
			environment: environment, title: ShellIdiom.hasRail ? nil : "Flows",
			actions: ShellActions(
				// iPhone: no New and no avatar in the bar (the profile opens from the other screens).
				new: ShellIdiom.isPhone ? nil : { buildLoopInChat() }, newLabel: L10n.tr("New flow"),
				displaySymbol: ShellActions.slidersSymbol, displayActive: loops.isDisplayCustomised,
				displayToggle: { showDisplay = true }, hidesAvatar: ShellIdiom.isPhone,
				search: { searchPresented = true }, marketplace: { showMarketplace = true })
		)
		.sheet(isPresented: $showDisplay) { FlowsDisplaySheet(store: loops) }
	}

	/// The pills are the Display filter and the area chip: one state with the list's own controls.
	private var searchFilters: ListSearchFilters {
		var catalog = [
			ListSearchSection(
				id: "show", title: L10n.tr("Show"),
				values: [("needs_you", L10n.tr("Needs you")), ("running", L10n.tr("Running"))])
		]
		if !loops.tags.isEmpty {
			catalog.append(ListSearchSection(id: "area", title: L10n.tr("Area"), values: loops.tags.map { ($0, $0) }))
		}
		var pills: [ListSearchPill] = []
		switch loops.filter {
		case .needsYou: pills.append(ListSearchPill(sectionID: "show", valueID: "needs_you", title: L10n.tr("Show: Needs you")))
		case .running: pills.append(ListSearchPill(sectionID: "show", valueID: "running", title: L10n.tr("Show: Running")))
		case .everything: break
		}
		if let tag = loops.tagFilter { pills.append(ListSearchPill(sectionID: "area", valueID: tag, title: L10n.tr("Area: {{tag}}", ["tag": tag]))) }
		return ListSearchFilters(
			catalog: catalog, pills: pills,
			pick: { option in
				if option.sectionID == "show" { loops.filter = option.valueID == "running" ? .running : .needsYou }
				if option.sectionID == "area" { loops.tagFilter = option.valueID }
			},
			remove: { pill in
				if pill.sectionID == "show" { loops.filter = .everything }
				if pill.sectionID == "area" { loops.tagFilter = nil }
			},
			clearAll: { loops.filter = .everything; loops.tagFilter = nil })
	}

	@ViewBuilder
	private func pushedDetail(_ id: String) -> some View {
		if let loop = loops.loop(id: id) {
			LoopDetailHost(
				environment: environment, workspaceID: workspaceID, loop: loop,
				directory: loops.directory, list: loops, install: loops.installs[id],
				onOpenTrigger: { triggersRequest = TriggersRequest(triggerID: $0) }
			)
			.id(id)
		} else {
			EmptyState(
				symbol: "arrow.triangle.2.circlepath", title: L10n.tr("This flow is gone"),
				message: L10n.tr("It was removed elsewhere."))
		}
	}

	@ViewBuilder
	private var detail: some View {
		if let id = loopSelection, let loop = loops.loop(id: id) {
			LoopDetailHost(
				environment: environment, workspaceID: workspaceID, loop: loop,
				directory: loops.directory, list: loops, install: loops.installs[id],
				onOpenTrigger: { triggersRequest = TriggersRequest(triggerID: $0) }
			)
			.id(id)
			.zoomDestination(id: id, in: zoom)
		} else {
			EmptyState(
				symbol: "arrow.triangle.2.circlepath", title: L10n.tr("Select a flow"),
				message: L10n.tr("See its steps, what the agents did, and pause or resume it."))
		}
	}
}

/// Asks for the triggers sheet over Flows, opened on one trigger.
private struct TriggersRequest: Identifiable {
	let triggerID: String
	var id: String { triggerID }
}

private struct LoopDetailHost: View {
	@State private var store: LoopDetailStore
	let install: LoopInstall?
	let onOpenTrigger: (String) -> Void

	init(
		environment: AppEnvironment, workspaceID: String, loop: LoopSummary,
		directory: ActorDirectory, list: LoopsStore, install: LoopInstall?,
		onOpenTrigger: @escaping (String) -> Void
	) {
		let detail = LoopDetailStore(
			loop: loop, directory: directory,
			api: APILoopsSource(
				client: environment.client, workspaceID: workspaceID,
				objects: APIObjectsRemote(
					client: environment.client, credentials: environment.auth.credentialsProvider),
				files: APIFilesRemote(
					client: environment.client, credentials: environment.auth.credentialsProvider)),
			events: environment.events)
		detail.onDeleted = { [list] id in list.didDelete(id) }
		_store = State(initialValue: detail)
		self.install = install
		self.onOpenTrigger = onOpenTrigger
	}

	var body: some View {
		if store.isGone {
			EmptyState(symbol: "tray", title: L10n.tr("This flow is gone"), message: L10n.tr("It was removed elsewhere."))
		} else {
			LoopDetailView(store: store, install: install, onOpenTrigger: onOpenTrigger)
		}
	}
}

/// The Flows Display sheet: Sort by and Order, the Show filter and the Summary property. Flows carry
/// no tags, so there is no Tags chip. Remembered on this device.
struct FlowsDisplaySheet: View {
	@Bindable var store: LoopsStore

	var body: some View {
		DisplaySheet(canReset: store.isDisplayCustomised, onReset: { store.resetDisplay() }) {
			DisplaySection(title: L10n.tr("Ordering"), showsDivider: false) {
				DisplayChoice(
					label: L10n.tr("Sort by"), options: LoopsSort.allCases.map { ($0, $0.title) },
					selection: $store.sort)
				DisplayChoice(
					label: L10n.tr("Order"), options: [(false, L10n.tr("Normal")), (true, L10n.tr("Reversed"))],
					selection: $store.display.reversed)
			}
			DisplaySection(title: L10n.tr("Filters")) {
				DisplayChoice(
					label: L10n.tr("Show"), options: LoopsFilter.allCases.map { ($0, $0.title) },
					selection: $store.filter)
			}
			DisplaySection(title: L10n.tr("Properties")) {
				DisplayToggles(
					label: L10n.tr("Show"),
					items: [.init(id: "summary", title: L10n.tr("Summary"), isOn: $store.display.showsSummary)])
			}
		}
	}
}
