import Foundation

@testable import MaskinCore

/// Records every batch a `ServerRouteSink` sends, and fails on demand.
final class RecordingAnalyticsTransport: AnalyticsTransport, @unchecked Sendable {
	private let lock = NSLock()
	private var recorded: [(workspaceId: String, events: [AnalyticsEvent])] = []
	private var failure: (any Error)?

	var batches: [(workspaceId: String, events: [AnalyticsEvent])] { lock.withLock { recorded } }
	var sent: [AnalyticsEvent] { batches.flatMap(\.events) }
	var names: [String] { sent.map(\.name) }

	func fail(with error: (any Error)?) { lock.withLock { failure = error } }

	func send(_ events: [AnalyticsEvent], workspaceId: String) async throws {
		try lock.withLock {
			if let failure { throw failure }
			recorded.append((workspaceId, events))
		}
	}
}

struct TransientFailure: Error {}

/// Stands in for the sink: remembers what `Analytics` handed it, with the base fields still on.
@MainActor
final class CapturingSink: AnalyticsSink {
	struct Event: Equatable {
		var name: String
		var properties: AnalyticsProperties
	}
	var events: [Event] = []
	var discarded: [String] = []
	var flushes = 0

	func start() {}
	func identify(_ distinctId: String) {}
	func group(type: String, key: String) {}
	func capture(_ event: String, properties: AnalyticsProperties) {
		events.append(Event(name: event, properties: properties))
	}
	func reset() {}
	func stop() {}
	func flush() { flushes += 1 }
	func discardQueued(workspaceId: String) { discarded.append(workspaceId) }

	var names: [String] { events.map(\.name) }
	func named(_ name: String) -> [Event] { events.filter { $0.name == name } }
}

/// The real path an event takes on the phone, with nothing sent on its own: `Analytics` with
/// consent given, its `ServerRouteSink`, and a transport that records the batches.
@MainActor
struct AnalyticsRig {
	let analytics: Analytics
	let sink: ServerRouteSink
	let transport: RecordingAnalyticsTransport
	let storage: InMemoryAnalyticsStorage

	init(
		storage: InMemoryAnalyticsStorage = InMemoryAnalyticsStorage(),
		now: Date = Date(timeIntervalSince1970: 1_800_000_000), signedIn: Bool = true,
		consent: AnalyticsConsent? = .granted
	) {
		if let consent { storage.set(consent.rawValue, for: Analytics.consentKey) }
		let transport = RecordingAnalyticsTransport()
		let sink = ServerRouteSink(
			transport: transport, storage: storage, clock: { now }, sendsOnItsOwn: false)
		let analytics = Analytics()
		analytics.configure(sink: sink, storage: storage, clock: { now })
		if signedIn { analytics.sessionChanged(actorId: "actor-1", workspaceId: "ws-1") }
		self.analytics = analytics
		self.sink = sink
		self.transport = transport
		self.storage = storage
	}

	/// What waits on the phone to be sent.
	var queued: [AnalyticsEvent] { sink.queuedEvents }
	func flush() async { await sink.flushNow() }
}
