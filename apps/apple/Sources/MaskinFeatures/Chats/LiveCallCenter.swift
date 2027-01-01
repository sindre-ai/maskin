import Foundation
import MaskinCore
import Observation

/// The one live call the app can have, owned by the shell rather than by any screen so it keeps
/// running when you leave the thread, switch tabs or lock the phone. The call lives in a chat
/// thread: the thread shows the call full screen, or the call bar above its composer when minimised (`LiveCallViews`), and
/// every other screen shows a small pill that returns to it.
///
/// The call reads and writes through its own `ChatStore` for the conversation, not the thread's:
/// the thread's store stops when its screen goes away, and the call must not.
@MainActor
@Observable
final class LiveCallCenter {
	private(set) var current: LiveMeetingSession?
	/// A request is being resolved (finding the conversation, opening the chat).
	private(set) var isStarting = false
	/// Why a call could not start, shown once.
	var problem: String?
	/// The conversation whose thread is on screen right now, so a request to start a call can tell
	/// whether to open the thread first.
	var visibleConversationID: String?

	/// How many call panels (the bar above the thread's composer) each conversation has on
	/// screen. Counted, not a single flag: SwiftUI can create a thread's panel for a new screen
	/// before the old one has gone, and the old one disappearing must not hide the new one.
	private(set) var panelsOnScreen: [String: Int] = [:]

	func panelAppeared(for conversationID: String) {
		panelsOnScreen[conversationID, default: 0] += 1
	}

	func panelDisappeared(for conversationID: String) {
		let remaining = (panelsOnScreen[conversationID] ?? 0) - 1
		panelsOnScreen[conversationID] = remaining > 0 ? remaining : nil
	}

	func isPanelOnScreen(for conversationID: String) -> Bool {
		(panelsOnScreen[conversationID] ?? 0) > 0
	}

	/// The pill is for every screen where the call's own panel is not. Never both at once: the
	/// panel in the thread is the call bar, and that bar is the pill.
	var showsPill: Bool {
		guard let current else { return false }
		return !isPanelOnScreen(for: current.chat.conversationID)
	}

	/// Opens a conversation's thread (set by the shell: selects the Chats tab and requests it).
	@ObservationIgnored var openConversation: (String) -> Void = { _ in }
	/// Where an actor's uploaded picture is served, by actor id (set by the shell). The call card shows
	/// it as the agent's avatar.
	@ObservationIgnored var pictureURL: (String) -> URL? = { _ in nil }
	@ObservationIgnored private var ticker: Task<Void, Never>?
	/// The current call has been up at least once, so a drop is "reconnecting", not "connecting".
	@ObservationIgnored private var hasConnected = false

	var conversationID: String? { current?.chat.conversationID }

	/// A call in `conversationID`, if that is the one running.
	func session(for conversationID: String) -> LiveMeetingSession? {
		current?.chat.conversationID == conversationID ? current : nil
	}

	/// Start a call for `request`. If one is already running, go to it instead.
	func present(_ request: LiveMeetingRequest, environment: AppEnvironment) {
		if let current {
			// Asking for the call again brings it back full screen.
			current.isMinimized = false
			if visibleConversationID != current.chat.conversationID {
				openConversation(current.chat.conversationID)
			}
			return
		}
		guard !isStarting else { return }
		isStarting = true
		problem = nil
		Task {
			defer { isStarting = false }
			do {
				let (id, lead, kind, navigate, origin) = try await resolve(request, environment: environment)
				guard let chat = BriefingChat.chatStore(conversationID: id, environment: environment) else {
					throw BriefingChat.Failure(message: L10n.tr("Choose a workspace first."))
				}
				if navigate, visibleConversationID != id { openConversation(id) }
				await chat.start()
				let session = LiveMeetingSession(
					kind: kind, chat: chat, lead: lead, makePorts: LiveMeetingSession.devicePorts,
					realtime: Self.realtimeCall(
						with: lead, conversationID: id, environment: environment))
				session.origin = origin
				current = session
				session.begin()
				startCallActivity(for: session, workspaceId: environment.auth.session?.workspaceId)
				startTicker()
			} catch {
				problem = (error as? BriefingChat.Failure)?.message ?? error.localizedDescription
			}
		}
	}

	/// Hang up. The thread (the conversation the call made) comes to the front if it is not already.
	func end() {
		guard let session = current else { return }
		let id = session.chat.conversationID
		session.end()
		session.chat.stop()
		ticker?.cancel()
		ticker = nil
		current = nil
		LiveCallControl.shared.clear()
		CallActivityController.shared?.callEnded()
		if visibleConversationID != id { openConversation(id) }
	}

	func toggleMute() {
		current?.toggleMute()
		syncCallActivity(immediate: true)
	}

	/// Puts the call on the Lock Screen and in the Dynamic Island, and wires the card's Mute and End
	/// to this call. Nothing happens where Live Activities don't exist or are switched off.
	private func startCallActivity(for session: LiveMeetingSession, workspaceId: String?) {
		hasConnected = false
		LiveCallControl.shared.register(
			toggleMute: { [weak self] in self?.toggleMute() }, hangUp: { [weak self] in self?.end() })
		guard let workspaceId, let startedAt = session.startedAt else { return }
		let agentID = session.lead.id
		let picture = pictureURL(agentID)
		// The card draws the agent's picture from a file the app saves first, so it starts once the
		// picture is saved (or given up on). A call that ended meanwhile gets no card.
		Task { [weak self] in
			await CallAvatarSaver.save(agentID: agentID, pictureURL: picture)
			guard let self, self.current === session else { return }
			CallActivityController.shared?.callStarted(
				callId: session.chat.conversationID + "@" + String(startedAt.timeIntervalSince1970),
				agentName: session.lead.name, workspaceId: workspaceId,
				conversationId: session.chat.conversationID, agentID: agentID, startedAt: startedAt,
				snapshot: self.snapshot(of: session))
		}
	}

	private func syncCallActivity(immediate: Bool = false) {
		guard let session = current else { return }
		CallActivityController.shared?.sync(snapshot(of: session), immediate: immediate)
	}

	/// The call as the card sees it. `isConnected` is false while a call is being set up and again
	/// while it is recovered, so "connecting" is that before the first connection and "reconnecting"
	/// after it. A failure ends the card.
	private func snapshot(of session: LiveMeetingSession) -> LiveCallSnapshot {
		let voice = session.voice
		if voice.isConnected { hasConnected = true }
		return LiveCallSnapshot(
			voicePhase: voice.phase, isMuted: voice.isMuted,
			connection: voice.isConnected ? .connected : (hasConnected ? .reconnecting : .connecting),
			failed: voice.failure != nil || !session.isLive)
	}

	/// The OpenAI Realtime call with the lead agent. Nil when the lead isn't an agent; the call
	/// then runs as a dictated conversation.
	private static func realtimeCall(
		with lead: ChatParticipant, conversationID: String?, environment: AppEnvironment
	) -> RealtimeVoiceCall? {
		guard lead.kind == .agent else { return nil }
		return RealtimeVoiceCall(
			agentID: lead.id, agentName: lead.name, conversationID: conversationID,
			calls: URLSessionVoiceCalls(
				baseURL: environment.baseURL, clientSource: environment.clientSource,
				credentials: environment.auth.credentialsProvider),
			makeTransport: RealtimeVoiceCall.deviceTransport, chime: CallChime())
	}

	private func resolve(
		_ request: LiveMeetingRequest, environment: AppEnvironment
	) async throws -> (String, ChatParticipant, LiveMeetingKind, navigate: Bool, origin: LiveCallOrigin) {
		switch request {
		case .thread(let chat, let lead): return (chat.conversationID, lead, .adHoc, false, .thread)
		case .conversation(let id, let lead): return (id, lead, .adHoc, false, .ownThread)
		case .chiefOfStaff:
			let (id, lead) = try await BriefingChat.resolve(environment: environment, oneToOne: true)
			return (id, lead, .adHoc, true, .ownThread)
		case .dailyBriefing:
			let (id, lead) = try await BriefingChat.resolve(environment: environment, oneToOne: false)
			return (id, lead, .dailyBriefing, true, .ownThread)
		}
	}

	/// Keeps the call card's phase current while the call runs.
	private func startTicker() {
		ticker?.cancel()
		ticker = Task { [weak self] in
			while !Task.isCancelled {
				try? await Task.sleep(for: .seconds(1))
				guard let self, let session = self.current, session.isLive else { return }
				session.noteConnection()
				self.syncCallActivity()
			}
		}
	}
}
