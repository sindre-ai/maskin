import Foundation
import Testing

@testable import MaskinCore

/// Remembers what the watch recorded, in order.
@MainActor
private final class RecordingWatchEvents: WatchEventSink {
	private(set) var events: [any WatchTrackedEvent] = []
	func record(_ event: any WatchTrackedEvent) { events.append(event) }
	var names: [String] { events.map(\.name) }
}

/// The real path a watch event takes: the watch's `Analytics`, its `ServerRouteSink` on the watch
/// list, and a transport that records the batches. Nothing is sent on its own.
@MainActor
private struct WatchRig {
	let analytics: Analytics
	let sink: ServerRouteSink
	let transport: RecordingAnalyticsTransport
	let events: WatchAnalyticsSink

	init(phoneConsent: AnalyticsConsent?) {
		let now = Date(timeIntervalSince1970: 1_800_000_000)
		let storage = InMemoryAnalyticsStorage()
		let transport = RecordingAnalyticsTransport()
		let sink = ServerRouteSink(
			transport: transport, storage: storage, clock: { now }, sendsOnItsOwn: false, surface: .watch)
		let analytics = Analytics(surface: .watch)
		analytics.configure(sink: sink, storage: storage, clock: { now })
		analytics.sessionChanged(actorId: "actor-1", workspaceId: "ws-1")
		if let phoneConsent { analytics.follow(consent: phoneConsent) }
		self.analytics = analytics
		self.sink = sink
		self.transport = transport
		events = WatchAnalyticsSink(analytics: analytics)
	}

	func recordAll() {
		events.record(
			WatchAnswerSpokenEvent(setting: .always, spoken: "One two three.", answer: "One two three. Four."))
		events.record(
			WatchAnswerStoppedEvent(
				speechStartedAt: Date(timeIntervalSince1970: 100), stoppedAt: Date(timeIntervalSince1970: 101.5)))
		events.record(WatchChatOpenedEvent(chatID: "chat-1"))
		events.record(WatchChatStartedEvent(chatID: "chat-2"))
		events.record(WatchLiveTurnCompletedEvent(turn: 1, spoken: true))
	}
}

@Suite("Watch events")
struct WatchEventsTests {
	@Test("each of the five events carries counts, ids and categories only")
	func properties() {
		let spoken = WatchAnswerSpokenEvent(setting: .off, spoken: "Short.", answer: "Short. And more.", source: .live)
		#expect(spoken.properties.keys.sorted() == ["answer_words", "setting", "source", "spoken_words"])
		#expect(spoken.properties["source"] == .string("live"))

		let stopped = WatchAnswerStoppedEvent(
			speechStartedAt: Date(timeIntervalSince1970: 10), stoppedAt: Date(timeIntervalSince1970: 11.25))
		#expect(WatchAnswerStoppedEvent.name == "watch_answer_stopped")
		#expect(stopped.properties == ["source": .string("answer"), "ms_since_speech_start": .int(1250)])

		#expect(WatchChatOpenedEvent.name == "watch_chat_opened")
		#expect(WatchChatOpenedEvent(chatID: "c").properties == ["entity_id": .string("c")])
		#expect(WatchChatStartedEvent.name == "watch_chat_started")
		#expect(WatchChatStartedEvent(chatID: "c").properties == ["entity_id": .string("c")])

		#expect(WatchLiveTurnCompletedEvent.name == "watch_live_turn_completed")
		#expect(
			WatchLiveTurnCompletedEvent(turn: 2, spoken: false).properties == ["turn": .int(2), "spoken": .bool(false)])
	}

	@Test("a Stop before the clock moved reads as zero milliseconds, never negative")
	func stoppedNeverNegative() {
		let event = WatchAnswerStoppedEvent(
			source: .live, speechStartedAt: Date(timeIntervalSince1970: 50), stoppedAt: Date(timeIntervalSince1970: 49))
		#expect(event.msSinceSpeechStart == 0)
	}

	@Test("every property of every watch event passes the watch allowlist, and none is dropped")
	func allowlistAcceptsWhatTheWatchSends() {
		let all: [any WatchTrackedEvent] = [
			WatchAnswerSpokenEvent(setting: .whenISpoke, spoken: "A b.", answer: "A b c."),
			WatchAnswerStoppedEvent(speechStartedAt: Date(timeIntervalSince1970: 1), stoppedAt: Date(timeIntervalSince1970: 2)),
			WatchChatOpenedEvent(chatID: "9f1c2e3a-0000-4000-8000-000000000001"),
			WatchChatStartedEvent(chatID: "9f1c2e3a-0000-4000-8000-000000000002"),
			WatchLiveTurnCompletedEvent(turn: 3, spoken: true),
		]
		for event in all {
			let kept = AnalyticsAllowlist.clean(event: event.name, properties: event.properties, surface: .watch)
			#expect(kept == event.properties, "\(event.name)")
		}
	}

	@Test("the watch list refuses phone events and text, and the phone list refuses watch events")
	func listsAreApart() {
		#expect(AnalyticsAllowlist.clean(event: "app_opened", properties: [:], surface: .watch) == nil)
		#expect(AnalyticsAllowlist.clean(event: "watch_chat_opened", properties: [:], surface: .iphone) == nil)
		let kept = AnalyticsAllowlist.clean(
			event: "watch_chat_opened",
			properties: ["entity_id": "chat-1", "title": "Quarterly plan", "agent_name": "Developer"], surface: .watch)
		#expect(kept == ["entity_id": .string("chat-1")])
		// A sentence cannot pass as an id.
		let sentence = AnalyticsAllowlist.clean(
			event: "watch_chat_started", properties: ["entity_id": "what is blocked today"], surface: .watch)
		#expect(sentence == [:])
	}

	@Test("the phone's answer travels to the watch in the application context")
	func consentContext() {
		for consent in [AnalyticsConsent.undecided, .granted, .denied] {
			#expect(AnalyticsConsent(context: consent.context) == consent)
		}
		#expect(AnalyticsConsent(context: [:]) == nil)
		#expect(AnalyticsConsent(context: ["analyticsConsent": "maybe"]) == nil)
	}

	@MainActor
	@Test("with the phone's yes, the five events go to the server, once each, with no base fields")
	func sendsFiveEventsOnce() async {
		let rig = WatchRig(phoneConsent: .granted)
		rig.recordAll()
		await rig.sink.flushNow()
		#expect(
			rig.transport.names == [
				"watch_answer_spoken", "watch_answer_stopped", "watch_chat_opened", "watch_chat_started",
				"watch_live_turn_completed",
			])
		for event in rig.transport.sent {
			for base in ["workspace_id", "actor_id", "actor_type", "surface", "feature_area"] {
				#expect(event.properties[base] == nil, "\(event.name) carries \(base)")
			}
			#expect(event.workspaceId == "ws-1")
			#expect(event.actorId == "actor-1")
		}
		#expect(rig.transport.sent[1].properties["ms_since_speech_start"] == .int(1500))
	}

	@MainActor
	@Test("nothing is sent before the phone says yes, or after it says no")
	func noConsentNoEvents() async {
		for consent in [nil, AnalyticsConsent.undecided, .denied] {
			let rig = WatchRig(phoneConsent: consent)
			rig.recordAll()
			await rig.sink.flushNow()
			#expect(rig.transport.sent.isEmpty, "consent \(String(describing: consent))")
		}
		// A no taken back after a yes stops sending at once.
		let rig = WatchRig(phoneConsent: .granted)
		rig.analytics.follow(consent: .denied)
		rig.recordAll()
		await rig.sink.flushNow()
		#expect(rig.transport.sent.isEmpty)
	}

	@MainActor
	@Test("the watch sends no app-opened, install or first sign-in events of its own")
	func noPhoneLifecycleEvents() async {
		let rig = WatchRig(phoneConsent: .granted)
		rig.analytics.appOpened()
		rig.analytics.screen("Home")
		await rig.sink.flushNow()
		#expect(rig.transport.sent.isEmpty)
		#expect(rig.analytics.surface == .watch)
	}

	@MainActor
	@Test("the phone stamps watch events with the watch surface")
	func composeUsesSurface() {
		let props = Analytics.compose(
			event: "watch_chat_opened", properties: ["entity_id": "c"], actorId: "a", workspaceId: "w", surface: .watch)
		#expect(props["surface"] == .string("watch"))
		let phone = Analytics.compose(event: "app_opened", properties: [:], actorId: "a", workspaceId: "w")
		#expect(phone["surface"] == .string("iphone"))
	}

	@Test("a typed or tapped question stays text, so no answer is spoken and no event follows")
	func typedStaysText() {
		#expect(WatchAnswerVoice.decide(setting: .whenISpoke, questionWasSpoken: false, muted: false) == .text)
		#expect(WatchAnswerVoice.decide(setting: .off, questionWasSpoken: true, muted: false) == .text)
		// Muted: would have been spoken, shown as text, so the spoken event is not sent either.
		#expect(WatchAnswerVoice.decide(setting: .always, questionWasSpoken: false, muted: true) == .mutedText)
	}

	@MainActor
	@Test("a Live turn is counted once when its answer arrives, and not for a repeat or a pause")
	func liveTurnCounted() {
		let recorder = RecordingWatchEvents()
		let listening = WatchListeningStore(
			transcriber: nil, settle: WatchLive.silenceBeforeSend, maxDuration: WatchLive.longestTurn,
			makeMicrophone: { fatalError("no microphone in this test") })
		let conversation = WatchConversationStore(timeout: .milliseconds(50), pollEvery: .milliseconds(10)) {
			throw WatchConversationStore.SignedOut()
		}
		var muted = false
		let live = WatchLiveSession(listening: listening, conversation: conversation, isMuted: { muted }, events: recorder)
		func reply(_ id: String) -> ChatMessage {
			ChatMessage(
				id: id, serverID: 7, conversationID: "c", actorID: "agent", actorName: "Developer", author: .agent,
				kind: "message", content: "Done.")
		}
		live.start()
		listening.deliver("First")
		live.conversationChanged(phase: .answered, answer: reply("a1"), waitingToSend: false)
		// The same answer again changes nothing.
		live.conversationChanged(phase: .answered, answer: reply("a1"), waitingToSend: false)
		#expect(recorder.names == ["watch_live_turn_completed"])
		#expect(recorder.events[0].properties == ["turn": .int(1), "spoken": .bool(true)])

		live.speechEnded()
		muted = true
		listening.deliver("Second")
		live.conversationChanged(phase: .answered, answer: reply("a2"), waitingToSend: false)
		#expect(recorder.events[1].properties == ["turn": .int(2), "spoken": .bool(false)])

		// Paused: the answer lands in the chat but no turn finished on the wrist.
		live.wristDown()
		live.conversationChanged(phase: .answered, answer: reply("a3"), waitingToSend: false)
		#expect(recorder.events.count == 2)
	}
}
