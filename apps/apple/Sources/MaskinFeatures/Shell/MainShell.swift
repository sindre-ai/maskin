import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The signed-in app: a tab bar on iPhone that becomes a sidebar on iPad and Mac, from one
/// declaration (`.sidebarAdaptable`).
///
/// Four tabs (For you, Team, Flows, Objects) and the trailing round "+" (a chat with the Chief of Staff). No More tab: the
/// avatar on every root screen opens the profile sheet (`ProfileSheet`).
///
/// CONTRACT FOR SCREENS. Each tab hosts a screen taking `AppEnvironment`:
/// `ForYouScreen`, `ChatsScreen`, `LoopsScreen`, `ObjectsScreen`. A screen OWNS its
/// `NavigationStack` (or split view) and applies `.shellToolbar(environment:)` to its root content
/// so its bar items and the profile avatar appear.
public struct MainShell: View {
	private let environment: AppEnvironment
	@Bindable private var runtime: AppRuntime
	@State private var badges = ShellBadges()
	@State private var liveCalls = LiveCallCenter()
	@State private var pictures = ActorPicturesStore()
	/// The offline banner's View: what is waiting to send.
	@State private var showQueue = false
	/// Settings > Advanced > Preview > Show offline banner: draws the banner without losing the connection.
	@AppStorage(StatePreview.offlineKey) private var previewOffline = false
	@Environment(\.scenePhase) private var scenePhase
	@Environment(\.openURL) private var openURL
	/// The workspace signed up through the card step and has no card yet (billing says so). The
	/// card form is on the web: the banner sends the person there.
	@State private var awaitingCard = false

	public init(environment: AppEnvironment, runtime: AppRuntime) {
		self.environment = environment
		self.runtime = runtime
		TabBarBadgeStyle.applyOnce()
	}

	private var analytics: Analytics { .shared }

	private static func trackScreen(_ tab: ShellTab) {
		let area: AnalyticsFeatureArea? =
			switch tab {
			case .forYou: .forYou
			case .chats: .chats
			case .loops: .loopsTriggers
			case .objects: .objects
			case .search: .search
			case .newChat: nil
			}
		// "+" and Search never stay selected; they open a chat and a sheet, counted where they land.
		guard tab != .newChat, tab != .search else { return }
		Analytics.shared.screen(tab.title, area: area)
	}

	public var body: some View {
		Group {
			if #available(iOS 18, macOS 15, *) {
				AdaptiveTabs(environment: environment, runtime: runtime, badges: badges)
			} else {
				TabView(selection: $runtime.selectedTab) {
					ForEach(ShellTab.primary) { tab in
						ShellTabContent(tab: tab, environment: environment, runtime: runtime)
							.tabItem { Label(tab.title, systemImage: tab.systemImage) }
							.badge(tab.badge(runtime: runtime, badges: badges).label.map { Text($0) })
							.tag(tab)
					}
				}
			}
		}
		.environment(runtime)
		.environment(runtime.router)
		.environment(liveCalls)
		.environment(
			\.liveMeeting,
			LiveMeetingPresenter { [environment, liveCalls] request in
				liveCalls.present(request, environment: environment)
			}
		)
		.task(id: environment.workspaceId) {
			Perf.event("shell.task")
			await badges.start(environment: environment)
		}
		// Profile pictures: loaded per workspace and again on return to the app, so one set on the web shows.
		.environment(
			\.actorPictures,
			ActorPictures(
				url: { [pictures] in pictures.url(for: $0) },
				initials: { [pictures] in pictures.initials(for: $0) }))
		.task(id: environment.workspaceId) { await pictures.load(environment: environment) }
		.onChange(of: scenePhase) { _, phase in
			if phase == .active { Task { await pictures.load(environment: environment) } }
		}
		// The trial's card: checked per workspace and again on return to the app, so adding the
		// card on the web clears the banner. Straight after sign-up the card step opens once.
		.task(id: environment.workspaceId) {
			let fresh = environment.auth.takeJustSignedUp()
			await refreshAwaitingCard()
			if fresh, awaitingCard { openCardStep() }
		}
		.onChange(of: scenePhase) { _, phase in
			if phase == .active { Task { await refreshAwaitingCard() } }
		}
		.onAppear {
			// A call keeps running wherever you are; this returns you to its thread.
			liveCalls.openConversation = { [runtime] id in
				runtime.presentation = nil
				runtime.selectedTab = .chats
				runtime.requestedConversationId = id
			}
			// The agent's picture on the call card.
			liveCalls.pictureURL = { [pictures] in pictures.url(for: $0) }
		}
		// While a call runs, every screen where its own panel is not on show carries a pill to get
		// back to it. The pill follows the panel itself, not a marker for which thread is open.
		.safeAreaInset(edge: .bottom, spacing: 0) {
			if let call = liveCalls.current, liveCalls.showsPill {
				LiveCallPill(
					session: call,
					// Back to the call means back to the full-screen call, in its thread.
					onOpen: {
						call.isMinimized = false
						liveCalls.openConversation(call.chat.conversationID)
					},
					onEnd: { liveCalls.end() }
				)
				.padding(.bottom, MaskinSpace.s4)
				.transition(.move(edge: .bottom).combined(with: .opacity))
			}
		}
		.animation(MaskinMotion.standard, value: liveCalls.current != nil)
		.alert(
			"Can't start the call", isPresented: Binding(get: { liveCalls.problem != nil }, set: { if !$0 { liveCalls.problem = nil } }),
			actions: { Button("OK", role: .cancel) {} }, message: { Text(liveCalls.problem ?? "") })
		.focusedSceneValue(\.appRuntime, runtime)
		.sheet(isPresented: $showQueue) { OutboxQueueSheet(queue: queue) }
		.topBanner(isVisible: awaitingCard || !runtime.isOnline || previewOffline) {
			VStack(spacing: 0) {
				OfflineBanner(
					isVisible: !runtime.isOnline || previewOffline, message: offlineMessage, symbol: "icloud.slash",
					actionTitle: queuedCount > 0 ? "View" : "Retry"
				) {
					if queuedCount > 0 {
						showQueue = true
					} else {
						Task {
							runtime.syncCoordinator?.requestRefresh(reason: "retry")
							await runtime.forYou.store.refresh()
						}
					}
				}
				.padding(.horizontal, MaskinSpace.s8)
				.animation(MaskinMotion.standard, value: runtime.isOnline || previewOffline)
				OfflineBanner(
					isVisible: awaitingCard, message: TrialCardStep.notStartedMessage, symbol: "creditcard",
					actionTitle: TrialCardStep.actionTitle
				) { openCardStep() }
					.padding(.horizontal, MaskinSpace.s8)
					.animation(MaskinMotion.standard, value: awaitingCard)
			}
		}
		// A decision is on screen: the moment to explain notifications (never at first launch).
		.onChange(of: runtime.forYou.store.needsCount, initial: true) { _, count in
			if count > 0 { runtime.valueMomentSeen() }
		}
		.onChange(of: runtime.presentation) { _, presentation in
			if presentation == nil, runtime.forYou.store.needsCount > 0 { runtime.valueMomentSeen() }
		}
		.background {
			if let prompt = runtime.notificationPrompt {
				Color.clear.sheet(
					isPresented: Binding(get: { prompt.isPresented }, set: { if !$0 { prompt.notNow() } })
				) {
					NotificationPromptSheet(
						onTurnOn: { Task { await prompt.accept() } }, onNotNow: { prompt.notNow() })
				}
			}
		}
		// The one-time usage question. Waits its turn behind any other sheet. Swiping it away counts as no.
		.background {
			Color.clear.sheet(
				isPresented: Binding(
					get: {
						analytics.needsConsentPrompt && runtime.presentation == nil
							&& runtime.notificationPrompt?.isPresented != true
					},
					set: { if !$0, analytics.consent == .undecided { analytics.setConsent(false) } })
			) {
				AnalyticsConsentSheet(
					onShare: { analytics.setConsent(true) }, onNoThanks: { analytics.setConsent(false) })
			}
		}
		// Screen views: the tab on show, and the two sheets that are screens of their own.
		.onChange(of: runtime.selectedTab, initial: true) { _, tab in Self.trackScreen(tab) }
		.onChange(of: runtime.presentation) { _, presentation in
			switch presentation {
			case .search: analytics.screen("Search", area: .search)
			case .settings: analytics.screen("Settings", area: .settings)
			default: break
			}
		}
		.sheet(item: $runtime.presentation, onDismiss: {
			runtime.deviceCode = nil
			runtime.settingsRoute = nil
		}) { presentation in
			PresentationContent(
				presentation: presentation, environment: environment, runtime: runtime)
		}
		.alert(
			"Can't open link", isPresented: rejectionBinding,
			actions: { Button("OK", role: .cancel) {} },
			message: { Text(runtime.rejectionMessage ?? "") })
	}

	private var queue: OutboxQueue {
		OutboxQueue(outboxes: [runtime.forYou.outbox, ChatsRuntime.shared(environment: environment).outbox])
	}

	private func refreshAwaitingCard() async {
		guard let workspaceId = environment.workspaceId else {
			awaitingCard = false
			return
		}
		let store = BillingStore(api: APISettingsSource(client: environment.client, workspaceID: workspaceId))
		await store.load()
		// A failed read keeps what was last known: no figure is not the same as no banner.
		if let usage = store.usage { awaitingCard = usage.awaitingCard }
	}

	private func openCardStep() {
		if let workspaceId = environment.workspaceId, let url = TrialCardStep.url(workspaceId: workspaceId) {
			openURL(url)
		}
	}

	/// Writes (decisions, messages) still waiting for the connection, across For you and Chats.
	private var queuedCount: Int { queue.entries.count }

	/// "Offline. 3 waiting to send." With nothing queued: "Can't reach Maskin. Showing what we had at 08:14."
	private var offlineMessage: String {
		let queued = queuedCount
		if queued > 0 { return "Offline. \(queued) waiting to send." }
		return "Can\u{2019}t reach Maskin. " + OfflineCopy.message(since: runtime.forYou.store.freshness.updatedAt)
	}

	private var rejectionBinding: Binding<Bool> {
		Binding(
			get: { runtime.rejectionMessage != nil },
			set: { if !$0 { runtime.router.clearRejection() } })
	}
}

@available(iOS 18, macOS 15, *)
private struct AdaptiveTabs: View {
	let environment: AppEnvironment
	@Bindable var runtime: AppRuntime
	let badges: ShellBadges
	@State private var showWorkspaces = false
	@State private var sidebar = ShellSidebarState()
	@State private var isPortrait = false
	@Environment(\.horizontalSizeClass) private var horizontalSizeClass
	@Environment(\.accessibilityReduceMotion) private var reduceMotion

	var body: some View {
		shell
			.environment(\.shellIsPortrait, isPortrait)
			.sheet(isPresented: $showWorkspaces) {
				WorkspaceSwitcher(environment: environment)
					.presentationDetents([.medium, .large])
					.environment(\.shellShowsAvatar, false)
			}
	}

	@ViewBuilder private var shell: some View {
		#if os(iOS)
			if ShellIdiom.hasRail {
				// The iPad: the sidebar (landscape), the rail (a narrow window) or our own bottom bar (portrait)
				// picks the tab; the tab view only holds each tab's state, with its own bar hidden.
				PadShell(runtime: runtime, badges: badges) {
					if !isPortrait && horizontalSizeClass == .regular {
						ShellSidebar(
							environment: environment, runtime: runtime, badges: badges, isExpanded: sidebar.isExpanded,
							toggle: { sidebar.toggle() }, switchWorkspace: { showWorkspaces = true })
					} else {
						ShellRail(
							environment: environment, runtime: runtime, badges: badges, switchWorkspace: { showWorkspaces = true })
					}
				} tabs: {
					tabs
						.tabViewStyle(.tabBarOnly)
						.toolbarVisibility(.hidden, for: .tabBar)
				}
				.background {
					GeometryReader { proxy in
						Color.clear.onChange(of: proxy.size, initial: true) { _, size in
							isPortrait = ChatsPadLayout.isPortrait(size)
						}
					}
				}
				.animation(reduceMotion ? nil : ShellSidebar.resize, value: sidebar.isExpanded)
				// A chat open on the Chats tab folds the sidebar; any other screen gives it back.
				.onChange(of: runtime.chatIsOpen && runtime.selectedTab == .chats, initial: true) { _, open in
					sidebar.setChatOpen(open)
				}
			} else {
				standardTabs
			}
		#else
			standardTabs
		#endif
	}

	private var standardTabs: some View {
		tabs
			.modifier(ShellTabStyle(environment: environment, runtime: runtime, showWorkspaces: $showWorkspaces))
			.modifier(TeamFoldingTabBar(runtime: runtime))
			#if canImport(UIKit) && !os(watchOS) && !os(tvOS)
				.background { TabBarBadgeStyler().frame(width: 0, height: 0) }
			#endif
	}

	private var tabs: some View {
		TabView(selection: $runtime.selectedTab) {
			ForEach(ShellTab.primary) { tab in
				Tab(tab.title, systemImage: tab.systemImage, value: tab) {
					ShellTabContent(tab: tab, environment: environment, runtime: runtime)
				}
				.badge(tab.badge(runtime: runtime, badges: badges).label.map { Text($0) })
			}
			// The detached round button on iOS 26 (a plain trailing tab before that, a sidebar entry
			// on the Mac). It rides the system search role for the detached look, but it is a
			// button: picking it starts a chat with the Chief of Staff (see `AppRuntime.selectedTab`)
			// and the tab you were on stays. Search lives in the profile sheet. Not on the iPad: its
			// "+" is on each screen (For you starts the same chat). Before iOS 26 this is a plain
			// trailing tab: it shows the short title "New" beside the icon, and VoiceOver reads the
			// full line.
			if !ShellIdiom.isPad {
				Tab(value: ShellTab.newChat, role: .search) {
					Color.clear
				} label: {
					Label(ShellTab.newChat.title, systemImage: ShellTab.newChat.systemImage)
						.accessibilityLabel(ShellTab.newChatAccessibilityLabel)
				}
			}
		}
	}
}

/// The iPad's shell. Landscape (and Slide Over, a one-third split) has the rail down the left.
/// Portrait at regular width has no rail: the bottom bar picks the tab, full while no chat is open
/// and icons only under the chat list while one is.
@available(iOS 18, *)
private struct PadShell<Rail: View, Tabs: View>: View {
	let runtime: AppRuntime
	let badges: ShellBadges
	@ViewBuilder let rail: () -> Rail
	@ViewBuilder let tabs: () -> Tabs
	@Environment(\.horizontalSizeClass) private var horizontal

	var body: some View {
		// Read here, not inside the geometry closure, so a change to any of them redraws the bar.
		let selectedTab = runtime.selectedTab
		let shape = PadBarLayout.shape(
			tab: selectedTab, chatOpen: runtime.chatOpenBesideList,
			covered: runtime.presentation != nil || !runtime.padBarHiders.isEmpty)
		return GeometryReader { proxy in
			let bottomBar = PadBarLayout.usesBottomBar(
				portrait: ChatsPadLayout.isPortrait(proxy.size), regularWidth: horizontal == .regular)
			HStack(spacing: 0) {
				if !bottomBar { rail() }
				tabs()
					// The full bar takes room at the foot of every screen. The compact one sits under the
					// list only: the Chats list leaves its own room, and the thread keeps its full height.
					.safeAreaInset(edge: .bottom, spacing: 0) {
						if bottomBar, shape == .full { Color.clear.frame(height: PadBarLayout.reserve) }
					}
			}
			.overlay(alignment: .bottom) {
				if bottomBar {
					PadBottomBar(
						shape: shape, selected: selectedTab,
						badge: { $0.badge(runtime: runtime, badges: badges) },
						select: { runtime.selectedTab = $0 },
						newConversation: { runtime.requestNewConversation() }
					)
					.ignoresSafeArea(.container, edges: .bottom)
				}
			}
		}
	}
}

/// A notice at the top of the app. iPhone and Mac inset it above the content. The iPad's bar (the rail,
/// or the top tab bar on iOS 17) reaches the top of the screen, so an inset would cover it: there the
/// notice sits across the full width above the app and pushes it down, with a little room below it.
private struct TopBanner<Banner: View>: ViewModifier {
	let isVisible: Bool
	let banner: Banner

	@ViewBuilder
	func body(content: Content) -> some View {
		if ShellIdiom.isPad {
			VStack(spacing: 0) {
				banner.padding(.bottom, isVisible ? MaskinSpace.s3 : 0)
				// With no notice the content keeps running under the status bar, as before.
				content.ignoresSafeArea(.container, edges: isVisible ? [] : .top)
			}
		} else {
			content.safeAreaInset(edge: .top, spacing: 0) { banner }
		}
	}
}

extension View {
	fileprivate func topBanner<Banner: View>(
		isVisible: Bool, @ViewBuilder _ banner: () -> Banner
	) -> some View {
		modifier(TopBanner(isVisible: isVisible, banner: banner()))
	}
}

/// The tab view's style: a bottom bar on the iPhone, a sidebar on the Mac. (The iPad has the rail
/// and never gets here.)
@available(iOS 18, macOS 15, *)
private struct ShellTabStyle: ViewModifier {
	let environment: AppEnvironment
	let runtime: AppRuntime
	@Binding var showWorkspaces: Bool

	func body(content: Content) -> some View {
		content
			.tabViewStyle(.sidebarAdaptable)
			// The sidebar opens with the workspace and a Switch button (4-iPad.md).
			.tabViewSidebarHeader { SidebarWorkspaceHeader(name: environment.workspaces.selected?.name) { showWorkspaces = true } }
			// The profile lives at the foot of the sidebar too (4-iPad.md).
			.tabViewSidebarFooter {
				SidebarProfileRow(
					name: environment.auth.session?.name, actorID: environment.auth.session?.actorId
				) { runtime.showProfile = true }
			}
	}
}

/// The top of the Mac sidebar: the logo tile, the workspace name, and Switch.
private struct SidebarWorkspaceHeader: View {
	let name: String?
	let switchWorkspace: () -> Void

	var body: some View {
		HStack(spacing: MaskinSpace.s5) {
			MaskinLogoTile(size: MaskinSpace.s14)
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				Text("Workspace").maskinText(.caption).foregroundStyle(MaskinColor.ink4)
				Text(name ?? "Choose workspace").maskinText(.headline).foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
			}
			Spacer(minLength: MaskinSpace.s3)
			Button("Switch", action: switchWorkspace)
				.buttonStyle(.bordered)
				.controlSize(.small)
		}
		.padding(.vertical, MaskinSpace.s3)
	}
}

/// The signed-in person at the foot of the Mac sidebar; opens the profile.
private struct SidebarProfileRow: View {
	let name: String?
	let actorID: String?
	let open: () -> Void

	var body: some View {
		if let name {
			Button(action: open) {
				HStack(spacing: MaskinSpace.s5) {
					ShellNavAvatar(name: name, actorID: actorID)
					Text(name).maskinText(.headline).foregroundStyle(MaskinColor.ink).lineLimit(1)
					Spacer(minLength: 0)
				}
				.frame(minHeight: MaskinSpace.touchMin)
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.accessibilityLabel("Profile, \(name)")
		}
	}
}

/// The content of the shell's single sheet.
private struct PresentationContent: View {
	let presentation: AppRuntime.Presentation
	let environment: AppEnvironment
	@Bindable var runtime: AppRuntime

	var body: some View {
		content
			// Inside a sheet the avatar would open a profile sheet over the sheet.
			.environment(\.shellShowsAvatar, false)
	}

	@ViewBuilder private var content: some View {
		switch presentation {
		case .object(let id):
			ObjectSheet(environment: environment, runtime: runtime, objectId: id)
		case .agent(let id):
			DetailSheet { AgentDetailScreen(environment: environment, agentId: id) }
		case .file(let id):
			DetailSheet { FileScreen(environment: environment, fileId: id) }
		case .triggers(let id):
			if let workspaceID = environment.workspaceId {
				TriggersSheet(environment: environment, workspaceID: workspaceID, initialSelection: id)
			}
		case .session(let id):
			if let workspaceID = environment.workspaceId {
				DetailSheet {
					SessionLogsView(
						sessionID: id,
						api: APISessionLogsSource(client: environment.client, workspaceID: workspaceID),
						session: AgentSession(id: id, actorID: "", status: ""))
				}
			}
		case .profile:
			ProfileSheet(environment: environment, runtime: runtime)
		case .files:
			FilesListScreen(environment: environment, onDone: { runtime.showFiles = false })
		case .agents:
			AgentsScreen(environment: environment)
		case .search:
			SearchScreen(environment: environment) { runtime.openSearchResult($0) }
		case .settings:
			Group {
				if let code = runtime.deviceCode {
					SettingsScreen(environment: environment, deviceCode: code)
				} else {
					SettingsScreen(environment: environment, initialRoute: runtime.settingsRoute)
				}
			}
			.id("\(runtime.deviceCode ?? "")|\(runtime.settingsRoute.map { "\($0)" } ?? "")")
			.environment(runtime)
		}
	}
}

private struct ShellTabContent: View {
	let tab: ShellTab
	let environment: AppEnvironment
	@Bindable var runtime: AppRuntime

	var body: some View {
		screen.tabStateOverride(tab)
	}

	@ViewBuilder private var screen: some View {
		switch tab {
		case .forYou:
			ForYouScreen(environment: environment) { runtime.openObject($0) }
		case .chats:
			ChatsScreen(
				environment: environment, requestedConversationId: $runtime.requestedConversationId)
		case .loops: LoopsScreen(environment: environment, requestedLoopId: $runtime.requestedLoopId)
		case .objects: ObjectsScreen(environment: environment)
		case .search, .newChat:
			EmptyView()
		}
	}
}

extension ShellTab {
	/// The badge on the tab: open decisions on For you (a dot when only updates are unread), unread
	/// conversations on Team. Nothing when there is nothing.
	@MainActor
	func badge(runtime: AppRuntime, badges: ShellBadges) -> TabBadge {
		switch self {
		case .forYou:
			let store = runtime.forYou.store
			return .make(
				count: store.needsCount, hasUnreadWithoutCount: store.unreadCount > store.needsCount)
		case .chats: return .make(count: badges.unreadChats)
		default: return .none
		}
	}
}

#Preview("Shell") {
	let environment = AppEnvironment.preview()
	MainShell(environment: environment, runtime: AppRuntime(environment: environment))
}
