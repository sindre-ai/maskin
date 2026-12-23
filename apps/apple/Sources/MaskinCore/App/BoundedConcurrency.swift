import Foundation

/// Lets at most `limit` pieces of work run at once; the rest wait their turn.
///
/// The server refuses reads beyond a small number in flight per sign-in key (8, with a queue of
/// 60 that waits up to 10 s), so a screen that starts one request per flow at the same moment
/// gets 503s. Callers that fan out share one limiter and keep under that cap.
public actor ConcurrencyLimiter {
	private let limit: Int
	private var running = 0
	private var waiting: [CheckedContinuation<Void, Never>] = []

	public init(limit: Int) { self.limit = max(limit, 1) }

	public func run<T: Sendable>(_ work: @Sendable () async throws -> T) async rethrows -> T {
		await acquire()
		defer { release() }
		return try await work()
	}

	private func acquire() async {
		if running < limit {
			running += 1
			return
		}
		await withCheckedContinuation { waiting.append($0) }
	}

	private func release() {
		if waiting.isEmpty {
			running -= 1
		} else {
			// The slot passes straight to the next in line, so `running` stays at the limit.
			waiting.removeFirst().resume()
		}
	}
}

/// `work` on every item with at most `limit` running at once, results in the order of `items`.
public func boundedMap<Item: Sendable, Result: Sendable>(
	_ items: [Item], limit: Int, _ work: @escaping @Sendable (Item) async -> Result
) async -> [Result] {
	var results = [Result?](repeating: nil, count: items.count)
	await withTaskGroup(of: (Int, Result).self) { group in
		var next = 0
		while next < min(max(limit, 1), items.count) {
			let index = next
			let item = items[index]
			group.addTask { (index, await work(item)) }
			next += 1
		}
		for await (index, result) in group {
			results[index] = result
			if next < items.count {
				let index = next
				let item = items[index]
				group.addTask { (index, await work(item)) }
				next += 1
			}
		}
	}
	return results.compactMap { $0 }
}
