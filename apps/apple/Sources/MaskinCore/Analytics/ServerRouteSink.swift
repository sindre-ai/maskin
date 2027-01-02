import Foundation

/// One product event waiting to be sent. Never holds the base fields (`workspace_id`, `actor_id`,
/// `actor_type`, `surface`) as properties: the server sets those from the signed-in request.
public struct AnalyticsEvent: Codable, Sendable, Equatable, Identifiable {
	public var id: UUID
	public var name: String
	public var properties: AnalyticsProperties
	/// When the action happened, so an event sent later (offline) still lands on the right day.
	public var occurredAt: Date
	public var workspaceId: String
	public var actorId: String

	public init(
		id: UUID = UUID(), name: String, properties: AnalyticsProperties, occurredAt: Date,
		workspaceId: String, actorId: String
	) {
		self.id = id
		self.name = name
		self.properties = properties
		self.occurredAt = occurredAt
		self.workspaceId = workspaceId
		self.actorId = actorId
	}
}

/// Throw from a transport when the server will never accept the batch (a 4xx other than a sign-in
/// problem, rate limit or timeout). The batch is dropped. Any other error keeps it for the next try.
public struct AnalyticsRejected: Error, Sendable, Equatable {
	public init() {}
}

/// Where a batch goes. The real one posts to the server route (`APIAnalyticsTransport`); tests
/// record calls instead.
public protocol AnalyticsTransport: Sendable {
	func send(_ events: [AnalyticsEvent], workspaceId: String) async throws
}

/// The one way iPhone product events leave the app: queued on the phone with the time of the
/// action and sent in batches to the server (`POST /api/telemetry/client`), which applies the
/// workspace's share-usage and anonymise settings and the list of allowed names. There is no
/// third-party analytics SDK in the app.
///
/// `Analytics` decides whether an event may be sent at all (consent, workspace sharing) and hands
/// the sink the finished event with its base fields. The sink:
/// - keeps only events and property keys the server allows (`AnalyticsAllowlist`), so one unknown
///   name cannot cost a whole batch,
/// - takes the base fields off, because the server stamps `workspace_id`, `actor_id`, `actor_type`
///   and `surface` from the request,
/// - keeps unsent events across a relaunch, drops them after six days (the server takes a week),
///   when the person signs out or takes consent back, and when another person signs in.
@MainActor
public final class ServerRouteSink: AnalyticsSink {
	private let transport: any AnalyticsTransport
	private let storage: any AnalyticsStorage
	private let clock: @Sendable () -> Date
	/// Tests turn this off and call `flushNow()` themselves, so a send never races an assertion.
	private let sendsOnItsOwn: Bool
	/// Which list of allowed events applies: the phone's or the watch's.
	private let surface: AnalyticsSurface
	private var queue: [AnalyticsEvent] = []
	private var loaded = false
	private var started = false
	private var flushing = false
	private var actorId: String?

	static let queueKey = "analytics.queue.v1"
	/// Most events kept on the phone. The oldest go first.
	static let maxQueued = 200
	/// A full queue sends without waiting for the app to go to the background.
	static let flushThreshold = 20
	/// The server takes at most 50 per batch.
	static let batchSize = 50
	/// The server refuses actions older than a week. Drop a day before that.
	static let maxAge: TimeInterval = 6 * 24 * 60 * 60
	/// The server refuses actions more than 5 minutes ahead of it.
	static let maxFuture: TimeInterval = 4 * 60

	public init(
		transport: any AnalyticsTransport, storage: any AnalyticsStorage = UserDefaultsAnalyticsStorage(),
		clock: @escaping @Sendable () -> Date = { Date() }, sendsOnItsOwn: Bool = true,
		surface: AnalyticsSurface = .iphone
	) {
		self.surface = surface
		self.transport = transport
		self.storage = storage
		self.clock = clock
		self.sendsOnItsOwn = sendsOnItsOwn
	}

	public func start() {
		started = true
		if !loaded {
			loaded = true
			queue = Self.readQueue(storage)
		}
	}

	/// The signed-in person. Events another person left behind are not sent under this key.
	public func identify(_ distinctId: String) {
		actorId = distinctId
		removeQueued { $0.actorId != distinctId }
	}

	/// The server sets the workspace from the request header, so there is nothing to join.
	public func group(type: String, key: String) {}

	public func capture(_ event: String, properties: AnalyticsProperties) {
		guard started else { return }
		var rest = properties
		let workspace = rest.removeValue(forKey: "workspace_id")
		let actor = rest.removeValue(forKey: "actor_id")
		for base in ["actor_type", "surface"] { rest[base] = nil }
		guard case .string(let workspaceId)? = workspace, case .string(let actorId)? = actor,
			let clean = AnalyticsAllowlist.clean(event: event, properties: rest, surface: surface)
		else { return }
		queue.append(
			AnalyticsEvent(
				name: event, properties: clean, occurredAt: clock(), workspaceId: workspaceId,
				actorId: actorId))
		if queue.count > Self.maxQueued { queue.removeFirst(queue.count - Self.maxQueued) }
		persistQueue()
		if queue.count >= Self.flushThreshold { flush() }
	}

	/// Sign-out: forget the person and what has not been sent.
	public func reset() {
		actorId = nil
		removeQueued { _ in true }
	}

	/// Consent taken back: stop sending and forget what has not been sent.
	public func stop() {
		started = false
		reset()
	}

	public func discardQueued(workspaceId: String) {
		removeQueued { $0.workspaceId == workspaceId }
	}

	/// Sends what is queued, a batch at a time. Called when the app comes to the front or goes to
	/// the background, when someone signs in, and when the queue fills. Safe to call often: one send
	/// runs at a time, and a failed one leaves the events for the next call.
	public func flush() {
		guard sendsOnItsOwn else { return }
		Task { await flushNow() }
	}

	func flushNow() async {
		guard started, actorId != nil, !flushing else { return }
		flushing = true
		defer { flushing = false }
		dropUnsendable()
		while let first = queue.first {
			let workspace = first.workspaceId
			let batch = Array(queue.lazy.filter { $0.workspaceId == workspace }.prefix(Self.batchSize))
			do {
				try await transport.send(batch, workspaceId: workspace)
			} catch is AnalyticsRejected {
				// The server will never take this batch. Dropping it keeps one bad event from
				// blocking everything behind it.
			} catch {
				return
			}
			let sent = Set(batch.map(\.id))
			queue.removeAll { sent.contains($0.id) }
			persistQueue()
		}
	}

	/// Events that must not go out: too old or ahead of the clock for the server, or made by
	/// someone else.
	private func dropUnsendable() {
		let now = clock()
		removeQueued {
			$0.occurredAt < now.addingTimeInterval(-Self.maxAge)
				|| $0.occurredAt > now.addingTimeInterval(Self.maxFuture) || $0.actorId != actorId
		}
	}

	private func removeQueued(where shouldRemove: (AnalyticsEvent) -> Bool) {
		let before = queue.count
		queue.removeAll(where: shouldRemove)
		if queue.count != before { persistQueue() }
	}

	var queuedEvents: [AnalyticsEvent] { queue }

	private func persistQueue() {
		guard !queue.isEmpty else {
			storage.set(nil, for: Self.queueKey)
			return
		}
		let encoder = JSONEncoder()
		encoder.dateEncodingStrategy = .iso8601
		storage.set((try? encoder.encode(queue)).flatMap { String(data: $0, encoding: .utf8) }, for: Self.queueKey)
	}

	private static func readQueue(_ storage: any AnalyticsStorage) -> [AnalyticsEvent] {
		guard let text = storage.value(for: queueKey), let data = text.data(using: .utf8) else { return [] }
		let decoder = JSONDecoder()
		decoder.dateDecodingStrategy = .iso8601
		return (try? decoder.decode([AnalyticsEvent].self, from: data)) ?? []
	}
}
