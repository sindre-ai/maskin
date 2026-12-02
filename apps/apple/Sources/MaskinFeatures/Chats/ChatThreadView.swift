import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI
#if canImport(UIKit)
	import UIKit
#elseif canImport(AppKit)
	import AppKit
#endif

/// The thread for one conversation (spec 7 §2–§5b): the topic heading and pinned message at the top
/// of the scrolling content, spec 7 bubbles grouped by sender, day and NEW dividers, handoff cards,
/// the agents' live state at the bottom, and a composer stack (quick replies, jump-to-latest,
/// composer or search bar) pinned above the keyboard. The nav bar carries the chat's lead name with
/// a live status line under it. Takes a ready `ChatStore` and `ChatComposerModel` so it previews
/// and snapshots without a server.
/// Which thread is open over a chat: the id of its root message.
struct ThreadRoute: Hashable, Identifiable {
	let rootID: Int
	var id: Int { rootID }

	/// The route a tap on a message's thread pill (or Reply in thread) opens. Nil for a message the
	/// server has not stored yet: it has no thread to open (and shows no pill).
	static func opening(_ message: ChatMessage) -> ThreadRoute? {
		message.serverID.map(ThreadRoute.init(rootID:))
	}

	/// The route "jump to message" opens for a message that lives in a thread (a reply not also posted
	/// in the channel). Nil for a channel message: the jump scrolls to it instead.
	static func opening(replyIn message: ChatMessage) -> ThreadRoute? {
		guard !message.alsoInChannel else { return nil }
		return message.threadRootID.map(ThreadRoute.init(rootID:))
	}

	/// The route a thread requested from outside the chat (a notification or link) opens.
	static func opening(request: AppRuntime.ThreadRequest) -> ThreadRoute {
		ThreadRoute(rootID: request.rootId)
	}
}

struct ChatThreadView: View {
	let store: ChatStore
	let composer: ChatComposerModel
	var conversations: ConversationsStore?
	var onShowParticipants: () -> Void = {}
	var onInvite: () -> Void = {}
	/// Opens the flow detail when the nav-bar title of a flow channel is tapped.
	var onOpenFlow: ((ChatFlowContext) -> Void)?

	@Environment(\.scenePhase) private var scenePhase
	@Environment(\.horizontalSizeClass) private var sizeClass
	@Environment(\.liveMeeting) private var liveMeeting
	/// Present in the app; absent in previews and snapshots, where `@` falls back to the thread's people.
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	/// The shell's live call; nil in previews and snapshots.
	@Environment(LiveCallCenter.self) private var liveCalls: LiveCallCenter?
	/// How far the reader is from the newest message, in points (0 at the bottom).
	@State private var distanceFromBottom: CGFloat = 0
	/// Quick replies step aside while the reader scrolls up through the thread (they would sit over
	/// the text being read). Tapping the field, reaching the bottom or a new message brings them back.
	@State private var quickRepliesHidden = false
	@State private var viewportHeight: CGFloat = 0
	/// Messages that arrived while the reader was scrolled up; the jump button says how many.
	@State private var unseenCount = 0
	/// False from opening the thread until it has settled at its opening position. The thread is
	/// drawn but hidden meanwhile, so the reader never watches it hunt for its place.
	@State private var revealed = false
	/// Loading has taken longer than the 300ms budget: show the skeleton.
	@State private var slowOpen = false
	/// True from opening the chat until the reader first scrolls it. While true the thread pins to
	/// its opening position (the newest message, or the NEW divider).
	@State private var followingOpen = true
	/// True once the reader has scrolled the thread themselves; until then a late read cursor may
	/// still move the opening position to the NEW divider.
	@State private var userScrolled = false
	/// The opening position has been chosen (once; see `settleOpen`).
	@State private var settled = false
	/// The thread opened on its NEW divider, so new arrivals leave the reader where they are.
	@State private var openedOnUnread = false
	@State private var renaming = false
	/// A secret caught in the message box before sending; the sheet offers the Keychain.
	@State private var caughtSecret: CaughtSecret?
	@State private var secretStore: KeychainStore?
	@State private var newTitle = ""
	/// The thread open on top of this chat (a pushed screen).
	@State private var threadRoute: ThreadRoute?
	@State private var showingLinked = false
	/// Threads for this chat (flag chat-header-threads): the list sheet, and the thread pushed inside it.
	@State private var showingThreads = false
	@State private var listThreadRoute: ThreadRoute?
	@State private var selectingText: ChatMessage?
	/// Tells a reply that arrived after the thread opened from the history it opened with.
	@State private var handsFreeTracker = HandsFreeTracker()
	/// A sent message waits out its Undo window here (flag chat-undo-send).
	@State private var undoSend = UndoSendHold()
	/// The redesigned header, thread pill and thread rows (flag chat-header-threads).
	private var redesign: Bool { runtime?.chatHeaderThreadsOn == true }
	/// Threads in this chat with replies the person has not seen: the header button's dot.
	private var unreadThreads: Int {
		guard redesign, let conversations else { return 0 }
		return ThreadStateText.unreadThreadCount(conversations.threads, conversationID: store.conversationID)
	}
	private var failedCount: Int { store.messages.filter(\.isFailed).count }

	private static let bottomID = "thread-bottom"
	private static let unreadDividerID = "unread-divider"
	private static let maxReadableWidth: CGFloat = ReadingColumn.maxWidth
	/// Where the NEW divider and a jumped-to message land, measured from the top.
	private static let unreadOpenOffset: CGFloat = 150
	private static let jumpOffset: CGFloat = 170
	private static let skeletonAfter: Duration = .milliseconds(300)
	/// How long a thread stays hidden after it appears, while its rows measure and the scroll pins.
	/// Held back too long it reads as a blank screen on open (it was 320ms).
	private static let revealDelay = 120
	/// Pauses before each re-anchor of a thread opened on its NEW divider; it stays hidden until the last.
	private static let reanchorDelays = [200, 300]
	/// The longest (ms) a thread stays hidden for the finished turns' traces to arrive.
	private static let traceWait = 800
	/// How long the thread waits for its read cursor before opening at the bottom (offline).
	private static let openTimeout: Duration = .milliseconds(1500)

	private var isNearBottom: Bool { distanceFromBottom <= JumpToLatest.showAfterDistance }
	private var flow: ChatFlowContext? { store.flowContext }
	private var presences: [(agent: ChatParticipant, presence: ChatAgentPresence)] { store.presences() }
	/// An agent is typing, streaming or working: the composer shows Stop.
	private var busy: Bool { !presences.isEmpty }
	/// The one activity card (flag chat-activity-v2). Read here once and passed down; off changes nothing.
	private var activityV2: Bool { runtime?.featureFlags.isEnabled(FeatureFlagID.chatActivityV2) == true }
	/// Stop in the box. With the one working row (flag chat-activity-v2) Stop sits on that row, so the
	/// box keeps it only for an agent that is streaming its reply, which has no row.
	private var composerBusy: Bool {
		guard activityV2 else { return busy }
		return presences.contains { store.liveReplyDraft(for: $0.agent.id) != nil }
	}

	/// The other party of a direct chat; nil for a group.
	private var counterpart: ChatParticipant? {
		let others = store.participants.filter { $0.id != store.currentActorID }
		return others.count == 1 ? others.first : nil
	}

	/// A one-to-one chat with its own topic is titled by the topic, with the person under it.
	private var topic: String? {
		ThreadNav.topic(
			chatTitle: store.title, participants: store.participants, currentActorID: store.currentActorID, flow: flow)
	}

	private var navTitle: String {
		topic ?? ThreadNav.title(
			participants: store.participants, currentActorID: store.currentActorID, fallback: store.title, flow: flow)
	}

	/// The live state if any; otherwise the person's name under a topic title.
	private var navStatus: ThreadNavStatus? {
		if let call, let startedAt = call.startedAt {
			return .quiet(
				LiveMeetingChrome.subline(
					origin: call.origin, threadTitle: topic ?? store.title, leadName: call.lead.name, startedAt: startedAt))
		}
		// With the one working row (flag chat-activity-v2) the line under the title never says working.
		if let live = ThreadNav.status(presences: activityV2 ? [] : presences, flow: flow) { return live }
		guard topic != nil, let name = counterpart?.name else { return nil }
		return .quiet(name)
	}

	/// "Type your answer…" while a flow ask waits on the user; plain "Message" otherwise.
	private var placeholder: String {
		if let last = store.messages.last, last.author == .agent, !last.questions.isEmpty,
			last.serverID.map({ !store.answeredQuestionIDs.contains($0) }) ?? false
		{
			return "Type your answer…"
		}
		return "Message"
	}

	private var quickReplies: [String] {
		// Never while a reply is owed: you have already answered, and a chip for the old question
		// would send a stale answer to a question the conversation has moved past.
		guard store.awaitingReplySince == nil else { return [] }
		return QuickReplyRules.suggestions(
			latest: store.messages.last, currentActorID: store.currentActorID,
			composerEmpty: composer.text.isEmpty && composer.attachments.isEmpty, somebodyTyping: busy)
	}

	/// A flow's conversation: the Team room. Its composer has Go live in place of the mic. Groups use
	/// the ordinary composer (mic, no Go live).
	private var isRoom: Bool { flow != nil }

	/// Who a live call from this thread is with: its first agent. Nil (no Live button) without one.
	private var liveLead: ChatParticipant? { store.participants.first { $0.kind == .agent } }

	var body: some View {
		ScrollViewReader { proxy in
			observedContent(proxy)
				.ambientBackground()
				.safeAreaInset(edge: .bottom, spacing: 0) { composerStack(proxy) }
				.navigationTitle(navTitle)
				#if os(iOS)
				.navigationBarTitleDisplayMode(.inline)
				// The tab bar would sit on top of the composer. iPad keeps it: the split view has room.
				.toolbar(sizeClass == .compact ? .hidden : .automatic, for: .tabBar)
				#endif
				.toolbar { toolbarContent }
				// Arrow-only back button (user decision). The thread pushes the flow and the agent page.
				.backChevronOnly()
				.task { await runtime?.mentionRoster()?.load() }
				.task { runtime?.chatOpened(store.conversationID) }
				.task(id: store.participants.map(\.id)) {
					runtime?.chatParticipantsLoaded(store.participants, selfID: store.currentActorID)
				}
				.onAppear {
					liveCalls?.visibleConversationID = store.conversationID
					composer.splitsLongMessages = true
				}
				.task {
					// Drafts are per conversation: restored here, saved on every keystroke.
					if composer.boundConversationID == nil { composer.bind(conversationID: store.conversationID) }
					store.isActive = scenePhase == .active
					// Nothing counts as read until the opening position is chosen (`settleOpen`).
					if !settled { store.isAtBottom = false }
					await store.start()
					primeReplyTracker()
				}
				.onDisappear {
					// Leaving the thread sends a held message at once, so it is never dropped.
					undoSend.flush()
					store.isActive = false
					// A call keeps speaking when you leave the thread.
					if liveCalls?.current == nil { SpeechReader.shared.stop() }
					store.stop()
					if liveCalls?.visibleConversationID == store.conversationID { liveCalls?.visibleConversationID = nil }
				}
				.onChange(of: scenePhase) { _, phase in
					store.isActive = phase == .active
					// Going to the background sends a held message at once.
					if phase != .active { undoSend.flush() }
				}
				// An agent's reply is on screen: the moment to explain notifications.
				.onChange(of: store.messages.contains { $0.author == .agent && $0.status == .sent }, initial: true) { _, seen in
					if seen { runtime?.valueMomentSeen() }
				}
				.alert(
					"Something went wrong",
					isPresented: Binding(get: { store.notice != nil }, set: { if !$0 { store.notice = nil } })
				) {
					Button("OK", role: .cancel) {}
				} message: {
					Text(store.notice ?? "")
				}
				.task(id: runtime?.requestedThreadRoot) { await openRequestedThread() }
				// The thread opens as a sheet at every width. A pushed destination declared here is not
				// reliably honoured: the chat sits in the detail column of the Team split view, which
				// collapses on iPhone and has no stack of its own on iPad or a wide Mac window.
				.sheet(item: $threadRoute) { route in
					NavigationStack {
						threadDestination(route)
							.toolbar {
								ToolbarItem(placement: .confirmationAction) { Button("Done") { threadRoute = nil } }
							}
					}
					.presentationDetents([.large])
				}
				.sheet(isPresented: $showingThreads) {
					NavigationStack {
						if let conversations {
							ChatThreadsListScreen(
								store: conversations, conversationID: store.conversationID, chatTitle: store.title
							) { item in
								if let rootID = item.root.serverID { listThreadRoute = ThreadRoute(rootID: rootID) }
							}
							.toolbar {
								ToolbarItem(placement: .confirmationAction) { Button("Done") { showingThreads = false } }
							}
							.navigationDestination(item: $listThreadRoute) { route in threadDestination(route) }
						}
					}
					.presentationDetents([.large])
				}
				.task(id: redesign) { if redesign { await conversations?.refreshThreads() } }
				.linkedItems(runtime)
				.sheet(item: $caughtSecret) { caught in
					if let secretStore {
						SecretCaughtSheet(
							caught: caught, store: secretStore,
							chatAgentIDs: Set(store.participants.filter { $0.kind == .agent }.map(\.id)),
							onRemove: { composer.text = $0 }, onVaulted: { composer.text = $0 })
					}
				}
				.sheet(item: $selectingText) { message in
					SelectTextSheet(text: ChatPreviewText.selectable(message.content))
				}
				.sheet(isPresented: $showingLinked) {
					LinkedSheet(
						entries: linkedEntries,
						onJump: { entry in jump(to: entry, proxy: proxy) },
						onApproved: { entry, title, body in
							store.tellAgentOfApproval(title: title, body: body, linkedBy: entry.actorID, author: entry.author)
						})
						.linkedItems(runtime)
				}
				.alert("Rename conversation", isPresented: $renaming) {
					TextField("Title", text: $newTitle)
					Button("Cancel", role: .cancel) {}
					Button("Save") { Task { await store.rename(to: newTitle) } }
				}
				// Last, so the pill, the rows and the sheets above all see it.
				.environment(\.chatHeaderThreads, redesign)
		}
	}

	// MARK: Nav bar

	/// Tapping the title of a flow channel opens the flow; of a direct agent chat, the agent's page.
	private var titleAction: (() -> Void)? {
		if let flow, let onOpenFlow { return { onOpenFlow(flow) } }
		if let counterpart, counterpart.kind == .agent, let runtime { return { runtime.openAgent(counterpart.id) } }
		return nil
	}

	@ToolbarContentBuilder
	private var toolbarContent: some ToolbarContent {
		ToolbarItem(placement: .principal) {
			// The people's pictures sit beside the name, not in the button capsule on the right.
			HStack(spacing: MaskinSpace.s5) {
				if !memberStack.isEmpty {
					if ThreadNav.showsMemberStack(participants: store.participants, flow: flow) {
						Button(action: onShowParticipants) {
							ThreadNavAvatars(participants: memberStack, leadID: flow?.leadID, limit: flow == nil ? 4 : 3)
						}
						.buttonStyle(.maskinPressed)
						.accessibilityHint("Opens People")
					} else {
						ThreadNavAvatars(participants: Array(memberStack.prefix(1)), leadID: nil, limit: 1)
					}
				}
				VStack(spacing: 0) {
					ThreadNavTitle(
						title: navTitle, status: redesign ? nil : navStatus,
						pinned: redesign && (conversations?.conversation(id: store.conversationID)?.pinned ?? false),
						onTap: titleAction ?? {
							newTitle = store.title
							renaming = true
						},
						hint: titleAction == nil ? "Renames the chat" : nil)
					if redesign {
						ThreadMetaLine(
							people: ThreadNav.peopleLine(
								participants: store.participants, currentActorID: store.currentActorID),
							status: navStatus, onPeople: onShowParticipants)
					}
				}
			}
		}
		// One group so iOS keeps everything in the bar instead of folding into a "More" overflow.
		ToolbarItemGroup(placement: .primaryAction) {
			if let call { LiveCallHeaderControls(session: call) { liveCalls?.end() } }
			if redesign, conversations != nil {
				Button { showingThreads = true } label: {
					Image(systemName: "bubble.left.and.text.bubble.right")
						.foregroundStyle(MaskinColor.ink)
						// A dot, not a number, when any thread in this chat has replies you have not seen.
						.overlay(alignment: .topTrailing) {
							if unreadThreads > 0 {
								Circle().fill(MaskinColor.sigInk).frame(width: MaskinSpace.s3, height: MaskinSpace.s3)
									.offset(x: MaskinSpace.s2, y: -MaskinSpace.s2)
							}
						}
				}
				.accessibilityLabel(ThreadStateText.headerLabel(unreadThreads: unreadThreads))
			}
			Menu {
				// The bar holds only this menu and Live (v3); what used to sit beside them lives here.
				if !linkedEntries.isEmpty {
					Button { showingLinked = true } label: {
						Label("Linked items · \(linkedEntries.count)", systemImage: "square.stack")
					}
					.accessibilityHint("Shows the drafts, pages and objects this chat links to")
				}
				Button(action: onShowParticipants) { Label("People", systemImage: "person.2") }
				Button(action: onInvite) { Label("Invite people", systemImage: "person.badge.plus") }
				if let conversations, let row = conversations.conversation(id: store.conversationID) {
					Button {
						Task { await conversations.setPinned(row.id, !row.pinned) }
					} label: {
						Label(row.pinned ? "Unpin" : "Pin", systemImage: row.pinned ? "pin.slash" : "pin")
					}
				}
				if let link = chatLink {
					Button {
						Clipboard.copy(link.absoluteString)
						MaskinHaptics.play(.success)
					} label: {
						Label("Copy link", systemImage: "link")
					}
				}
				if let conversations, let row = conversations.conversation(id: store.conversationID), row.unreadCount == 0 {
					Button {
						Task { _ = await conversations.markUnread(row.id) }
					} label: {
						Label("Mark as unread", systemImage: "envelope.badge")
					}
				}
				Button {
					newTitle = store.title
					renaming = true
				} label: {
					Label("Rename", systemImage: "pencil")
				}
				if !store.idleSessions().isEmpty {
					Button(role: .destructive) {
						let ids = store.idleSessions().map(\.id)
						Task { for id in ids { await store.stopSession(id) } }
					} label: {
						Label("End background session", systemImage: "stop.circle")
					}
				}
				if let conversations, let row = conversations.conversation(id: store.conversationID) {
					Button {
						Task { await conversations.setArchived(row.id, !row.archived) }
					} label: {
						Label(row.archived ? "Unarchive chat" : "Archive chat", systemImage: "archivebox")
					}
				}
			} label: {
				Label("Chat options", systemImage: "ellipsis")
					.foregroundStyle(MaskinColor.ink)
					// The only cue left that this chat links drafts, pages or objects; the count is in the menu.
					.overlay(alignment: .topTrailing) {
						if !linkedEntries.isEmpty {
							Circle().fill(MaskinColor.sigInk).frame(width: MaskinSpace.s3, height: MaskinSpace.s3)
								.offset(x: MaskinSpace.s2, y: -MaskinSpace.s2)
						}
					}
					.accessibilityValue(linkedEntries.isEmpty ? "" : "\(linkedEntries.count) linked items")
			}
			// The iOS prototype keeps Live in the header; the composer keeps the mic for dictation.
			if let lead = liveLead, !isRoom, call == nil {
				Button {
					liveMeeting.present(.thread(chat: store, lead: lead))
				} label: {
					// The primary action of the bar: a filled inverse disc, like the profile avatar.
					Image(systemName: "waveform")
						.maskinSymbol(16, weight: .semibold)
						.foregroundStyle(MaskinSurface.onNavInk)
						.frame(width: MaskinSpace.s14 + MaskinSpace.s2, height: MaskinSpace.s14 + MaskinSpace.s2)
						.background(Circle().fill(MaskinSurface.navInk))
						.frame(minWidth: MaskinSpace.touchMin, minHeight: MaskinSpace.touchMin)
						.contentShape(Circle())
						.accessibilityLabel("Live")
				}
				.buttonStyle(.plain)
			}
		}
	}

	/// What the thread's `+` menu uploads through; the same source the chat's own composer uses.
	private var threadUploader: (any ChatFileUploading)? {
		guard let env = runtime?.environment else { return nil }
		return APIChatsSource(client: env.client, workspaceID: env.workspaceId ?? "", largeUploads: env.largeUploads)
	}

	@ViewBuilder
	private func threadDestination(_ route: ThreadRoute) -> some View {
		if let root = store.threadRoot(route.rootID) {
			ThreadScreen(store: store, root: root, uploader: threadUploader)
		} else {
			// The root is older than the page held: fetch it rather than show an empty screen.
			ProgressView()
				.frame(maxWidth: .infinity, maxHeight: .infinity)
				.task { _ = await store.loadedThreadRoot(route.rootID) }
		}
	}

	/// A thread push or link names a root inside this chat: open it once the root is held, fetching
	/// the thread first when it is older than the loaded page. Nothing happens for another chat's
	/// request, and an unreachable root leaves the chat open on its own.
	private func openRequestedThread() async {
		guard let request = runtime?.requestedThreadRoot, request.conversationId == store.conversationID else {
			return
		}
		if await store.loadedThreadRoot(request.rootId) != nil { threadRoute = ThreadRoute.opening(request: request) }
		if runtime?.requestedThreadRoot == request { runtime?.requestedThreadRoot = nil }
	}

	// MARK: Linked

	/// Everything the conversation's messages link to, newest first.
	private var linkedEntries: [LinkedEntry] { LinkedConversationItems.derive(from: store.allMessages) }

	/// Brings the message that linked something into view: in the timeline, or in its thread.
	private func jump(to entry: LinkedEntry, proxy: ScrollViewProxy) {
		guard let message = store.allMessages.first(where: { $0.id == entry.messageID }) else { return }
		if let route = ThreadRoute.opening(replyIn: message) {
			// The Linked sheet is still closing, and a sheet presented over it is dropped.
			Task {
				try? await Task.sleep(for: .milliseconds(450))
				threadRoute = route
			}
		} else {
			scroll(to: message.id, proxy: proxy)
		}
	}

	/// The web link to this conversation, for Copy link.
	private var chatLink: URL? {
		guard let workspaceID = runtime?.environment.workspaceId else { return nil }
		return DeepLink.chat(workspaceId: workspaceID, id: store.conversationID).universalURL()
	}

	/// Members for the nav stack: in a flow the lead first, then the rest; in a group, everyone else.
	private var memberStack: [ChatParticipant] {
		let others = store.participants.filter { $0.id != store.currentActorID }
		guard let leadID = flow?.leadID, let lead = others.first(where: { $0.id == leadID }) else { return others }
		return [lead] + others.filter { $0.id != leadID }
	}

	// MARK: Content

	/// The thread plus its observers (kept apart so `body` type-checks quickly).
	private func observedContent(_ proxy: ScrollViewProxy) -> some View {
		content(proxy)
			.onChange(of: store.messages.count) { _, _ in buzzOnNewReplies() }
			.onChange(of: store.messages.last?.id) { _, _ in buzzOnNewReplies() }
			.onChange(of: store.phase) { _, _ in primeReplyTracker() }
			// Typing means the reader is done listening.
			.onChange(of: composer.text) { _, text in if !text.isEmpty { SpeechReader.shared.stop() } }
			// A message that could not be sent is worth a buzz: it is easy to miss otherwise.
			.onChange(of: failedCount) { old, new in
				if new > old { MaskinHaptics.play(.error) }
			}
	}

	@ViewBuilder
	private func content(_ proxy: ScrollViewProxy) -> some View {
		switch store.phase {
		case .idle, .loading:
			// The skeleton only after the 300ms budget; a fast open never flashes it.
			ThreadSkeleton().opacity(slowOpen ? 1 : 0)
				.task {
					try? await Task.sleep(for: Self.skeletonAfter)
					slowOpen = true
				}
		case .failed(let message):
			EmptyState(symbol: "wifi.exclamationmark", title: "Couldn't open this chat", message: message) {
				Button("Try again") { Task { await store.load() } }.buttonStyle(.secondaryAction)
			}
		case .loaded:
			VStack(spacing: 0) {
				if let problem = store.syncProblem {
					StaleThreadBanner(problem: problem) { Task { await store.refresh() } }
						.padding(.horizontal, MaskinSpace.s9)
						.padding(.top, MaskinSpace.s3)
				}
				// An overlay, not a sibling row: appearing and disappearing must not resize the
				// scroll view, which would re-run the bottom anchor each time.
				thread(proxy)
					.overlay(alignment: .bottom) {
						if store.isCatchingUp {
							MonoLabel("Loading new messages…")
								.padding(.vertical, MaskinSpace.s3)
								.padding(.horizontal, MaskinSpace.s7)
								.background(MaskinSurface.card.opacity(0.92), in: Capsule())
								.padding(.bottom, MaskinSpace.s3)
								.allowsHitTesting(false)
								.transition(.opacity)
						}
					}
			}
			.animation(MaskinMotion.standard, value: store.syncProblem)
			.animation(MaskinMotion.standard, value: store.isCatchingUp)
		}
	}

	/// The thread's rows. Short threads in a plain stack (see `ThreadRendering`), long ones lazily.
	@ViewBuilder
	private func threadRows(_ proxy: ScrollViewProxy) -> some View {
		if ThreadRendering.usesLazyStack(rowCount: store.messages.count) {
			LazyVStack(alignment: .leading, spacing: 0) { threadContent(proxy, lazy: true) }
		} else {
			VStack(alignment: .leading, spacing: 0) { threadContent(proxy, lazy: false) }
		}
	}

	@ViewBuilder
	private func threadContent(_ proxy: ScrollViewProxy, lazy: Bool) -> some View {
		if store.hasEarlier {
			ProgressView()
				.frame(maxWidth: .infinity)
				.padding(.vertical, MaskinSpace.s5)
				// Only once the reader has scrolled: while the thread is still settling this
				// spinner can flash into view, and loading history then ends with a jump.
				.onAppear { if !followingOpen { loadEarlier(proxy) } }
		}
		// The heading and the typing hint make way for the call's own empty state.
		if (call == nil || !store.messages.isEmpty) && !repeatsNavTitle { topicHeading }
		if let pinned = store.pinnedMessage {
			PinnedMessageStrip(message: pinned, onOpen: { scroll(to: pinned.id, proxy: proxy) }, onUnpin: { store.unpin() })
				.padding(.bottom, MaskinSpace.s9)
		}
		if store.messages.isEmpty, call?.lines.isEmpty ?? true {
			if let call {
				LiveCallEmptyState(session: call)
			} else if store.serverConfirmed {
				// The server says the thread is empty: offer the one agent's own openers. A tap
				// fills the composer; nothing is sent until the person sends it.
				StarterPromptsView(prompts: store.starterPrompts) { composer.addStarter($0) }
					.padding(.top, MaskinSpace.s9)
			}
		}
		ThreadTranscript(
			store: store, lazy: lazy, onEdit: beginEdit(_:), onFillStep: { composer.fill($0) },
			onJumpToMessage: { scroll(to: $0, proxy: proxy) },
			onOpenThread: { message in
				if let route = ThreadRoute.opening(message) { threadRoute = route }
			},
			onSelectText: { selectingText = $0 },
			call: call)
		Color.clear.frame(height: 1).id(Self.bottomID)
			.onAppear { if !usesGeometryTracking { reachedBottom() } }
			.onDisappear { if !usesGeometryTracking { distanceFromBottom = JumpToLatest.showAfterDistance + 1 } }
	}

	private func thread(_ proxy: ScrollViewProxy) -> some View {
		GeometryReader { geometry in
			ScrollView {
				threadRows(proxy)
					.padding(.horizontal, MaskinSpace.s9)
					.padding(.top, MaskinSpace.s2)
					.padding(.bottom, MaskinSpace.s7)
					// Readable measure on iPad and Mac; full width on iPhone.
					.frame(maxWidth: Self.maxReadableWidth)
					.frame(maxWidth: .infinity)
			}
			.defaultScrollAnchor(.bottom)
			.opacity(revealed ? 1 : 0)
			.overlay {
				if !revealed && slowOpen { ThreadSkeleton().allowsHitTesting(false).transition(.opacity) }
			}
			.animation(.easeOut(duration: MaskinDuration.d180), value: revealed)
			.onAppear {
				viewportHeight = geometry.size.height
				settleOpen(proxy)
			}
			.onChange(of: geometry.size.height) { _, height in viewportHeight = height }
			.onUserScroll {
				userScrolled = true
				if followingOpen { followingOpen = false }
				if !revealed { revealed = true }
			}
			// The opening position waits for the server's newest page (see `settleOpen`); this runs it
			// the moment that arrives, and a timer opens at the bottom if it never does.
			.onChange(of: store.serverConfirmed) { _, _ in settleOpen(proxy) }
			.task {
				try? await Task.sleep(for: Self.openTimeout)
				if !settled { settleOpen(proxy, force: true) }
			}
			.trackingDistanceFromBottom { distance in
				distanceFromBottom = distance
				let atBottom = distance < MaskinSpace.touchMin
				// Before the opening position is chosen the thread sits at the bottom by default:
				// that is not the reader reaching the end of it.
				if revealed, atBottom != store.isAtBottom {
					store.isAtBottom = atBottom
					// Reaching the end of the unread messages is what reads them.
					if atBottom { Task { await store.markReadIfNeeded() } }
				}
				if atBottom {
					unseenCount = 0
					quickRepliesHidden = false
				}
			}
			.onUserScrollUp { quickRepliesHidden = true }
			.onChange(of: store.messages.last?.id) { _, _ in quickRepliesHidden = false }
			.refreshable { await store.refresh() }
			.scrollDismissesKeyboard(.interactively)
			.onChange(of: store.messages.last?.id) { _, _ in
				// Follow new messages only while the reader is near the bottom (or just sent one);
				// otherwise leave them where they are and count them on the jump button.
				switch newestAction() {
				case .jump: jumpToBottom(proxy)
				case .follow:
					let last = store.messages.last
					// Next turn, once the lazy stack has measured the new row: scrolling in the same
					// pass animates toward an estimated bottom that then moves, which reads as a jerk.
					Task { @MainActor in
						await Task.yield()
						if let last, last.actorID != store.currentActorID, last.author == .agent {
							// A reply is read from its first line: bring its top into view. A short one still
							// ends at the bottom (the scroll view clamps), a long one doesn't start mid-way.
							unseenCount = 0
							withAnimation(MaskinMotion.standard) {
								proxy.scrollTo(last.id, anchor: topAnchor(Self.jumpOffset))
							}
						} else {
							scrollToBottom(proxy)
						}
					}
				case .countUnseen: unseenCount += 1
				}
			}
			// The live activity card grows a line per step: keep it in view while the reader is at the bottom.
			.onChange(of: liveStepCount) { _, _ in
				guard isNearBottom, !followingOpen else { return }
				Task { @MainActor in
					await Task.yield()
					// Not animated: the card's own height is animating, and a second animation on top
					// of it makes the thread bounce.
					unseenCount = 0
					proxy.scrollTo(Self.bottomID, anchor: .bottom)
				}
			}
			// The working card appears under your message a moment after the send (once the agent has
			// the message). The send already scrolled to the bubble; without this the card lands below
			// the composer, out of sight, until the first step arrives.
			.onChange(of: store.presences().count) { _, _ in
				guard !followingOpen, isNearBottom || store.awaitingReplySince != nil else { return }
				Task { @MainActor in
					await Task.yield()
					scrollToBottom(proxy)
				}
			}
			// The "speaking…" bubble appears at the bottom: keep it in view while you are following.
			.onChange(of: call?.voice.transcript.isEmpty) { _, _ in
				if isNearBottom { scrollToBottom(proxy) }
			}
		}
	}

	/// A direct chat's heading is the nav bar's title again (and the "WITH …" link opens what the
	/// tappable nav title already opens), so it is left out; a topic or flow title still shows.
	private var repeatsNavTitle: Bool { (flow?.name ?? store.title) == navTitle }

	/// The conversation's title as the 24pt heading at the top of the scrolling content.
	private var topicHeading: some View {
		VStack(alignment: .leading, spacing: 0) {
			contextLink
			topicTitle
		}
	}

	/// The mono line above the title (spec 7 §4): `THREAD IN {FLOW}` or `WITH {NAME}`. It opens the
	/// room, so it appears only when there is a room to open.
	@ViewBuilder
	private var contextLink: some View {
		if let titleAction, let label = contextLabel {
			Button(action: titleAction) {
				HStack(spacing: MaskinSpace.s2) {
					Text(label).font(ChatType.mono11).tracking(ChatType.mono11Tracking)
					Image(systemName: "chevron.right").maskinSymbol(MaskinFontSize.t11, weight: .semibold)
				}
				.foregroundStyle(MaskinColor.ink5)
				.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
				.contentShape(Rectangle())
			}
			.buttonStyle(.maskinPressed)
			.padding(.horizontal, MaskinSpace.s2)
			.accessibilityLabel(label.capitalized)
		}
	}

	private var contextLabel: String? {
		if let flow { return "THREAD IN \(flow.name.uppercased())" }
		if let counterpart { return "WITH \(counterpart.name.uppercased())" }
		return nil
	}

	private var topicTitle: some View {
		Text(flow?.name ?? store.title)
			.maskinText(.sheetTitle)
			.foregroundStyle(MaskinColor.ink)
			.fixedSize(horizontal: false, vertical: true)
			.frame(maxWidth: .infinity, alignment: .leading)
			.padding(.horizontal, MaskinSpace.s2)
			.padding(.top, MaskinSpace.s2)
			.padding(.bottom, MaskinSpace.s10)
			.accessibilityAddTraits(.isHeader)
	}

	// MARK: Composer stack

	/// Quick replies, then the composer (or the search bar). The jump-to-latest button floats above
	/// this stack as an overlay, so it rides up with the chips and the composer without adding height.
	private func composerStack(_ proxy: ScrollViewProxy) -> some View {
		VStack(alignment: .trailing, spacing: MaskinSpace.s4) {
			let replies = call == nil && !quickRepliesHidden ? quickReplies : []
			if !replies.isEmpty {
				QuickReplyChips(replies: replies) { reply in
					if store.send(reply) == nil { composer.text = reply }
				}
				.transition(.opacity.combined(with: .move(edge: .bottom)))
			}
			if let call {
				callPanel(call)
			} else {
				if undoSend.isHeld { UndoSendBar(onUndo: undoSend.undo) }
				composerField
			}
		}
		.animation(MaskinMotion.quick, value: undoSend.isHeld)
		// Floats above the stack instead of sitting in it. This stack is the bottom inset, so a
		// button that took room in it made the inset taller the moment it appeared; the thread's
		// viewport moved, "near the bottom" flipped, the button went away and the inset shrank
		// again. Opening a long draft card in the chat started that loop and froze the screen.
		.overlay(alignment: .topTrailing) {
			if !isNearBottom && store.phase == .loaded {
				JumpToLatest(unseen: unseenCount) { scrollToBottom(proxy) }
					.offset(y: -(MaskinSpace.touchMin + MaskinSpace.s4 + MaskinSpace.s1))
					// Read first, as it was when it sat at the top of this stack.
					.accessibilitySortPriority(1)
					.transition(.opacity.combined(with: .scale(scale: 0.9)))
			}
		}
		.frame(maxWidth: Self.maxReadableWidth)
		.padding(.horizontal, MaskinSpace.s7)
		.padding(.bottom, MaskinSpace.s3)
		.frame(maxWidth: .infinity)
		.animation(MaskinMotion.standard, value: isNearBottom)
		.animation(MaskinMotion.quick, value: quickRepliesHidden ? [] : quickReplies)
	}

	/// The call running in this thread, if any.
	private var call: LiveMeetingSession? { liveCalls?.session(for: store.conversationID) }

	private func callPanel(_ call: LiveMeetingSession) -> some View {
		LiveCallPanel(
			session: call,
			mentioned: CallMentions.objects(
				in: store.messages.filter { ($0.createdAt ?? .distantFuture) >= call.startedAt ?? .distantPast }),
			onInvite: onInvite,
			onOpenObject: { runtime?.openObject($0.id) },
			onEnd: { liveCalls?.end() })
		.onAppear { liveCalls?.panelAppeared(for: call.chat.conversationID) }
		.onDisappear { liveCalls?.panelDisappeared(for: call.chat.conversationID) }
	}

	/// The shared composer (spec 7 §1): Stop in the last slot while an agent is typing, streaming
	/// or working; the reply / edit quote strip inside the bar.
	private var composerField: some View {
		MaskinComposer(
			model: composer,
			config: MaskinComposerConfig(
				variant: .floating, placeholder: placeholder, showsMic: !isRoom,
				goLive: isRoom ? liveLead.map { lead in { liveMeeting.present(.thread(chat: store, lead: lead)) } } : nil,
				suggestions: { query in
					MentionTrigger.candidates(
						query: query, participants: store.participants, workspace: store.workspaceActors,
						selfID: store.currentActorID, excluding: Set(composer.mentions.map(\.id)))
				},
				inConversation: Set(store.participants.map(\.id)),
				roster: runtime?.mentionRoster()?.roster,
				onFocusChange: { focused in if focused { quickRepliesHidden = false } },
				slash: slashSource, replyLine: replyLine),
			busy: composerBusy,
			onStop: {
				trackStop()
				Task { await store.stopLiveSessions() }
			},
			onSend: send
		)
	}

	/// The line under the box that says who will reply: the server's wake rule, read from the
	/// loaded chat. Nil while older pages that could change the answer are not loaded.
	private var replyLine: String? {
		let real = store.messages.filter { $0.kind == "message" }
		let lastOther = real.last { $0.actorID != store.currentActorID }
		return ReplyCue.line(
			selfID: store.currentActorID, participants: store.participants, tagged: composer.mentions,
			lastOther: lastOther.map { ReplyCue.Speaker(id: $0.actorID, kind: $0.author) },
			isFirstMessage: real.isEmpty && !store.hasEarlier,
			historyComplete: lastOther != nil || !store.hasEarlier)
	}

	/// Stop was pressed: one `chat_stop_clicked` per run that is about to be stopped, carrying whether
	/// the new activity card was showing.
	private func trackStop() {
		let now = Date()
		for session in store.liveSessions() where session.status == .running {
			let since = LiveActivityClock.since(
				sentAt: store.awaitingReplySince, turnStartedAt: nil, sessionStartedAt: session.startedAt)
			Analytics.shared.chatStopClicked(
				sessionID: session.id, secondsRunning: since.map { Int(now.timeIntervalSince($0)) },
				activityCard: activityV2)
		}
	}

	/// The `/` picker's items for this workspace.
	private var slashSource: SlashSource? {
		guard let env = runtime?.environment, let workspaceID = env.workspaceId else { return nil }
		return SlashSources.source(for: env, workspaceID: workspaceID)
	}

	/// Send, or — while the composer holds an edit — save the new text over the original message.
	private func send() {
		// The server refuses a message that holds a secret, so catch it here and offer the Keychain.
		if let match = SecretScanner.firstSecret(in: composer.text), let runtime {
			secretStore = SettingsServices(environment: runtime.environment).keychainStore()
			caughtSecret = CaughtSecret(text: composer.text, match: match)
			MaskinHaptics.play(.warning)
			return
		}
		if let edit = composer.takeEdit() {
			MaskinHaptics.play(.light)
			Task { await store.edit(edit.messageID, to: edit.text) }
			return
		}
		// Over the cap: the full text uploads as a file first, then the short message goes.
		let snapshot = composer.snapshot()
		if composer.isOverLength {
			Task {
				guard let (text, metadata) = await composer.takeLong() else { return }
				deliver(text, metadata: metadata, undoing: snapshot)
			}
			return
		}
		guard let (text, metadata) = composer.take() else { return }
		deliver(text, metadata: metadata, undoing: snapshot)
	}

	/// Queues the message, or with undo send on holds it for the Undo window first.
	private func deliver(_ text: String, metadata: ChatSendMetadata?, undoing snapshot: ChatComposerModel.Snapshot) {
		guard runtime?.featureFlags.isEnabled(FeatureFlagID.chatUndoSend) == true else {
			queue(text, metadata: metadata)
			return
		}
		MaskinHaptics.play(.light)
		undoSend.hold(
			send: { queue(text, metadata: metadata, quietly: true) },
			restore: { composer.restore(snapshot) })
	}

	private func queue(_ text: String, metadata: ChatSendMetadata?, quietly: Bool = false) {
		if store.send(text, metadata: metadata) == nil {
			// Nothing was queued: give the words back rather than lose them.
			composer.text = text
		} else if !quietly {
			MaskinHaptics.play(.light)
		}
	}

	/// Edit loads the text into the composer under the "Editing message" quote; sending replaces it.
	private func beginEdit(_ message: ChatMessage) {
		composer.beginEdit(messageID: message.id, text: message.content)
	}

	// MARK: New replies

	/// History present when the thread opens is never buzzed for; only what arrives afterwards.
	private func primeReplyTracker() {
		guard !handsFreeTracker.isPrimed, store.phase == .loaded else { return }
		handsFreeTracker.prime(with: store.messages)
	}

	private func buzzOnNewReplies() {
		let fresh = handsFreeTracker.newReplies(in: store.messages, currentActorID: store.currentActorID)
		// A quiet tap when an agent's reply lands while you're looking at the thread.
		if !fresh.isEmpty, scenePhase == .active { MaskinHaptics.play(.light) }
	}

	// MARK: Scrolling

	private var usesGeometryTracking: Bool {
		if #available(iOS 18, macOS 15, *) { return true }
		return false
	}

	private func reachedBottom() {
		distanceFromBottom = 0
		unseenCount = 0
		// iOS 17 has no scroll geometry: the sentinel is the only way the store learns the reader got
		// to the end. Without this a thread opened on its NEW divider was never marked read there.
		if revealed, !store.isAtBottom {
			store.isAtBottom = true
			Task { await store.markReadIfNeeded() }
		}
	}

	/// What the thread does when its newest row changes. Opened on the NEW divider and not scrolled
	/// yet, a reply arriving must not pull the reader off the first unread message.
	private func newestAction() -> ThreadScrollAction {
		let mine = store.messages.last?.actorID == store.currentActorID
		if openedOnUnread && !userScrolled && !mine { return .countUnseen }
		return ThreadScrollPolicy.onNewestChanged(
			followingOpen: followingOpen, isAtBottom: isNearBottom, newestIsMine: mine)
	}

	/// An anchor that puts the target `offset` points below the top of the viewport.
	private func topAnchor(_ offset: CGFloat) -> UnitPoint {
		UnitPoint(x: 0.5, y: viewportHeight > 0 ? min(offset / viewportHeight, 1) : 0)
	}

	/// Whether the thread has a NEW divider to open on.
	private var opensOnUnread: Bool {
		ThreadLayout.items(for: store.messages, unreadAfter: store.openedReadCursor, currentActorID: store.currentActorID)
			.contains { if case .unreadDivider = $0 { true } else { false } }
	}

	/// Choose the opening position, once, when the read cursor is known: the NEW divider 150pt below
	/// the top if there is one, else the newest message. The thread stays hidden until then, so the
	/// reader never sees it land somewhere and then move. `force` opens at the bottom when the cursor
	/// never arrived (offline).
	private func settleOpen(_ proxy: ScrollViewProxy, force: Bool = false) {
		// A saved thread knows the cursor but not the messages that arrived since: wait for the
		// server's newest page, or the divider would be missing when the position is chosen.
		guard !settled, store.serverConfirmed || force else { return }
		settled = true
		if opensOnUnread {
			openedOnUnread = true
			followingOpen = false
			store.isAtBottom = false
			proxy.scrollTo(Self.unreadDividerID, anchor: topAnchor(Self.unreadOpenOffset))
			// From here on, rows scrolling into view are the reader reading.
			store.countsSeen = true
			Task {
				try? await Task.sleep(for: .milliseconds(Self.revealDelay))
				if !userScrolled { proxy.scrollTo(Self.unreadDividerID, anchor: topAnchor(Self.unreadOpenOffset)) }
				// The rows above the divider are estimates until the lazy stack has drawn them, so
				// the first scrolls land short. Re-anchor as they measure, until the reader moves,
				// and only then show the thread: revealed first, each correction was a visible jump.
				for delay in Self.reanchorDelays {
					try? await Task.sleep(for: .milliseconds(delay))
					if userScrolled { break }
					proxy.scrollTo(Self.unreadDividerID, anchor: topAnchor(Self.unreadOpenOffset))
				}
				if await waitForTraces(), !userScrolled {
					proxy.scrollTo(Self.unreadDividerID, anchor: topAnchor(Self.unreadOpenOffset))
				}
				revealed = true
				// A thread short enough to be fully on screen never scrolls, so the bottom-reached
				// callback never fires and it would stay unread however far it is read. Checked at
				// the final position, not the one before the rows measured.
				if usesGeometryTracking, !userScrolled, distanceFromBottom < MaskinSpace.touchMin {
					store.isAtBottom = true
					await store.markReadIfNeeded()
				}
			}
			return
		}
		store.isAtBottom = true
		store.countsSeen = true
		Task { await store.markReadIfNeeded() }
		jumpToBottom(proxy)
		Task {
			try? await Task.sleep(for: .milliseconds(Self.revealDelay))
			if followingOpen { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
			if await waitForTraces(), followingOpen { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
			revealed = true
		}
	}

	/// Holds the opening for the finished turns' one-line traces, which are read after the messages
	/// and would otherwise appear under the reader one by one. Gives up after `traceWait`, so a slow
	/// network never keeps the thread hidden. True when it had to wait, so the caller re-pins.
	private func waitForTraces() async -> Bool {
		var waited = 0
		while store.isLoadingTrace, waited < Self.traceWait, !userScrolled {
			try? await Task.sleep(for: .milliseconds(50))
			waited += 50
		}
		return waited > 0
	}

	/// Pin to the newest message without animating, then once more after the rows have measured.
	private func jumpToBottom(_ proxy: ScrollViewProxy) {
		unseenCount = 0
		proxy.scrollTo(Self.bottomID, anchor: .bottom)
		Task {
			try? await Task.sleep(for: .milliseconds(200))
			if followingOpen { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
		}
	}

	/// Live steps across running sessions: changes whenever the activity card gains a line.
	private var liveStepCount: Int {
		store.liveSessions().reduce(0) { $0 + (store.trace?.liveTurn(sessionID: $1.id)?.steps.count ?? 0) }
	}

	private func scrollToBottom(_ proxy: ScrollViewProxy) {
		unseenCount = 0
		withAnimation(MaskinMotion.standard) { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
	}

	private func scroll(to id: String, proxy: ScrollViewProxy) {
		followingOpen = false
		withAnimation(MaskinMotion.standard) { proxy.scrollTo(id, anchor: topAnchor(Self.jumpOffset)) }
	}

	/// Paging into the past keeps the reader's place: re-anchor to what was the oldest row.
	private func loadEarlier(_ proxy: ScrollViewProxy) {
		guard !store.isLoadingEarlier, let oldest = store.messages.first?.id else { return }
		Task {
			await store.loadEarlier()
			proxy.scrollTo(oldest, anchor: .top)
		}
	}
}

/// The messages, dividers, handoff cards and the agents' live state, without scrolling. Split out
/// so it renders in snapshot tests (`ImageRenderer` doesn't draw scroll views). `lazy: false`
/// swaps the lazy stack for a plain one there.
struct ThreadTranscript: View {
	let store: ChatStore
	/// Opens a working agent's session from the thread's working line.
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	var lazy = true
	var now = Date()
	var onEdit: (ChatMessage) -> Void = { _ in }
	/// An intro's fill step: put its prompt in the composer.
	var onFillStep: (String) -> Void = { _ in }
	/// A tap on a reply's quote: scroll to the message with this id.
	var onJumpToMessage: (String) -> Void = { _ in }
	/// Opens the thread under a message (the pill, or Reply in thread).
	var onOpenThread: (ChatMessage) -> Void = { _ in }
	/// Opens the message's text in the select-words sheet.
	var onSelectText: (ChatMessage) -> Void = { _ in }
	/// The call running in this thread: its card shows what you are saying as you say it.
	var call: LiveMeetingSession?

	/// Agents carry their name above their words only where more than one can speak.
	/// Read once per transcript update, never per row. The agents that have spoken come from the
	/// store's cached set, so this does not scan the messages.
	private var namesAgents: Bool {
		AgentRowStyle.namesAgents(
			participants: store.participants, currentActorID: store.currentActorID,
			agentAuthorIDs: store.agentAuthorIDs)
	}

	/// Each tagged person under your message with where they stand (Working, Replied, Waiting for X).
	private func mentionChips(for message: ChatMessage) -> [MentionStateChip] {
		message.mentionIDs.compactMap { id -> MentionStateChip? in
			guard let name = store.displayName(for: id) else { return nil }
			let kind = store.participants.first { $0.id == id }?.kind
				?? store.workspaceActors.first { $0.id == id }?.participant.kind
			let state = MentionChipState.resolve(
				mentionedID: id, kind: kind, after: message, in: store.messages,
				working: store.presence(of: id) != nil)
			return MentionStateChip(id: id, name: name, state: state)
		}
	}

	/// Spacing between rows: 16 between senders, 5 within a run (16 minus the 11 bubble padding).
	static let listGap: CGFloat = MaskinSpace.s9
	static let groupedGap: CGFloat = MaskinSpace.s9 - MaskinSpace.s6

	/// What you are saying now, for the card's "speaking…" line. A voice call only has your words once
	/// they are final, and by then they are a line of the card: showing them again would repeat them.
	static func partialWords(_ call: LiveMeetingSession) -> String {
		call.voice.capturesOwnTranscript ? "" : call.voice.transcript
	}

	var body: some View {
		if lazy {
			// Flattened into the thread's own LazyVStack: a second lazy stack nested inside it
			// mis-measures under `defaultScrollAnchor(.bottom)` (blank gaps, jumping content).
			rows
		} else {
			VStack(alignment: .leading, spacing: 0) { rows }
		}
	}

	@ViewBuilder
	private var rows: some View {
		let answers = store.questionAnswerIndex
		let messages = store.messages
		let anchors =
			store.trace?.anchors(messages: messages, sessions: store.agentSessions) ?? ActivityAnchors()
		// A voice call keeps its lines in the call log, which is not observable: reading the running
		// call's lines here is what redraws the card as each one is transcribed.
		let _ = call?.lines.count
		// The same for answers tapped in the dock: their DECIDED rows come from that log too.
		let _ = call?.decisions.count
		let items = ThreadLayout.items(
			for: messages, unreadAfter: store.openedReadCursor, currentActorID: store.currentActorID,
			calls: LiveCallLog.shared.records(for: store.conversationID), callSummaries: true,
			inlineTranscript: false)
		let cardOwners = LinkedConversationItems.firstMentions(in: messages)
		let statusIDs = ThreadLayout.statusLineIDs(in: messages, currentActorID: store.currentActorID)
		let namesAgents = namesAgents
		let runs = ThreadLayout.runs(in: items)
		// Questions held on the Waiting for you card (flag chat-activity-v2), found once for the whole thread.
		let questionsOnCard = Set(waitingQuestions.compactMap(\.question.serverID))
		ForEach(items) { item in
			row(
				item, answers: answers, anchors: anchors, statusIDs: statusIDs,
				cardOwners: cardOwners, namesAgents: namesAgents, runs: runs, questionsOnCard: questionsOnCard)
				.padding(.top, ThreadLayout.gap(before: item) == .grouped ? Self.groupedGap : Self.listGap)
		}
		TimelineView(.periodic(from: now, by: 15)) { context in
			activity(at: context.date)
		}
	}

	private struct PresenceRow: Identifiable {
		let agent: ChatParticipant
		let presence: ChatAgentPresence
		var id: String { agent.id }
	}

	/// The agents' live state under the newest message: the live activity card (the one indicator,
	/// whether the agent is thinking or running tools) or the streaming reply, `Stopped` for one the
	/// user cut short, and a Resume banner for one that paused.
	@ViewBuilder
	private func activity(at date: Date) -> some View {
		let live = store.presences(at: date).map { PresenceRow(agent: $0.agent, presence: $0.presence) }
		let sessions = store.liveSessions(at: date)
		// The new chat list (flag chat-list-v2): one line naming who is working, each name a link to its session.
		if ChatListFlagCache.lastKnown, !sessions.isEmpty {
			ThreadWorkingLine(
				agents: sessions.map {
					ThreadWorkingLine.Agent(name: store.participant(for: $0.actorID).name, sessionID: $0.id)
				},
				onOpenSession: { runtime?.presentation = .session($0) }
			)
			.padding(.top, Self.listGap)
			.padding(.horizontal, MaskinSpace.s3)
		}
		let waiting = waitingQuestions
		ForEach(live) { row in
			Group {
				let session = sessions.first { $0.actorID == row.agent.id }
				if let asked = waiting.first(where: { $0.id == row.agent.id }) {
					waitingCard(asked)
				} else if let draft = store.liveReplyDraft(for: row.agent.id) {
					StreamingReplyBubble(agent: row.agent, text: draft, namesAgent: namesAgents)
				} else {
					LiveActivityView(
						agent: row.agent, fallbackActivity: session?.currentActivity,
						turn: session.flatMap { store.trace?.liveTurn(sessionID: $0.id) },
						sentAt: store.awaitingReplySince, startedAt: session?.startedAt,
						isFollowing: session.map { followController?.isFollowing($0.id) ?? false } ?? false,
						onToggleFollow: session.flatMap { toggleFollow(session: $0, agent: row.agent) },
						plain: activityV2, namesAgent: namesAgents,
						onStop: activityV2 ? stopAction(for: session) : nil)
				}
			}
			.padding(.top, Self.listGap)
			.transition(.opacity)
		}
		let liveIDs = Set(live.map(\.id))
		// An agent that asked and went quiet has no live session, so no row above: its card goes here.
		ForEach(waiting.filter { !liveIDs.contains($0.id) }) { asked in
			waitingCard(asked).padding(.top, Self.listGap)
		}
		let waitingIDs = Set(waiting.map(\.id))
		ForEach(
			store.stoppedAgentIDs.sorted().filter { !liveIDs.contains($0) && !waitingIDs.contains($0) }, id: \.self
		) { agentID in
			if activityV2 {
				StoppedCard(agent: store.participant(for: agentID)).padding(.top, Self.listGap)
			} else {
				StreamingReplyBubble(
					agent: store.participant(for: agentID), text: store.liveReplyDraft(for: agentID), stopped: true,
					namesAgent: namesAgents)
					.padding(.top, Self.listGap)
			}
		}
		if live.isEmpty, let stalled = store.stalledSession() {
			ResumeBanner(agent: store.participant(for: stalled.actorID)) {
				Task { await store.resumeSession(stalled.id) }
			}
			.padding(.top, Self.listGap)
		}
	}

	/// The one activity card (flag chat-activity-v2), read from the same flag store as the thread.
	private var activityV2: Bool { runtime?.featureFlags.isEnabled(FeatureFlagID.chatActivityV2) == true }
	/// Folded cards and the answered row (flag chat-cards-folded): a card answer posts no message.
	private var cardsFolded: Bool { runtime?.featureFlags.isEnabled(FeatureFlagID.chatCardsFolded) == true }

	/// A tap on Send answer: the card turns into its answered row with no message in the chat when
	/// the flag is on, and is sent as a message as before when it is off.
	private func answerQuestion(_ message: ChatMessage, _ picks: [Int: [String]]) {
		if cardsFolded {
			Task { await store.answerCard(question: message, picks: picks) }
		} else {
			_ = store.answer(question: message, picks: picks)
		}
	}

	/// Stop on the working row: stops this agent's run, counted like the box's Stop. Nil when the
	/// session is not running.
	private func stopAction(for session: ChatAgentSession?) -> (() -> Void)? {
		guard let session, session.status == .running else { return nil }
		return {
			let since = LiveActivityClock.since(
				sentAt: store.awaitingReplySince, turnStartedAt: nil, sessionStartedAt: session.startedAt)
			Analytics.shared.chatStopClicked(
				sessionID: session.id, secondsRunning: since.map { Int(Date().timeIntervalSince($0)) },
				activityCard: true)
			Task { await store.stopSession(session.id) }
		}
	}

	/// The agents that are waiting on an answer, with the question, in chat order. Empty with the flag off.
	private var waitingQuestions: [WaitingAsk] {
		guard activityV2 else { return [] }
		return store.participants.filter { $0.kind == .agent }
			.compactMap { agent in
				store.waitingQuestion(by: agent.id).map { WaitingAsk(agent: agent, question: $0) }
			}
	}

	/// The Waiting for you card: the agent's open question and its options, answered or dismissed
	/// the same way the inline card was.
	private func waitingCard(_ asked: WaitingAsk) -> some View {
		WaitingForYouCard(
			agent: asked.agent, question: asked.question,
			onAnswer: { picks in answerQuestion(asked.question, picks) },
			onDismiss: { _ = store.dismiss(question: asked.question) })
	}

	/// A finished turn's line under or above its message: the plain "Worked · n steps" with the flag on.
	@ViewBuilder
	private func finishedTrace(_ turn: ActivityTurn) -> some View {
		if activityV2 {
			let actorID = store.agentSessions.first { $0.id == turn.sessionID }?.actorID
			FinishedWorkView(
				turn: turn, agentName: actorID.map { store.participant(for: $0).name } ?? "The agent",
				onTryAgain: {
					Task { await store.retryTurn(messageID: turn.messageID, agentID: actorID) }
				})
		} else {
			FinishedTraceView(turn: turn)
		}
	}

	private var followController: FollowActivityController? { FollowActivityController.shared }

	/// Follow / Stop following for the agent's working card; nil where Live Activities don't exist.
	private func toggleFollow(session: ChatAgentSession, agent: ChatParticipant) -> (() -> Void)? {
		guard let controller = followController, controller.canFollow else { return nil }
		return {
			MaskinHaptics.play(.selection)
			if controller.isFollowing(session.id) {
				Task { await controller.stopFollowing(sessionId: session.id) }
			} else {
				controller.follow(
					WorkingAgent(
						id: agent.id, sessionId: session.id, name: agent.name, doing: session.currentActivity,
						startedAt: session.startedAt ?? Date(), conversationId: store.conversationID,
						topic: store.title))
			}
		}
	}

	private func actions(for message: ChatMessage, isOwn: Bool) -> MessageMenuActions {
		var actions = MessageMenuActions()
		let hasText = !message.content.isEmpty
		if hasText {
			actions.onCopy = {
				Clipboard.copy(message.content)
				MaskinHaptics.play(.selection)
			}
			actions.onSelectText = { onSelectText(message) }
		}
		if message.serverID != nil, message.kind == "message", !message.isFailed {
			actions.reacted = Set(message.reactions.filter(\.reactedByMe).map(\.emoji))
			actions.onReact = { emoji in Task { await store.toggleReaction(emoji, on: message) } }
		}
		if canOpenThread(message) {
			actions.onThread = { onOpenThread(message) }
		}
		if message.serverID != nil {
			actions.isPinned = store.isPinned(message)
			actions.onPin = { if store.isPinned(message) { store.unpin() } else { store.pin(message) } }
		}
		if message.canEdit(by: store.currentActorID) {
			actions.onEdit = { onEdit(message) }
		}
		if message.author == .agent, message.serverID != nil {
			// Ask again: only the newest agent message, and one that failed.
			let newestAgentID = store.messages.last { $0.author == .agent }?.id
			if message.id == newestAgentID || message.isErrorReply {
				actions.onTryAgain = { Task { await store.retryAgent(for: message) } }
			}
			if hasText {
				actions.onShorter = { _ = store.askForShorter(message) }
			}
			let feedback = store.override(for: message.id).feedback
			actions.feedback = feedback
			actions.onGoodAnswer = { store.setFeedback(feedback == .good ? nil : .good, on: message.id) }
			actions.onNotRight = {
				store.setFeedback(.notRight, on: message.id)
				if canOpenThread(message) { onOpenThread(message) }
			}
		}
		if message.isFailed {
			actions.onRetrySend = { store.retrySend(message.id) }
			actions.onDiscard = { store.discard(message.id) }
		}
		if hasText, !message.isFailed {
			let reading = SpeechReader.shared.isSpeaking(message.id)
			actions.readAloudTitle = reading ? "Stop reading" : "Read aloud"
			actions.onReadAloud = {
				if reading { SpeechReader.shared.stop() } else { SpeechReader.shared.speak(markdown: message.content, id: message.id) }
			}
		}
		return actions
	}

	/// Whether the thread under this message can be opened: the one way to reply (the menu row and the swipe).
	private func canOpenThread(_ message: ChatMessage) -> Bool {
		message.serverID != nil && message.kind == "message" && !message.isThreadReply && !message.isFailed
	}

	/// The message a reply's quote points at, when it is in the loaded chat.
	private func quoteTarget(of message: ChatMessage) -> ChatMessage? {
		guard let quote = message.quotedReply else { return nil }
		var quotedID: Int?
		if case .number(let n)? = message.metadata?["quoted_message_id"] { quotedID = Int(n) }
		return QuoteJump.original(of: quote, replyID: message.id, quotedID: quotedID, in: store.messages)
	}

	@ViewBuilder
	private func row(
		_ item: ThreadItem, answers: [Int: [ChatQuestionAnswer.Answer]], anchors: ActivityAnchors,
		statusIDs: Set<String>, cardOwners: [String: String], namesAgents: Bool, runs: [String: ThreadLayout.Run],
		questionsOnCard: Set<Int>
	) -> some View {
		switch item {
		case .daySeparator(let day):
			ThreadDivider(label: ThreadLayout.dayLabel(day, now: now).uppercased())
		case .system(let message):
			SystemLine(message: message)
		case .unreadDivider(let count):
			ThreadDivider.unread(count: count)
		case .callDivider(let divider):
			ThreadDivider(label: divider.label)
		case .liveCall(let card):
			LiveCallCardView(card: card, partial: call.map(Self.partialWords) ?? "")
		case .receipt(let event):
			LiveReceiptRow(event: event)
		case .callSummary(let summary, let transcript):
			LiveCallSummaryCard(summary: summary, transcript: transcript)
		case .handoff(let entries):
			HandoffGroup(entries: entries)
		case .message(let message, let showsAuthor):
			let isOwn = message.actorID == store.currentActorID
			if let id = message.serverID, let turn = anchors.aboveReply[id] {
				finishedTrace(turn).padding(.bottom, MaskinSpace.s3)
			}
			MessageRow(
				message: message, isOwn: isOwn, showsAuthor: showsAuthor, namesAgent: namesAgents,
				endsRun: runs[message.id]?.endsRun ?? true,
				mentionNames: message.mentionIDs.compactMap { store.displayName(for: $0) },
				mentionChips: isOwn ? mentionChips(for: message) : [],
				mentions: message.mentionIDs.compactMap { id in
					store.displayName(for: id).map { (id: id, name: $0) }
				},
				questionAnswers: message.serverID.flatMap { answers[$0] },
				questionNote: message.serverID.flatMap { store.questionNoteIndex[$0] },
				questionOnCard: message.serverID.map { questionsOnCard.contains($0) } ?? false,
				sendStatus: statusIDs.contains(message.id) ? MessageSendStatus.of(message, readBy: store.readBy(message)) : nil,
				messageOverride: store.override(for: message.id), isPinned: store.isPinned(message),
				versionsLocked: store.replyInFlight,
				working: !activityV2 && message.author == .agent && store.presence(of: message.actorID) != nil,
				actions: actions(for: message, isOwn: isOwn),
				onRetrySend: { store.retrySend(message.id) },
				onReply: canOpenThread(message) ? { onOpenThread(message) } : nil,
				onQuoteTap: message.quotedReply == nil
					? nil : { if let target = quoteTarget(of: message) { onJumpToMessage(target.id) } },
				threadSummary: store.threadSummary(for: message),
				onOpenThread: { onOpenThread(message) },
				onToggleReaction: { emoji in Task { await store.toggleReaction(emoji, on: message) } },
				onAnswer: { picks in answerQuestion(message, picks) },
				onDismissQuestion: { _ = store.dismiss(question: message) },
				onKeychainReply: { text, metadata in _ = store.send(text, metadata: metadata) },
				onSendStep: { prompt, introID, index in
					_ = store.send(
						prompt,
						metadata: ChatSendMetadata(fromSuggestedStep: ChatSuggestedStepRef(introMessageID: introID, index: index)))
				},
				onFillStep: onFillStep,
				introStepsOpen: AgentIntroView.stepsOpen(for: message, in: store.messages),
				cardOutcome: message.asksForAnswer
					? message.serverID.flatMap { store.cardAnswerIndex[$0] } : nil,
				chatAgents: store.participants.filter { $0.kind == .agent },
				onSelectVersion: { store.selectVersion($0, of: message.id) },
				onApprovedDraft: { title, body in
					store.tellAgentOfApproval(title: title, body: body, linkedBy: message.actorID, author: message.author)
				},
				draftSkipped: message.author == .agent && message.serverID.map { store.isDraftSkipped(inMessage: $0) } == true,
				onSkippedDraft: {
					store.tellAgentOfSkip(linkedBy: message.actorID, author: message.author, cardMessageID: message.serverID)
				},
				cardOwners: cardOwners
			)
			// A hairline at the message's foot: once it scrolls into view the message has been read
			// to its end, however many screens long it is.
			.seenAtFoot(of: message, in: store)
			if let id = message.serverID, let turn = anchors.afterTrigger[id] {
				finishedTrace(turn).padding(.top, MaskinSpace.s3)
			}
		}
	}
}

extension View {
	/// Tells the store the reader has scrolled past this message (iOS 18+; earlier systems mark
	/// read at the bottom only).
	@ViewBuilder
	fileprivate func seenAtFoot(of message: ChatMessage, in store: ChatStore) -> some View {
		if #available(iOS 18, macOS 15, *), let id = message.serverID, message.actorID != store.currentActorID {
			overlay(alignment: .bottom) {
				Color.clear.frame(height: 1)
					.onScrollVisibilityChange(threshold: 0.5) { visible in
						if visible { store.noteSeen(id) }
					}
			}
		} else {
			self
		}
	}

	/// Reports how far the reader is from the end of a scroll view, in points. Lazy-stack
	/// sentinels fire `onAppear`/`onDisappear` unreliably, so iOS 18+ reads the real geometry;
	/// iOS 17 keeps the sentinel (which reports 0 or "far").
	fileprivate func trackingDistanceFromBottom(_ action: @escaping (CGFloat) -> Void) -> some View {
		if #available(iOS 18, macOS 15, *) {
			return AnyView(
				onScrollGeometryChange(for: CGFloat.self) { geometry in
					// The visible rect is in content coordinates, so insets (the composer bar) can't skew it.
					// Bucketed: the action only fires when the bucket changes, not on every scroll frame.
					// Writing the raw offset into @State re-rendered the whole thread each frame.
					let distance = max(geometry.contentSize.height - geometry.visibleRect.maxY, 0)
					if distance < MaskinSpace.touchMin { return 0 }
					if distance <= JumpToLatest.showAfterDistance { return MaskinSpace.touchMin }
					return JumpToLatest.showAfterDistance + 1
				} action: { _, distance in
					action(distance)
				})
		}
		return AnyView(self)
	}
}

/// The newest messages could not be loaded, so the thread may be missing the latest ones. Says
/// why, and offers a retry, instead of leaving an older view looking complete.
struct StaleThreadBanner: View {
	let problem: String
	let onRetry: () -> Void

	var body: some View {
		HStack(alignment: .center, spacing: MaskinSpace.s5) {
			Image(systemName: "arrow.triangle.2.circlepath").accessibilityHidden(true)
			VStack(alignment: .leading, spacing: 0) {
				Text("Latest messages didn't load").maskinText(.subhead).fontWeight(.semibold)
				Text(problem).maskinText(.caption).lineLimit(2)
			}
			Spacer(minLength: 0)
			Button(action: onRetry) {
				Text("Retry").maskinText(.subhead).fontWeight(.semibold)
					.padding(.horizontal, MaskinSpace.s5)
					.frame(minHeight: MaskinSpace.touchMin)
					.contentShape(Rectangle())
			}
			.buttonStyle(.maskinPressed)
		}
		.foregroundStyle(MaskinColor.noticeFg)
		.padding(.leading, MaskinSpace.s8)
		.padding(.trailing, MaskinSpace.s3)
		.background(MaskinColor.noticeBg, in: RoundedRectangle(cornerRadius: MaskinRadius.panelXl, style: .continuous))
		.overlay(
			RoundedRectangle(cornerRadius: MaskinRadius.panelXl, style: .continuous)
				.strokeBorder(MaskinColor.noticeBd, lineWidth: 1))
		.accessibilityElement(children: .contain)
	}
}

/// Stands in for the thread while it loads or settles: the shape of a conversation (their messages
/// as wide cards on the left, yours as short ones on the right), bottom-aligned because a thread
/// opens at its newest message.
struct ThreadSkeleton: View {
	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s9) {
			theirs([1, 0.85, 0.5])
			mine(width: 150)
			theirs([1, 0.92, 0.78, 0.35])
			mine(width: 210)
			theirs([0.95, 0.6])
		}
		.padding(.horizontal, MaskinSpace.s9)
		.padding(.bottom, MaskinSpace.s9)
		.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
		.background(MaskinSurface.grouped)
		.accessibilityElement(children: .ignore)
		.accessibilityLabel("Loading messages")
	}

	/// A card of text lines; each is the given fraction of the card's width.
	private func theirs(_ fractions: [CGFloat]) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			ForEach(Array(fractions.enumerated()), id: \.offset) { _, fraction in
				GeometryReader { geometry in
					SkeletonBlock(height: MaskinSpace.s7, cornerRadius: MaskinRadius.tag2)
						.frame(width: geometry.size.width * fraction)
				}
				.frame(height: MaskinSpace.s7)
			}
		}
		.padding(.vertical, BubbleShape.theirVertical)
		.padding(.horizontal, BubbleShape.horizontal)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(MaskinSurface.card, in: BubbleShape.agent)
	}

	private func mine(width: CGFloat) -> some View {
		SkeletonBlock(height: MaskinSpace.s7, cornerRadius: MaskinRadius.tag2)
			.frame(width: width)
			.padding(.vertical, BubbleShape.myVertical)
			.padding(.horizontal, BubbleShape.horizontal)
			.background(MaskinSurface.inverse.opacity(0.08), in: BubbleShape.mine)
			.frame(maxWidth: .infinity, alignment: .trailing)
	}
}

/// Fires when the reader drags or flings the thread towards older messages. Programmatic scrolls
/// and keyboard inset changes move the offset too, so only motion during a user scroll phase counts.
/// iOS 17 has no scroll phase and never fires.
private struct UserScrollUpModifier: ViewModifier {
	let action: () -> Void
	@State private var userScrolling = false

	func body(content: Content) -> some View {
		if #available(iOS 18, macOS 15, *) {
			content
				.onScrollPhaseChange { _, phase in userScrolling = phase == .interacting || phase == .decelerating }
				.onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y } action: { old, new in
					if userScrolling, new < old - 1 { action() }
				}
		} else {
			content
		}
	}
}

extension View {
	fileprivate func onUserScrollUp(_ action: @escaping () -> Void) -> some View {
		modifier(UserScrollUpModifier(action: action))
	}

	/// Runs `action` when the reader starts scrolling. Observes the scroll phase on iOS 18+ so no
	/// gesture competes with the scroll view's own pan; earlier systems fall back to a passive drag.
	@ViewBuilder
	fileprivate func onUserScroll(_ action: @escaping () -> Void) -> some View {
		if #available(iOS 18.0, macOS 15.0, *) {
			onScrollPhaseChange { _, phase in if phase == .interacting { action() } }
		} else {
			simultaneousGesture(DragGesture(minimumDistance: MaskinSpace.s4).onChanged { _ in action() })
		}
	}
}
