import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The watch: two vertical pages on the Digital Crown. Home (ask the Chief of Staff, and what
/// waits on you) and Flows (the daily briefing and the flows, one card each). Decisions and the
/// conversation are pushed from Home.
///
/// With the `watch-four-areas` flag on it is four areas instead, on one flat level: For You,
/// Chats (where it opens), Flows and Briefing. Home and its pill are gone; the mic is Chats' first
/// row. Flag off (or not yet loaded and never seen on) is the two pages above, unchanged.
struct WatchHome: View {
	let environment: AppEnvironment
	let store: ForYouStore?
	let watch: MaskinWatchStore
	@State private var loops: LoopsStore?
	@State private var conversation: WatchConversationStore
	/// The earlier chats, and the one opened from them (its own thread, apart from "Watch").
	@State private var chats: WatchChatsStore?
	@State private var openedChat: WatchConversationStore?
	/// The Live conversation that is open, if any.
	@State private var liveRun: WatchLiveRun?
	/// The newest answer the last Live conversation took in, so the answer screen it returns to does
	/// not read it again.
	@State private var liveAnswerID: String?
	@State private var listening: WatchListeningStore
	@State private var page: Page = WatchHome.startingPage
	@State private var path: [WatchRoute] = []
	@State private var flowsRoute: WatchFlowsRoute?
	@State private var flags: FeatureFlagStore
	@State private var area: WatchArea = WatchHome.startingArea
	@State private var playingBriefing = false
	@AppStorage(WatchFirstRun.doneKey) private var firstRunDone = false
	/// The last flag answer, so the layout does not flip on launch while the flags load, or stay
	/// off when the watch is offline.
	@AppStorage("maskin.watch.fourAreas") private var fourAreasKnown = false

	enum Page: Int { case home, flows }

	init(environment: AppEnvironment, store: ForYouStore?, watch: MaskinWatchStore) {
		self.environment = environment
		self.store = store
		self.watch = watch
		_conversation = State(initialValue: .live(environment: environment))
		_chats = State(initialValue: .live(environment: environment))
		let client = environment.client
		_flags = State(initialValue: FeatureFlagStore(api: APIFeatureFlagsSource(client: client)))
		_listening = State(
			initialValue: WatchListeningStore(
				transcriber: environment.auth.session == nil ? nil : APIBackendDictation(client: client),
				makeMicrophone: WatchHome.makeMicrophone))
	}

	/// A wrist microphone is quiet: count a lower level as speech than on the iPhone.
	private static func makeMicrophone() -> any PhraseMicrophone {
		var options = PhraseSegmenter.Options()
		options.voiceRMS = 0.006
		return EnginePhraseMicrophone(options: options)
	}

	/// Design review only: `MASKIN_DEMO_PAGE=flows` opens that page, because a simulator has no
	/// Digital Crown to scroll with. Always the first page in Release.
	private static var startingPage: Page {
		#if DEBUG
			switch ProcessInfo.processInfo.environment["MASKIN_DEMO_PAGE"] {
			case "flows": return .flows
			default: break
			}
		#endif
		return .home
	}

	/// Design review only: `MASKIN_DEMO_AREA=flows` (or `for-you`, `briefing`) opens that area.
	/// Always Chats in Release.
	private static var startingArea: WatchArea {
		#if DEBUG
			switch ProcessInfo.processInfo.environment["MASKIN_DEMO_AREA"] {
			case "for-you": return .forYou
			case "flows": return .flows
			case "briefing": return .briefing
			default: break
			}
		#endif
		return WatchArea.opening
	}

	/// The four areas are on: the flag, else what it last was.
	private var fourAreas: Bool {
		flags.flags.isEmpty ? fourAreasKnown : flags.isEnabled(WatchArea.flagID)
	}

	var body: some View {
		Group {
			if firstRunDone { pages } else { WatchFirstRun(done: $firstRunDone, ask: ask) }
		}
		// Whatever the live stores know becomes the snapshot the wrist falls back on offline, and
		// the complications reload with it.
		.onChange(of: liveSnapshot(now: .distantPast)) { _, next in
			guard store?.phase == .loaded, !next.cards.isEmpty || !next.flows.isEmpty || next.briefing != nil else { return }
			watch.publish(liveSnapshot(now: Date()))
		}
		// Back from an earlier chat: stop listening to it, and read the list again (unread, order).
		.onChange(of: path) { _, next in
			if !next.contains(.live), let run = liveRun {
				run.session.end()
				liveAnswerID = run.session.lastAnswerID
				liveRun = nil
			}
			guard !next.contains(.openedChat), let closing = openedChat else { return }
			closing.stop()
			openedChat = nil
			Task { await chats?.load() }
		}
		.onChange(of: environment.auth.session == nil) { _, signedOut in
			if signedOut {
				flags.reset()
				fourAreasKnown = false
				watch.clear()
				conversation.stop()
				openedChat?.stop()
				openedChat = nil
				chats = nil
				listening.cancel()
				path = []
			}
		}
		.onAppear { listening.deliver = ask }
		.task(id: environment.auth.credentials) {
			guard environment.auth.session != nil else { return }
			await flags.load()
		}
		.onChange(of: flags.flags) { _, next in
			if !next.isEmpty { fourAreasKnown = next[WatchArea.flagID] ?? false }
		}
		// Actions are ink; the system accent would otherwise paint titles and links indigo.
		.tint(MaskinColor.ink)
		.task(id: environment.auth.credentials) {
			conversation.stop()
			openedChat?.stop()
			openedChat = nil
			// A new store starts idle, and the Chats area only loads the one it first appeared with,
			// so the new one is read here, where it is made.
			let nextChats = WatchChatsStore.live(environment: environment)
			chats = nextChats
			Task { await nextChats?.load() }
			listening.cancel()
			await startLoops()
		}
		.onDisappear {
			loops?.stop()
			conversation.stop()
		}
	}

	@ViewBuilder
	private var pages: some View {
		if fourAreas { areas } else { twoPages }
	}

	/// Four areas on the Crown: For You, Chats, Flows, Briefing. The decisions, the listening screen
	/// and the conversation are the same screens as before; Chats pushes the last two.
	private var areas: some View {
		TabView(selection: $area) {
			NavigationStack {
				WatchNeedsYou(store: store, watch: watch, workspaceId: environment.workspaceId)
			}
			.tag(WatchArea.forYou)
			NavigationStack(path: $path) {
				WatchChatsArea(
					count: needsCount, chats: chats, open: openChat, newChat: { path.append(.agentPicker) }, listen: listen,
					showForYou: { area = .forYou })
					.containerBackground(for: .navigation) { WatchBackdrop() }
					.toolbar(.hidden, for: .navigationBar)
					.navigationDestination(for: WatchRoute.self) { route in
						switch route {
						case .decisions:
							WatchNeedsYou(store: store, watch: watch, workspaceId: environment.workspaceId)
						case .conversation:
							WatchConversationScreen(conversation: conversation, live: { startLive(in: conversation) }, isQuiet: liveOwns)
						case .openedChat:
							if let openedChat { WatchConversationScreen(conversation: openedChat, live: { startLive(in: openedChat) }, isQuiet: liveOwns) }
						case .agentPicker:
							WatchAgentPicker(chats: chats) { path.append(.newChat($0)) }
						case .newChat(let agent):
							WatchNewChatScreen(agent: agent) { startChat(with: agent, asking: $0) }
						case .live:
							if let liveRun { WatchLiveScreen(run: liveRun) }
						case .listening:
							WatchListeningScreen(listening: listening, ask: ask)
						}
					}
			}
			.tag(WatchArea.chats)
			WatchFlows(
				flows: flows, needsCount: needsCount, loaded: loops?.phase == .loaded || !watch.flows.isEmpty,
				store: store, watch: watch, route: $flowsRoute, showsDaily: false
			).tag(WatchArea.flows)
			WatchBriefingArea(needsCount: needsCount, store: store, watch: watch, playing: $playingBriefing)
				.tag(WatchArea.briefing)
		}
		.tabViewStyle(.verticalPage)
		// A complication, Smart Stack card or decision alert lands where it points.
		.onOpenURL(perform: openArea)
	}

	private var twoPages: some View {
		TabView(selection: $page) {
			NavigationStack(path: $path) {
				WatchAskHome(store: store, watch: watch, listen: listen)
					.containerBackground(for: .navigation) { WatchBackdrop() }
					.toolbar(.hidden, for: .navigationBar)
					.navigationDestination(for: WatchRoute.self) { route in
						switch route {
						case .decisions:
							WatchNeedsYou(store: store, watch: watch, workspaceId: environment.workspaceId)
						case .conversation:
							WatchConversationScreen(conversation: conversation)
						case .openedChat:
							if let openedChat { WatchConversationScreen(conversation: openedChat) }
						case .agentPicker:
							WatchAgentPicker(chats: chats) { path.append(.newChat($0)) }
						case .newChat(let agent):
							WatchNewChatScreen(agent: agent) { startChat(with: agent, asking: $0) }
						case .live:
							if let liveRun { WatchLiveScreen(run: liveRun) }
						case .listening:
							WatchListeningScreen(listening: listening, ask: ask)
						}
					}
			}
			.tag(Page.home)
			WatchFlows(
				flows: flows, needsCount: needsCount, loaded: loops?.phase == .loaded || !watch.flows.isEmpty,
				store: store, watch: watch, route: $flowsRoute
			).tag(Page.flows)
		}
		.tabViewStyle(.verticalPage)
		// A complication tap lands where it points, whichever page was showing last.
		.onOpenURL(perform: open)
	}

	/// Live speaks while it is open, and already spoke its last answer: the answer screen under it
	/// says nothing for those.
	private func liveOwns(_ answerID: String) -> Bool {
		liveRun != nil || answerID == liveAnswerID
	}

	/// The mic was tapped: listen by itself, and show what is heard.
	private func listen() {
		listening.begin()
		if path.last != .listening { path.append(.listening) }
	}

	/// Live was tapped on an answer: talk turn by turn in that chat. The mic opens only now, after
	/// the tap, and every turn goes into the same chat.
	private func startLive(in chat: WatchConversationStore) {
		let listening = WatchListeningStore(
			transcriber: environment.auth.session == nil ? nil : APIBackendDictation(client: environment.client),
			settle: WatchLive.silenceBeforeSend, maxDuration: WatchLive.longestTurn,
			makeMicrophone: WatchHome.makeMicrophone)
		let session = WatchLiveSession(
			listening: listening, conversation: chat, isMuted: { BriefingSpeaker.outputIsMuted })
		liveRun = WatchLiveRun(session: session, listening: listening, conversation: chat)
		path.append(.live)
		session.start()
	}

	/// A chat was tapped in the list: show its last answer, with Reply going into the same chat.
	private func openChat(_ row: WatchChatRow) {
		guard let chats else { return }
		let thread = chats.thread(for: row)
		let store = WatchConversationStore { thread }
		openedChat = store
		path.append(.openedChat)
		Task { await store.showLatest() }
	}

	/// The first question of a new chat: it goes to that agent in the wearer's chat with them, and the
	/// answer shows like an earlier chat's. The picker and Tap to ask leave the stack.
	private func startChat(with agent: WatchAgentChoice, asking text: String) {
		guard let chats else { return }
		openedChat?.stop()
		let store = WatchConversationStore { try await chats.newChatThread(with: agent) }
		openedChat = store
		path.removeAll {
			switch $0 {
			case .agentPicker, .newChat: true
			default: false
			}
		}
		path.append(.openedChat)
		store.ask(text)
	}

	/// The wearer asked something: hand it to the Chief of Staff and show the conversation.
	private func ask(_ text: String) {
		conversation.ask(text, bySpeech: true)
		firstRunDone = true
		page = .home
		area = .chats
		path.removeAll { $0 == .listening }
		listening.reset()
		if path.last != .conversation { path.append(.conversation) }
	}

	/// The same links in the four areas: For You is an area of its own, and the player is in Briefing.
	private func openArea(_ url: URL) {
		guard let link = WatchArea.link(for: url) else { return }
		area = link.area
		switch link.area {
		case .chats:
			path = []
		case .briefing:
			playingBriefing = link.playsBriefing
		case .flows:
			flowsRoute = link.flowID.map(WatchFlowsRoute.flow)
		case .forYou:
			break
		}
	}

	/// `maskin-watch://ask`, `needs-you`, `brief` and `flow/<id>`.
	private func open(_ url: URL) {
		guard url.scheme == "maskin-watch" else { return }
		switch url.host {
		case "ask":
			page = .home
			path = []
		case "needs-you":
			page = .home
			path = [.decisions]
		case "brief":
			page = .flows
			flowsRoute = .daily
		case "flow":
			page = .flows
			flowsRoute = url.pathComponents.dropFirst().first.map(WatchFlowsRoute.flow)
		default:
			break
		}
	}

	/// Live flows when they have loaded, else the last snapshot's.
	private var flows: [WatchSnapshot.Flow] {
		guard let loops, loops.phase == .loaded else { return watch.flows }
		return loops.loops.filter { $0.status != .draft }.map(WatchSnapshotBuilder.flow)
	}

	private func liveSnapshot(now: Date) -> WatchSnapshot {
		var briefMarkdown: String?
		if case .loaded(let brief) = store?.brief { briefMarkdown = brief.markdown }
		return WatchSnapshotBuilder.make(
			entries: store?.entries ?? [], sender: { store?.senderName(of: $0) },
			briefMarkdown: briefMarkdown, loops: loops?.phase == .loaded ? loops?.loops ?? [] : [],
			firstName: firstName, now: now)
	}

	/// How many decisions wait: the live feed when it has loaded, else the last snapshot's.
	private var needsCount: Int {
		if let store, !store.entries.isEmpty { return store.needsCount }
		return watch.needsCount
	}

	private var firstName: String? {
		environment.auth.session?.name.split(separator: " ").first.map(String.init)
	}

	private func startLoops() async {
		loops?.stop()
		guard environment.auth.session != nil, let workspaceID = environment.workspaceId else {
			loops = nil
			return
		}
		let next = LoopsStore(
			api: APILoopsSource(client: environment.client, workspaceID: workspaceID),
			events: environment.events, cache: environment.snapshotCache)
		loops = next
		await next.start()
	}
}
