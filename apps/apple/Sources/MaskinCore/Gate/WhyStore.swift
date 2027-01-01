import Foundation
import Observation

/// The Why page of one item: the chain behind it, and Replay of each decision on tap.
@MainActor
@Observable
public final class WhyStore {
	public enum Phase: Equatable, Sendable {
		case idle, loading, loaded
		case failed(String)
	}

	public enum ReplayState: Equatable, Sendable {
		case loading
		case loaded(GateReplayResult)
		case failed(String)
	}

	public let entityId: String
	public private(set) var phase: Phase = .idle
	public private(set) var chain: GateWhyChain?
	/// A Replay per decision, filled when the person taps it. Reads only.
	public private(set) var replays: [Int: ReplayState] = [:]

	@ObservationIgnored private let remote: any GateRecordRemote

	public init(entityId: String, remote: any GateRecordRemote) {
		self.entityId = entityId
		self.remote = remote
	}

	/// An item with no decisions reads as not recorded, never an empty page.
	public var isNotRecorded: Bool { phase == .loaded && (chain?.decisions.isEmpty ?? true) }

	public func load() async {
		phase = .loading
		do {
			chain = try await remote.why(entityId: entityId)
			phase = .loaded
		} catch {
			phase = .failed(Self.text(error))
		}
	}

	public func replay(eventId: Int) async {
		replays[eventId] = .loading
		do {
			replays[eventId] = .loaded(try await remote.replay(eventId: eventId))
		} catch {
			replays[eventId] = .failed(Self.text(error))
		}
	}

	public func hideReplay(eventId: Int) { replays[eventId] = nil }

	static func text(_ error: any Error) -> String {
		(error as? GateRecordsError)?.message ?? L10n.tr("Couldn't load the record.")
	}
}

/// Recent gate decisions with the Nobody watching filter.
@MainActor
@Observable
public final class WhyListStore {
	public private(set) var phase: WhyStore.Phase = .idle
	public private(set) var items: [GateRecordItem] = []
	public private(set) var nobodyWatching = false
	public private(set) var isLoadingMore = false
	@ObservationIgnored private var nextCursor: Int?
	/// Bumped on every fresh load, so an answer for an old filter is dropped.
	@ObservationIgnored private var generation = 0
	/// Agent names for the rows, read once. A name that is missing reads as not recorded, never an id.
	public private(set) var directory = ActorDirectory()
	@ObservationIgnored private var namesLoaded = false
	@ObservationIgnored private let remote: any GateRecordRemote
	@ObservationIgnored private let names: (@Sendable () async -> ActorDirectory)?

	public init(remote: any GateRecordRemote, names: (@Sendable () async -> ActorDirectory)? = nil) {
		self.remote = remote
		self.names = names
	}

	public func agentName(_ item: GateRecordItem) -> String {
		directory.name(item.agentId) ?? WhyWording.notRecorded
	}

	public var hasMore: Bool { nextCursor != nil }

	public func load() async {
		generation += 1
		let mine = generation
		phase = .loading
		items = []
		nextCursor = nil
		if !namesLoaded, let names {
			namesLoaded = true
			directory = await names()
		}
		do {
			let page = try await remote.list(nobodyWatching: nobodyWatching, cursor: nil)
			guard mine == generation else { return }
			items = page.items
			nextCursor = page.nextCursor
			phase = .loaded
		} catch {
			guard mine == generation else { return }
			phase = .failed(WhyStore.text(error))
		}
	}

	/// Nobody watching on keeps routine, agent and unknown runs. Off shows every run.
	public func setNobodyWatching(_ on: Bool) async {
		guard on != nobodyWatching else { return }
		nobodyWatching = on
		await load()
	}

	public func loadMore() async {
		guard let cursor = nextCursor, !isLoadingMore, phase == .loaded else { return }
		let mine = generation
		isLoadingMore = true
		defer { isLoadingMore = false }
		do {
			let page = try await remote.list(nobodyWatching: nobodyWatching, cursor: cursor)
			guard mine == generation else { return }
			items += page.items
			nextCursor = page.nextCursor
		} catch {
			guard mine == generation else { return }
			phase = .failed(WhyStore.text(error))
		}
	}
}
