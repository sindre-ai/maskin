import MaskinCore
import Observation
import SwiftUI

/// The signed-in app's long-lived state, created once by `RootView` and shared through the SwiftUI
/// environment: the deep-link router, the optional push registrar, and
/// what the shell is presenting (selected tab, object sheet, requested chat).
@MainActor
@Observable
public final class AppRuntime {
	/// An object shown in a sheet over whatever tab is selected.
	public struct ObjectPresentation: Identifiable, Equatable, Sendable {
		public var id: String
		public init(id: String) { self.id = id }
	}

	public let environment: AppEnvironment
	/// The flags resolved for the signed-in actor; reloaded on every sign-in and workspace change.
	public let featureFlags: FeatureFlagStore
	public let router: DeepLinkRouter
	public let push: PushRegistrar?
	/// The in-app pre-prompt before the system's notification prompt. Nil without a registrar.
	public let notificationPrompt: NotificationPromptCoordinator?
	/// The signed-in actor's push preferences; nil while signed out.
	public private(set) var notificationPreferences: NotificationPreferencesStore?
	@ObservationIgnored private let preferencesAPI: (any NotificationPreferencesAPI)?
	/// Keeps the contact names and numbers file for the phone's caller ID current. Nil when this
	/// build isn't signed with the App Group.
	@ObservationIgnored private let callerID: CallerIDRefresher?
	/// The phone's own on or off answer for Caller ID, and how many numbers the file holds. Asks the
	/// phone to load the file again after it changes.
	public let callerIDStatus = CallerIDStatusStore(
		directory: SystemCallDirectory(), countLoaded: { FileCallerIDListStore.shared()?.load()?.count ?? 0 })

	/// Words and filters a list's "Search everything" row hands to the Search tab. The tab applies
	/// them when it appears and clears this.
	public struct PendingSearch: Equatable, Sendable {
		public var words: String
		public var scopes: Set<SearchScope>
		public var itemType: String?
		public init(words: String, scopes: Set<SearchScope> = [], itemType: String? = nil) {
			self.words = words
			self.scopes = scopes
			self.itemType = itemType
		}
	}

	var pendingSearch: PendingSearch?

	/// Opens the Search tab on what a list had typed and picked.
	func searchEverything(_ pending: PendingSearch) {
		pendingSearch = pending
		selectedTab = .search
	}

	/// The tab on screen. (Notification permission is NOT asked on a tab change: it waits for a
	/// moment of value, see `valueMomentSeen()`.)
	var selectedTab: ShellTab = .forYou {
		didSet {
			// Two entries of the tab bar are not tabs: the detached "+" starts a chat with the Chief of
			// Staff, and Search opens as a sheet (also reachable from the profile sheet). Neither stays
			// selected, so the tab you were on stays on screen.
			switch selectedTab {
			case .search:
				selectedTab = oldValue
				presentation = .search
			case .newChat:
				selectedTab = oldValue
				requestChiefChat()
			default: break
			}
		}
	}

	/// Set by the tab bar's "+"; `ChatsScreen` takes it and resets it to false: a new chat with the
	/// workspace's Chief of Staff in the new-chat sheet.
	public var chiefChatRequested = false

	/// Opens Chats and asks it for a new chat with the Chief of Staff.
	func requestChiefChat() {
		presentation = nil
		selectedTab = .chats
		chiefChatRequested = true
	}

	/// A chat or flow room is open in the Chats tab. `ChatsScreen` sets it; the iPad's landscape
	/// sidebar folds to icons while it is true and Chats is on show.
	var chatIsOpen = false

	/// The Team filter pill the tab bar carries as its bottom accessory (iPhone, iOS 26.1+).
	let teamPill = TeamPillModel()

	/// The workspace switcher sheet, asked for by the iPad avatar menu. `MainShell` shows it.
	var showWorkspaceSwitcher = false

	/// iPad portrait: a chat is open beside the chat list. `ChatsScreen` sets it; the bottom bar
	/// reads it to shrink to icons under the list.
	var chatOpenBesideList = false

	/// Screens on top of a tab's root (a pushed detail, the New conversation sheet) that take the
	/// iPad bottom bar away while they show. See `View.hidesPadBar(_:)`.
	var padBarHiders: Set<UUID> = []

	/// What the shell shows in its ONE sheet. A single value (not a flag per sheet) so two
	/// presentations requested in the same tick (a tap that opens an object) replace each
	/// other deterministically instead of racing, and the sheet can't outlive its workspace.
	public enum Presentation: Identifiable, Equatable, Sendable {
		case object(String)
		case agent(String)
		case file(String)
		/// The triggers sheet, on one trigger, or on the list when nil.
		case triggers(String?)
		case session(String)
		/// The Why page of one item, or the list of recent gate decisions when nil.
		case why(String?)
		case profile
		case files
		case agents
		case settings
		case search

		public var id: String {
			switch self {
			case .object(let id): "object:\(id)"
			case .agent(let id): "agent:\(id)"
			case .file(let id): "file:\(id)"
			case .triggers(let id): "triggers:\(id ?? "")"
			case .session(let id): "session:\(id)"
			case .why(let id): "why:\(id ?? "")"
			case .profile: "profile"
			case .files: "files"
			case .agents: "agents"
			case .settings: "settings"
			case .search: "search"
			}
		}
	}

	/// The sheet currently requested.
	public var presentation: Presentation?

	// Per-sheet accessors over `presentation` (the surface existing callers and tests use).
	public var presentedObject: ObjectPresentation? {
		get { if case .object(let id) = presentation { ObjectPresentation(id: id) } else { nil } }
		set { presentation = newValue.map { .object($0.id) } ?? clearing(.object) }
	}
	public var presentedAgentId: String? {
		get { if case .agent(let id) = presentation { id } else { nil } }
		set { presentation = newValue.map { .agent($0) } ?? clearing(.agent) }
	}
	public var presentedFileId: String? {
		get { if case .file(let id) = presentation { id } else { nil } }
		set { presentation = newValue.map { .file($0) } ?? clearing(.file) }
	}
	public var showSettings: Bool {
		get { presentation == .settings }
		set { presentation = newValue ? .settings : clearing(.settings) }
	}
	public var showAgents: Bool {
		get { presentation == .agents }
		set { presentation = newValue ? .agents : clearing(.agents) }
	}
	public var showFiles: Bool {
		get { presentation == .files }
		set { presentation = newValue ? .files : clearing(.files) }
	}
	public var showProfile: Bool {
		get { presentation == .profile }
		set { presentation = newValue ? .profile : clearing(.profile) }
	}

	private enum Kind { case object, agent, file, triggers, session, files, agents, settings, profile }

	/// Closing one kind of sheet must not close a DIFFERENT one that replaced it meanwhile.
	private func clearing(_ kind: Kind) -> Presentation? {
		switch (kind, presentation) {
		case (.object, .object), (.agent, .agent), (.file, .file), (.triggers, .triggers), (.session, .session), (.settings, .settings),
			(.profile, .profile), (.files, .files), (.agents, .agents):
			return nil
		default:
			return presentation
		}
	}

	/// The object open in For you's detail column at regular width (iPad, Mac). Compact width opens
	/// objects in a sheet instead, so this stays nil there.
	public var forYouSelection: String?

	/// Set by a chat link; `ChatsScreen` takes it and resets it to nil.
	public var requestedConversationId: String?
	/// Set by a loop link; the Flows tab takes it, opens that loop and resets it to nil.
	public var requestedLoopId: String?
	/// A thread push or link names the root message to open inside the requested chat. `ChatThreadView`
	/// takes it once that chat is on screen and resets it to nil.
	public var requestedThreadRoot: ThreadRequest?

	public struct ThreadRequest: Equatable, Sendable {
		public let conversationId: String
		public let rootId: Int
	}

	/// Agents and loops are built by talking, never by filling in a form. Screens that used to offer
	/// a builder form call `buildInChat(_:)`; `ChatsScreen` takes the draft and opens a new chat
	/// with it filled in, so the person picks who to build with. Reset to nil once taken.
	public struct ChatDraft: Equatable, Identifiable, Sendable {
		public let id = UUID()
		public let text: String
	}
	public var chatDraft: ChatDraft?

	/// Set by the New conversation command (⌘N) from any tab; `ChatsScreen` takes it, resets it to
	/// false and presents its new-conversation sheet.
	public var newConversationRequested = false

	/// Open the new-conversation sheet on the Team tab, whichever tab the person is on.
	public func requestNewConversation() {
		presentation = nil
		selectedTab = .chats
		newConversationRequested = true
	}

	/// A chat with one agent started from its page. `ChatsScreen` takes it and resets it to nil:
	/// a new conversation with the agent (the composer sheet), or straight into a live call.
	public struct AgentChatRequest: Equatable, Identifiable, Sendable {
		public let id = UUID()
		public let agent: ChatParticipant
		public let live: Bool
		/// Text for the new chat's message box (item detail's Message mode).
		public let draft: String
		/// Where it started, for `chat_session_started`.
		public let entryPoint: String
	}
	public var agentChatRequest: AgentChatRequest?

	public func startChat(
		with agent: ChatParticipant, live: Bool = false, draft: String = "", entryPoint: String = "agent_one_shot"
	) {
		presentation = nil
		selectedTab = .chats
		agentChatRequest = AgentChatRequest(agent: agent, live: live, draft: draft, entryPoint: entryPoint)
	}

	public func buildInChat(_ text: String) {
		presentation = nil
		selectedTab = .chats
		chatDraft = ChatDraft(text: text)
	}

	/// "Create view with agent": the Design Studio agent for the selected workspace, refreshed by
	/// `sync()` once the flag is on.
	public let createView: CreateViewStore

	/// Design Studio, when the "Create view with agent" item should show: the person can
	/// write (not a viewer) and the workspace has the agent. Nil hides the item.
	public var createViewAgent: ChatParticipant? {
		let role = environment.workspaces.workspaces.first { $0.id == environment.workspaceId }?.role
		return createView.agent(forRole: role)
	}

	/// Opens a new chat with Design Studio, the first message filled in and not sent.
	public func startCreateView(_ scope: CreateViewScope) {
		guard let agent = createViewAgent else { return }
		startChat(with: agent, draft: CreateViewMessage.text(for: scope), entryPoint: CreateViewMessage.entryPoint)
	}

	public private(set) var isSigningOut = false

	/// Keeps data current: refetch on returning to the app, connectivity (for the global offline
	/// banner) and replaying queued writes when the network is back. Built once a session is active;
	/// observed, so the banner appears as soon as it exists.
	public private(set) var syncCoordinator: SyncCoordinator?
	@ObservationIgnored private var syncActorId: String?
	@ObservationIgnored private var shareDrain: Task<Void, Never>?
	/// `true` until the coordinator says otherwise (no banner before we know).
	public var isOnline: Bool { syncCoordinator?.isOnline ?? true }

	@ObservationIgnored private var lastSyncedWorkspaceId: String?
	@ObservationIgnored private let signOutTimeout: Duration
	@ObservationIgnored private let forYouDirectory: URL?
	@ObservationIgnored private var forYouRuntime: ForYouRuntime?
	/// Keeps delivered pushes and the icon badge in step with what is still pending. Nil off iOS,
	/// or with nothing to badge.
	@ObservationIgnored private let deliveredSync: DeliveredNotificationSync?

	public init(
		environment: AppEnvironment, push: PushRegistrar? = nil,
		router: DeepLinkRouter? = nil,
		signOutTimeout: Duration = .seconds(3), forYouDirectory: URL? = nil,
		promptStorage: any NotificationPromptStorage = UserDefaultsNotificationPromptStorage(),
		preferencesAPI: (any NotificationPreferencesAPI)? = nil,
		deliveredSync: DeliveredNotificationSync? = nil
	) {
		self.forYouDirectory = forYouDirectory
		self.preferencesAPI = preferencesAPI
		self.notificationPrompt = push.map {
			NotificationPromptCoordinator(policy: NotificationPromptPolicy(storage: promptStorage), push: $0)
		}
		self.environment = environment
		self.callerID = FileCallerIDListStore.shared().map { store in
			CallerIDRefresher(
				source: RemoteCallerIDContactSource(
					remote: APIObjectsRemote(client: environment.client, credentials: environment.auth.credentialsProvider)),
				store: store, marker: UserDefaultsCallerIDRefreshMarker())
		}
		self.featureFlags = FeatureFlagStore(api: APIFeatureFlagsSource(client: environment.client))
		self.createView = CreateViewStore(source: APICreateViewSource(client: environment.client))
		self.push = push
		self.router = router ?? DeepLinkRouter(environment: environment)
		self.signOutTimeout = signOutTimeout
		self.deliveredSync = deliveredSync ?? Self.makeDeliveredSync(environment: environment, push: push)
	}

	private static func makeDeliveredSync(
		environment: AppEnvironment, push: PushRegistrar?
	) -> DeliveredNotificationSync? {
		#if os(iOS)
			guard let push else { return nil }
			return DeliveredNotificationSync(
				center: SystemDeliveredNotificationCenter(),
				pending: APIPendingNotificationSource(client: environment.client),
				workspaceId: { [environment] in environment.workspaceId },
				setBadge: { [push] in push.setBadge($0) })
		#else
			return nil
		#endif
	}

	// MARK: For You

	/// The For You runtime (outbox, decisions, feed) for the signed-in actor. Built on first use
	/// and kept until the actor changes or the session ends, so views just read it and never
	/// construct anything. With nobody signed in it returns an inert one that is not retained: a
	/// view that re-renders mid-sign-out gets something to hold without starting listeners or
	/// touching any account's queue.
	public var forYou: ForYouRuntime {
		let actorId = environment.auth.session?.actorId
		if let existing = forYouRuntime {
			if existing.actorId == actorId { return existing }
			// Different actor (or none): stop it but leave its queue on disk for its owner.
			existing.stop()
			forYouRuntime = nil
		}
		guard actorId != nil else {
			return ForYouRuntime.make(environment: environment, directory: forYouDirectory, start: false)
		}
		let runtime = ForYouRuntime.make(environment: environment, directory: forYouDirectory)
		// Answering or dismissing a card here also drops its push from the lock screen.
		runtime.store.onCardHandled = { [weak self] objectId in
			Task { await self?.deliveredSync?.cardHandled(objectId: objectId) }
		}
		forYouRuntime = runtime
		return runtime
	}

	// MARK: Mentions

	@ObservationIgnored private var rosterProvider: MentionRosterProvider?

	/// Who `@` offers in any composer, for the selected workspace. Built on first use and rebuilt
	/// when the workspace changes. Nil with no workspace.
	func mentionRoster() -> MentionRosterProvider? {
		guard let workspaceID = environment.workspaceId else { return nil }
		if let rosterProvider, rosterProvider.workspaceID == workspaceID { return rosterProvider }
		let provider = MentionRosterProvider(environment: environment, workspaceID: workspaceID)
		rosterProvider = provider
		return provider
	}

	// MARK: Stories

	@ObservationIgnored private var storiesProvider = StoriesProvider()

	/// The briefing and page cards for the selected workspace, shared by For you and the loop pages
	/// so each page is fetched once. Nil with no workspace.
	func storiesStore() -> StoriesStore? { storiesProvider.store(for: environment) }

	// MARK: Workspace sync

	/// What `RootView` keys its sync task on: any change re-points the shell and gives a held
	/// deep link another chance (the workspace list may just have loaded, or the user just
	/// signed in).
	struct SyncKey: Hashable {
		var signedIn: Bool
		var workspaceId: String?
		var workspacesLoaded: Bool
	}

	var syncKey: SyncKey {
		SyncKey(
			signedIn: environment.auth.session != nil, workspaceId: environment.workspaceId,
			workspacesLoaded: environment.workspaces.phase == .loaded)
	}

	func sync() {
		guard environment.auth.session != nil else {
			if !isSigningOut { sessionEnded() }
			lastSyncedWorkspaceId = nil
			return
		}
		// Anything open (an object, an agent, a file, a thread) belongs to the OLD workspace and
		// would fetch with the new one's header and 404. Settings is workspace
		// scoped but rebuild themselves, so only the id-addressed sheets are dropped.
		if let previous = lastSyncedWorkspaceId, previous != environment.workspaceId {
			switch presentation {
			case .object, .agent, .file, .triggers, .session, .profile: presentation = nil
			default: break
			}
			requestedConversationId = nil
			requestedLoopId = nil
			requestedThreadRoot = nil
			forYouSelection = nil
			// Switching workspace starts over on For you; a link that caused the switch then
			// selects its own tab (`handlePendingLink` below).
			selectedTab = .forYou
		}
		lastSyncedWorkspaceId = environment.workspaceId
		Task { [workspaceID = environment.workspaceId] in
			await featureFlags.load()
			await createView.load(workspaceID: workspaceID)
			if featureFlags.isEnabled(FeatureFlagID.iosShareSuggestions) {
				await ShareSuggestions.refresh(environment: environment)
			}
		}
		// Start the chat runtime now (not when the Chats tab first appears) so messages queued
		// offline, or before the app was last killed, replay as soon as the user is signed in.
		_ = ChatsRuntime.shared(environment: environment)
		ensureSyncCoordinator()
		router.evaluate()
		handlePendingLink()
	}

	/// One coordinator per signed-in actor: created on first sync, rebuilt if the actor changes.
	private func ensureSyncCoordinator() {
		let actorId = environment.auth.session?.actorId
		if syncCoordinator != nil, syncActorId == actorId { return }
		syncCoordinator?.stop()
		let coordinator = SyncCoordinator(events: environment.events, outbox: forYou.outbox)
		coordinator.start()
		syncCoordinator = coordinator
		syncActorId = actorId
	}

	private func stopSyncCoordinator() {
		syncCoordinator?.stop()
		syncCoordinator = nil
		syncActorId = nil
	}

	/// Map the app's scene phase onto the coordinator, and tell the chat outbox too (the For You
	/// outbox is driven by the coordinator itself).
	public func scenePhaseChanged(_ phase: SyncScenePhase) {
		syncCoordinator?.scenePhaseChanged(phase)
		// Signed in or not: a pending push unregister is finished on every foreground.
		if phase == .active { Task { await push?.foregrounded() } }
		if phase == .active, let session = environment.auth.session {
			Task { await deliveredSync?.reconcile() }
			Task { await syncTimezone() }
			ChatsRuntime.shared(environment: environment).outbox.appDidBecomeActive()
			drainShareQueue(apiKey: session.apiKey)
			// Needs a workspace to read contacts from. Skips itself when it ran in the last 24 hours.
			if session.workspaceId?.isEmpty == false {
				Task {
					await refreshCallerID(force: false)
					await callerIDStatus.reportStatus(to: .shared)
				}
			}
		}
	}

	/// Rebuilds the caller ID file when it is due (always, when `force`), and asks the phone to load
	/// it when it was rewritten. A skipped or failed rebuild leaves the file, and the phone, alone.
	func refreshCallerID(force: Bool) async {
		guard let callerID else { return await callerIDStatus.refreshStatus() }
		if case .refreshed = await callerID.refresh(force: force) {
			await callerIDStatus.reloadPhone()
		} else {
			await callerIDStatus.refreshStatus()
		}
	}

	/// Sends what the share extension parked while offline. One drain at a time; the queue is
	/// idempotent, so a drain interrupted by the app being suspended just resumes next time.
	private func drainShareQueue(apiKey: String) {
		guard shareDrain == nil, let queue = ShareQueue.shared(), !queue.pending().isEmpty else { return }
		let baseURL = environment.baseURL
		shareDrain = Task { [weak self] in
			let drainer = ShareQueueDrainer(queue: queue) { ShareSession.remote(baseURL: baseURL, credentials: $0) }
			_ = await drainer.drain(apiKey: apiKey)
			self?.shareDrain = nil
		}
	}

	/// The session ended without the user signing out (the server rejected the key). Stops
	/// everything that was following the old session but, unlike `signOut()`, keeps the user's
	/// queued writes on disk: they replay if the same actor signs in again. Idempotent.
	func sessionEnded() {
		forYouRuntime?.stop()
		forYouRuntime = nil
		notificationPreferences = nil
		featureFlags.reset()
		rosterProvider = nil
		storiesProvider = StoriesProvider()
		createView.reset()
		stopSyncCoordinator()
		router.reset()
		environment.workspaces.reset()
		environment.events.disconnect()
		presentation = nil
		requestedConversationId = nil
		requestedLoopId = nil
		requestedThreadRoot = nil
		forYouSelection = nil
		selectedTab = .forYou
		FileStore.clearExports()
		// Other people's numbers must not outlive the session.
		Task {
			await callerID?.wipe()
			await callerIDStatus.reloadPhone()
		}
	}

	/// The signed-in actor changed (`nil` = signed out): keep the push token registered for them.
	/// Never prompts: an already-authorized device re-registers silently, everyone else is asked
	/// later, at `requestPushPermission()`.
	func actorChanged(_ actorId: String?) async {
		await push?.actorChanged(actorId)
		if actorId == nil {
			notificationPreferences = nil
		} else {
			if notificationPreferences == nil { notificationPreferences = makePreferencesStore() }
			// Never blocks sign-in: a failure here just waits for the next foreground.
			Task { await syncTimezone() }
		}
	}

	private func makePreferencesStore() -> NotificationPreferencesStore {
		let environment = environment
		let api =
			preferencesAPI
			?? APINotificationPreferencesSource(
				client: environment.client, baseURL: environment.baseURL,
				clientSource: environment.clientSource, credentials: environment.auth.credentialsProvider)
		return NotificationPreferencesStore(api: api)
	}

	/// Tell the server this device's timezone if it differs from what it has (the briefing is
	/// scheduled in it). Silent on failure; runs again at the next foreground or timezone change.
	func syncTimezone() async {
		guard environment.auth.session != nil, let store = notificationPreferences else { return }
		await store.syncTimezone(TimeZone.current.identifier)
	}

	/// `NSSystemTimeZoneDidChange`: the process caches `TimeZone.current`, so reset it first.
	public func timeZoneDidChange() {
		NSTimeZone.resetSystemTimeZone()
		Task { await syncTimezone() }
	}

	/// An agent's decision or reply has just been shown for the first time: the one good moment to
	/// explain what notifications are for. The pre-prompt appears only when no other sheet is open.
	public func valueMomentSeen() {
		guard environment.auth.session != nil, let prompt = notificationPrompt else { return }
		let canPresent = presentation == nil
		Task { await prompt.valueMoment(canPresent: canPresent) }
	}

	/// Ask for notification permission (the OS prompt shows only while undecided; a denied user is
	/// never re-prompted). Reached from the pre-prompt sheet's "Turn on notifications" and from the
	/// Notifications page's own button, never cold: asking before the person has seen what an agent
	/// can ask of them gets reflexively denied, and a denial is permanent.
	public func requestPushPermission() async {
		guard environment.auth.session != nil else { return }
		await push?.requestAuthorization()
	}

	/// Take handled pushes off the lock screen and set the icon badge to the pending count. Runs at
	/// launch and on every foreground; signed out, there is nothing pending to show.
	func updateBadge() async {
		guard environment.auth.session != nil else {
			push?.setBadge(0)
			return
		}
		await deliveredSync?.reconcile()
	}

	/// A chat's people have loaded: a one-to-one with an agent makes that agent a share suggestion.
	func chatParticipantsLoaded(_ participants: [ChatParticipant], selfID: String) {
		guard featureFlags.isEnabled(FeatureFlagID.iosShareSuggestions), let workspaceId = environment.workspaceId
		else { return }
		let others = participants.filter { $0.id != selfID }
		guard others.count == 1, let agent = others.first, agent.kind == .agent else { return }
		ShareSuggestions.chatted(agentID: agent.id, name: agent.name, workspaceId: workspaceId)
	}

	/// The person opened a chat: its pushes are read.
	func chatOpened(_ conversationId: String) {
		Task { await deliveredSync?.chatOpened(conversationId: conversationId) }
	}

	// MARK: Deep links

	/// Offer a URL to the router. `true` if it was a Maskin link (accepted or held).
	@discardableResult
	public func open(_ url: URL) -> Bool {
		let accepted = router.open(url)
		handlePendingLink()
		return accepted
	}

	/// Take a link the router has resolved (workspace already switched) and present it.
	public func handlePendingLink() {
		if let link = router.consume() { present(link) }
	}

	/// Where each kind of link lands. Objects open in a sheet (own navigation stack) over the
	/// current tab; chats select the Chats tab and request the thread; the old inbox link lands on For You.
	public func present(_ link: DeepLink) {
		switch link {
		case .object(_, let id):
			presentation = .object(id)
		case .chat(_, let id):
			openChat(id)
		case .thread(_, let id, let rootId):
			presentation = nil
			selectedTab = .chats
			requestedConversationId = id
			requestedThreadRoot = ThreadRequest(conversationId: id, rootId: rootId)
		case .file(_, let id):
			openFile(id)
		case .notifications:
			// The old inbox link: its replacement is the For You tab.
			openForYou()
		case .agents:
			presentation = .agents
		case .agent(_, let id):
			presentedAgentId = id
		case .loop(_, let id):
			openLoop(id)
		case .trigger(_, let id):
			openTrigger(id)
		case .session(_, let id):
			presentation = .session(id)
		case .why(_, let id):
			// Behind the why-page flag, as on the web: with it off the link opens nothing.
			if featureFlags.isEnabled(FeatureFlagID.whyPage) { presentation = .why(id) }
		case .settings(_, let page):
			settingsRoute = page.map(SettingsRoute.init)
			presentation = .settings
		case .list(_, let kind):
			switch kind {
			case .triggers:
				presentation = .triggers(nil)
			case .loops:
				presentation = nil
				selectedTab = .loops
				requestedLoopId = nil
			case .chats:
				presentation = nil
				selectedTab = .chats
				requestedConversationId = nil
				requestedThreadRoot = nil
			}
		}
	}

	/// The Settings page a link named, while Settings is open on it; nil opens the Settings hub.
	var settingsRoute: SettingsRoute?

	/// The code from `maskin://connect?code=`, while Settings is open on the approve page for it.
	public var deviceCode: String?

	/// Opens Settings on "Sign in a device" with the code already typed in.
	public func presentDeviceSignIn(code: String) {
		deviceCode = code
		presentation = .settings
	}

	/// For You and the shell's own surfaces open objects through here.
	public func openObject(_ id: String) {
		presentation = .object(id)
	}

	public func openAgent(_ id: String) { presentedAgentId = id }

	/// Selects the For You tab, closing anything open over it.
	public func openForYou() {
		presentation = nil
		selectedTab = .forYou
	}

	/// A tap on the home screen icon's menu. New message is the new-conversation sheet the ⌘N
	/// command opens; For you is the For You tab. Both act on the workspace that is open.
	public func perform(_ action: HomeScreenQuickAction) {
		switch action {
		case .newMessage: requestNewConversation()
		case .forYou: openForYou()
		}
	}

	/// Selects the Chats tab and asks for the thread.
	public func openChat(_ id: String) {
		presentation = nil
		selectedTab = .chats
		requestedConversationId = id
		requestedThreadRoot = nil
	}
	public func openFile(_ id: String) { presentedFileId = id }

	/// A loop opens on the Flows tab, the way a chat link opens on Chats: the tab takes the request.
	public func openLoop(_ id: String) {
		presentation = nil
		selectedTab = .loops
		requestedLoopId = id
	}

	/// A trigger opens in the triggers sheet, on that trigger.
	public func openTrigger(_ id: String) { presentation = .triggers(id) }

	/// Where a search result lands: objects, agents, files and automations open in a sheet over the
	/// current tab; a chat selects the Chats tab and requests the thread; a person starts a chat.
	public func openSearchResult(_ result: SearchResult) {
		switch result.kind {
		case .object: openObject(result.entityId)
		case .agent: openAgent(result.entityId)
		case .file: openFile(result.entityId)
		case .automation: openTrigger(result.entityId)
		case .person:
			// There is no profile page for a person on the phone: opening one starts a chat with them.
			startChat(
				with: ChatParticipant(id: result.entityId, name: result.title, kind: .human),
				entryPoint: "person_message_row")
		case .chat:
			presentation = nil
			selectedTab = .chats
			requestedConversationId = result.entityId
		}
	}

	/// A user-facing sentence for a link the router refused, or `nil`.
	var rejectionMessage: String? {
		switch router.rejection {
		case .notAMember: L10n.tr("You're not a member of the workspace this link points to.")
		case .unrecognized: L10n.tr("That link isn't something Maskin can open.")
		case nil: nil
		}
	}

	// MARK: Sign-out

	/// The one sign-out path. Order matters:
	/// 1. unregister this device's push token (needs the credentials; bounded, never blocks),
	/// 2. clear credentials, workspaces and the event stream,
	/// 3. discard the user's persisted outbox and cached For You runtime, so queued writes from
	///    this account can never replay as another (deleted by path, so it goes even if the
///    feed never opened this launch),
	/// 4. reset the router and presentation state, and clear the icon badge.
	public func signOut() async {
		guard !isSigningOut else { return }
		isSigningOut = true
		defer { isSigningOut = false }
		let actorId = environment.auth.session?.actorId
		let running = forYouRuntime
		forYouRuntime = nil
		notificationPreferences = nil
		featureFlags.reset()
		createView.reset()
		rosterProvider = nil
		storiesProvider = StoriesProvider()
		if let push {
			await push.signOut(timeout: signOutTimeout) { [environment] in environment.signOut() }
		} else {
			environment.signOut()
		}
		running?.outbox.discardAll()
		ForYouRuntime.deletePersistedOutbox(actorId: actorId, directory: forYouDirectory)
		// Queued chat messages belong to this account and must never replay as another.
		ChatsRuntime.signOut(actorId: actorId)
		// Shares parked by the share extension live in the App Group container; same rule.
		ShareQueue.shared()?.removeAll()
		// The agents offered in the system share sheet are this account's too.
		ShareSuggestions.clear()
		// The names and numbers loaded for the phone's caller ID are this account's too.
		await callerID?.wipe()
		// The file is gone: have the phone drop the names it was holding.
		await callerIDStatus.reloadPhone()
		router.reset()
		presentation = nil
		requestedConversationId = nil
		requestedLoopId = nil
		requestedThreadRoot = nil
		forYouSelection = nil
		selectedTab = .forYou
		// Local traces of this account: what they searched for and files they exported to share.
		SearchRecents.clearAll()
		FileStore.clearExports()
		AttachmentDownloader.clearAll()
		stopSyncCoordinator()
		// The cached copy of this account's data (feed, objects...) goes with the session.
		DiskCache.clearAll()
		push?.setBadge(0)
	}
}
