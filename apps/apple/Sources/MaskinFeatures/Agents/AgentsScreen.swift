import MaskinAPI
import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The Agents tab. A `NavigationSplitView`: list + detail side by side on iPad and Mac, a push
/// stack on iPhone. Owns its navigation and applies the shell toolbar.
public struct AgentsScreen: View {
	private let environment: AppEnvironment

	public init(environment: AppEnvironment) {
		self.environment = environment
	}

	public var body: some View {
		if let workspaceID = environment.workspaceId {
			// Rebuilt per workspace so no agent from the previous one lingers.
			AgentsContainer(environment: environment, workspaceID: workspaceID)
				.id(workspaceID)
		} else {
			StandaloneStack {
				EmptyState(symbol: "person.2", title: L10n.tr("Choose a workspace"))
					.shellToolbar(environment: environment, title: L10n.tr("Agents"), actions: ShellActions())
			}
		}
	}
}

/// One agent's detail on its own, for other screens to navigate to (a chat participant, a
/// session's owner). Wrap in the caller's navigation; pushes nothing itself.
public struct AgentDetailScreen: View {
	private let environment: AppEnvironment
	private let agentId: String
	@Environment(\.dismiss) private var dismiss

	public init(environment: AppEnvironment, agentId: String) {
		self.environment = environment
		self.agentId = agentId
	}

	public var body: some View {
		AgentDetailHost(environment: environment, agentID: agentId) { dismiss() }
			.id("\(environment.workspaceId ?? "")/\(agentId)")
	}
}

private struct AgentsContainer: View {
	let environment: AppEnvironment
	@State private var store: AgentsStore
	/// Orders the search results by the server's best match while words are typed.
	@State private var rank: PageSearchRank
	@State private var selection: String?
	@State private var search = ""
	/// The Display choices (sort, group, filters, shown lines). The chips above the list write
	/// the status and team filters; the Display sheet reads and writes all of it.
	@State private var display = AgentsDisplay.default
	@State private var showDisplay = false
	@Namespace private var zoom
	@Environment(\.isPushedInHostStack) private var pushed
	@Environment(AppRuntime.self) private var runtime: AppRuntime?

	init(environment: AppEnvironment, workspaceID: String) {
		self.environment = environment
		_store = State(
			initialValue: AgentsStore(
				api: APIAgentsSource(client: environment.client, workspaceID: workspaceID),
				events: environment.events, cache: environment.snapshotCache))
		_rank = State(
			initialValue: PageSearchRank(
				remote: APISearchRemote(
					client: environment.client, baseURL: environment.baseURL, clientSource: environment.clientSource,
					credentials: environment.auth.credentialsProvider),
				type: .agent))
	}

	var body: some View {
		Group { if pushed { pushedBody } else { splitBody } }
			.sheet(isPresented: $showDisplay) { AgentsDisplaySheet(store: store, display: $display) }
			.onChange(of: search) { _, text in rank.update(text: text) }
	}

	/// Pushed onto the profile sheet's stack: the list, with an agent's detail pushed on top.
	private var pushedBody: some View {
		AgentListView(
			store: store, selection: $selection, search: $search, display: $display,
			isLive: environment.events.connection != .failed, zoomNamespace: zoom,
			onDisplay: displayAction, rank: rank, onSearchEverything: searchEverything
		)
		.shellToolbar(environment: environment, title: L10n.tr("Agents"), actions: ShellActions())
		.navigationDestination(item: $selection) { id in
			AgentDetailHost(environment: environment, agentID: id) {
				store.remove(id: id)
				selection = nil
			}
			.id(id)
		}
		.task { await store.start() }
		.onDisappear { store.stop() }
	}

	private func searchEverything(_ words: String, _ scopes: Set<SearchScope>) {
		runtime?.searchEverything(AppRuntime.PendingSearch(words: words, scopes: scopes))
	}

	private var displayAction: (() -> Void)? { { showDisplay = true } }

	private var splitBody: some View {
		NavigationSplitView {
			AgentListView(
				store: store, selection: $selection, search: $search, display: $display,
				isLive: environment.events.connection != .failed, zoomNamespace: zoom,
				onDisplay: displayAction, showsChevron: false, rank: rank, onSearchEverything: searchEverything
			)
			.shellToolbar(environment: environment, title: L10n.tr("Agents"), actions: ShellActions())
			.navigationSplitViewColumnWidth(min: 300, ideal: 360, max: 440)
		} detail: {
			if let selection {
				AgentDetailHost(environment: environment, agentID: selection) {
					store.remove(id: selection)
					self.selection = nil
				}
				.id(selection)
				.zoomDestination(id: selection, in: zoom)
			} else {
				EmptyState(
					symbol: "person.2", title: L10n.tr("Select an agent"),
					message: L10n.tr("See what each agent is doing and run it on demand."))
			}
		}
		.task { await store.start() }
		.onDisappear { store.stop() }
	}
}

/// Builds the `AgentDetailStore` for one agent and starts it.
private struct AgentDetailHost: View {
	let environment: AppEnvironment
	var onDeleted: () -> Void = {}
	@State private var store: AgentDetailStore
	@State private var flows: [LoopSummary] = []
	@State private var drivenObjects: [WorkObject] = []
	@State private var triggers: TriggersStore
	private let loopsAPI: APILoopsSource?
	private let agentID: String

	init(environment: AppEnvironment, agentID: String, onDeleted: @escaping () -> Void = {}) {
		self.environment = environment
		self.onDeleted = onDeleted
		self.agentID = agentID
		loopsAPI = environment.workspaceId.map { APILoopsSource(client: environment.client, workspaceID: $0) }
		_triggers = State(
			initialValue: TriggersStore(
				api: APITriggersSource(client: environment.client, workspaceID: environment.workspaceId ?? ""),
				events: environment.events, cache: environment.snapshotCache))
		_store = State(
			initialValue: AgentDetailStore(
				agentID: agentID,
				api: APIAgentsSource(client: environment.client, workspaceID: environment.workspaceId ?? ""),
				events: environment.events))
	}

	/// Every item a run on screen is for, so each is looked up once.
	private var itemIDs: [String] {
		var seen = Set<String>()
		let ids = store.workload.itemIDs + store.visibleRecent.compactMap(\.initiatedFromObjectID)
		return ids.filter { seen.insert($0).inserted }
	}

	private func itemInfo(_ id: String) -> AgentItemInfo? {
		guard let linked = LinkedItemStores.store(for: environment),
			case .object(let object)? = linked.item(for: LinkedTarget(kind: .object, uuid: id))
		else { return nil }
		return AgentItemInfo(kind: object.kindLabel, title: object.title ?? L10n.tr("Untitled"))
	}

	var body: some View {
		AgentDetailView(
			store: store, onDeleted: onDeleted, flows: flows, triggers: triggers, objects: drivenObjects,
			itemInfo: itemInfo
		)
			.task { await store.start() }
			.task(id: itemIDs) {
				// The names of the items the runs are for: best-effort, a run without a name shows its prompt.
				guard let linked = LinkedItemStores.store(for: environment), !itemIDs.isEmpty else { return }
				await linked.resolve(itemIDs.map { LinkedTarget(kind: .object, uuid: $0) })
			}
			.task { await triggers.start() }
			.task {
				// Flows the agent works in: a best-effort read, so a failure just hides the card.
				guard let all = try? await loopsAPI?.loops() else { return }
				flows = all.filter { $0.agentIDs.contains(agentID) }
			}
			.task {
				// The objects this agent drives: also best-effort, an empty tab on failure.
				let query = ObjectsQuery(driver: agentID, limit: ServerLimits.maxPageSize, sort: .updated)
				drivenObjects = (try? await ObjectsServices(environment: environment).remote.list(query)) ?? []
			}
			.onDisappear {
				store.stop()
				triggers.stop()
			}
	}
}
