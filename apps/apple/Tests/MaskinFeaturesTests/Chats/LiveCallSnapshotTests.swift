import Foundation
import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI
import Testing

#if canImport(AppKit)
import AppKit
#elseif canImport(UIKit)
import UIKit
#endif

@testable import MaskinFeatures

private let me = ChatParticipant(id: "me", name: "Alex Preview", kind: .human)
private let cos = ChatParticipant(id: "cos", name: "Chief of Staff", kind: .agent)

private actor CallFixtureAPI: ChatAPI {
	let rows: [ChatMessage]
	init(_ rows: [ChatMessage]) { self.rows = rows }
	func detail(conversationID: String) async throws -> ConversationSummary {
		ConversationSummary(id: "c1", title: "Daily briefing", participants: [me, cos], lastReadMessageID: nil)
	}
	func messages(conversationID: String, beforeID: Int?, afterID: Int?, limit: Int) async throws -> MessagePage {
		MessagePage(messages: rows, hasMore: false)
	}
	func send(conversationID: String, content: String, metadata: ChatSendMetadata?, idempotencyKey: String) async throws -> ChatMessage {
		try await Task.sleep(for: .seconds(60))
		throw ChatsError("offline")
	}
	func retry(conversationID: String, messageID: Int, agentID: String?) async throws {}
	func markRead(conversationID: String, lastMessageID: Int) async throws {}
	func addParticipants(conversationID: String, actorIDs: [String]) async throws {}
	func actors() async throws -> [ChatActor] { [ChatActor(participant: cos, agentState: .running)] }
}

/// A connection that goes nowhere, so the call stays "connecting" until the test says otherwise.
@MainActor
private final class IdleTransport: RealtimeTransport {
	var onConnection: (@MainActor @Sendable (RealtimeConnectionState) -> Void)?
	var onEvent: (@MainActor @Sendable (Data) -> Void)?
	func makeOffer(
		onEvent: @escaping @MainActor @Sendable (Data) -> Void,
		onConnection: @escaping @MainActor @Sendable (RealtimeConnectionState) -> Void
	) async throws -> String {
		self.onEvent = onEvent
		self.onConnection = onConnection
		return "offer-sdp"
	}
	func accept(answer: String) async throws {}
	func send(_ json: String) {}
	func setMicEnabled(_ enabled: Bool) {}
	func restartIce() {}
	func close() {}
	func receive(_ type: String) { onEvent?(Data(#"{"type":"\#(type)"}"#.utf8)) }
}

private actor IdleCalls: VoiceCalling {
	func create(agentActorID: String, conversationID: String?) async throws -> String { "vs-1" }
	func offer(voiceSessionID: String, sdp: String, noiseReduction: VoiceNoiseReduction?) async throws
		-> VoiceCallAnswer
	{
		VoiceCallAnswer(sdp: "answer-sdp", toolsAvailable: true, persistTranscripts: true)
	}
	func hangup(
		voiceSessionID: String, reason: VoiceCallEndReason, inputAudioSeconds: Int, outputAudioSeconds: Int
	) async throws -> String? { nil }
}

@MainActor
private func chatStore(agentLine: String? = nil) async -> ChatStore {
	var rows: [ChatMessage] = []
	if let agentLine {
		rows.append(
			.confirmed(
				serverID: 1, conversationID: "c1", actorID: cos.id, actorName: cos.name, author: .agent,
				content: agentLine, createdAt: Date()))
	}
	let api = CallFixtureAPI(rows)
	let outbox = Outbox(
		fileURL: FileManager.default.temporaryDirectory.appendingPathComponent("call-snap-\(UUID().uuidString).json"),
		executor: ChatSendExecutor(api: api, onDelivered: { _, _ in }), network: ManualNetworkMonitor(isOnline: false),
		workspaceId: { "w1" })
	let store = ChatStore(
		conversationID: "c1", currentActorID: "me", currentActorName: me.name, api: api,
		queue: ChatSendQueue(outbox: outbox), events: nil, pollInterval: nil)
	await store.load()
	return store
}

private func silentPorts(_ send: @escaping @MainActor (String) -> Void) -> LiveVoiceController.Ports {
	LiveVoiceController.Ports(
		startListening: { _ in nil }, stopListening: {}, isListening: { true }, speak: { _, _ in }, stopSpeaking: {},
		isSpeaking: { false }, send: { _ in })
}

/// A call on the dictation loop: listening, with the agent's last line as the caption if there is one.
@MainActor
private func dictationSession(agentLine: String? = nil) async -> LiveMeetingSession {
	let session = LiveMeetingSession(
		kind: .adHoc, chat: await chatStore(agentLine: agentLine), lead: cos, makePorts: silentPorts)
	session.voice.begin(existing: [])
	return session
}

/// A Realtime call. Connecting until `connect()`, then listening, and speaking after `speak()`.
@MainActor
private final class RealtimeFixture {
	let transport = IdleTransport()
	var session: LiveMeetingSession!

	init() async {
		let call = RealtimeVoiceCall(
			agentID: cos.id, agentName: cos.name, conversationID: "c1", calls: IdleCalls(),
			makeTransport: { [transport] in transport },
			reconnectWindow: .seconds(3600), recoveryDelays: [.milliseconds(5)], chime: nil)
		session = LiveMeetingSession(
			kind: .adHoc, chat: await chatStore(), lead: cos, makePorts: silentPorts, realtime: call)
		session.voice.begin(existing: [])
		for _ in 0..<20 { await Task.yield() }
		try? await Task.sleep(for: .milliseconds(20))
	}

	func connect() {
		transport.onConnection?(.connected)
		transport.receive("session.created")
	}

	func speak() { transport.receive("output_audio_buffer.started") }
}

@MainActor
private func render<V: View>(_ view: V, size: CGSize, dark: Bool, name: String) throws -> URL? {
	let framed = view
		.frame(width: size.width, height: size.height)
		.background(MaskinSurface.grouped)
		.environment(\.colorScheme, dark ? .dark : .light)
	let renderer = ImageRenderer(content: framed)
	renderer.scale = 2
	guard let image = renderer.cgImage else {
		Issue.record("ImageRenderer produced no image for \(name)")
		return nil
	}
	let dir =
		ProcessInfo.processInfo.environment["LIVECALL_SNAPSHOT_DIR"]
		?? NSTemporaryDirectory() + "livecall-snapshots"
	try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
	let url = URL(fileURLWithPath: dir).appendingPathComponent("\(name)-\(dark ? "dark" : "light").png")
	#if canImport(AppKit)
	try NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])?.write(to: url)
	#elseif canImport(UIKit)
	try UIImage(cgImage: image).pngData()?.write(to: url)
	#endif
	return url
}

private let phone = CGSize(width: 390, height: 780)
private let barSize = CGSize(width: 390, height: 96)

@MainActor
@Suite("Live call: full screen and minimised bar") struct LiveCallSnapshotTests {
	private func fullScreen(_ session: LiveMeetingSession) -> some View {
		LiveCallFullScreen(
			session: session, mentioned: [], onInvite: {}, onOpenObject: { _ in }, onEnd: {})
	}

	private func bar(_ session: LiveMeetingSession) -> some View {
		LiveCallBar(session: session, onOpen: {}, onEnd: {}).padding(.horizontal, MaskinSpace.s7)
	}

	/// Draws the full-screen call and the bar in light and dark; the pictures land in
	/// `LIVECALL_SNAPSHOT_DIR` (or the temporary folder).
	private func draw(_ session: LiveMeetingSession, name: String) throws {
		for dark in [false, true] {
			let big = try render(fullScreen(session), size: phone, dark: dark, name: "full-\(name)")
			#expect(big != nil)
			let small = try render(bar(session), size: barSize, dark: dark, name: "bar-\(name)")
			#expect(small != nil)
		}
	}

	@Test("listening, with the agent's last line as the caption")
	func listening() async throws {
		let session = await dictationSession(agentLine: "Two things are waiting. The first is the profile rewrite.")
		#expect(session.stateLine == nil)
		try draw(session, name: "listening")
	}

	@Test("muted says Muted and nothing else")
	func muted() async throws {
		let session = await dictationSession()
		session.voice.toggleMute()
		#expect(session.stateLine == "Muted")
		try draw(session, name: "muted")
	}

	@Test("an error keeps its full sentence and next step")
	func failed() async throws {
		let session = await dictationSession()
		let message = "Voice is unavailable. Tap End and try again."
		session.dictation.fail(message)
		#expect(session.stateLine == message)
		try draw(session, name: "error")
	}

	@Test("connecting reads Connecting, and a drop after connecting reads Reconnecting")
	func connecting() async throws {
		let call = await RealtimeFixture()
		#expect(call.session.stateLine == "Connecting…")
		try draw(call.session, name: "connecting")
		call.connect()
		call.session.noteConnection()
		#expect(call.session.stateLine == nil)
		call.transport.onConnection?(.failed)
		#expect(call.session.stateLine == "Reconnecting…")
	}

	@Test("the agent speaking draws too")
	func speaking() async throws {
		let call = await RealtimeFixture()
		call.connect()
		call.speak()
		#expect(call.session.voice.phase == .speaking)
		try draw(call.session, name: "speaking")
	}

	@Test("a call starts full screen, and minimising it folds it to the bar")
	func startsFullScreen() async {
		let session = await dictationSession()
		#expect(!session.isMinimized)
		session.isMinimized = true
		#expect(session.isMinimized)
	}
}
