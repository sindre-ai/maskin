import Foundation
import Testing

@testable import MaskinCore

/// Counts how many pieces of work run at once, and the most there ever were.
private actor Gauge {
	private var now = 0
	private(set) var peak = 0
	func enter() {
		now += 1
		peak = max(peak, now)
	}
	func leave() { now -= 1 }
}

@Suite("Bounded concurrency")
struct BoundedConcurrencyTests {
	@Test("boundedMap never runs more than the limit at once, and keeps the order of its items")
	func mapIsBounded() async {
		let gauge = Gauge()
		let results = await boundedMap(Array(0..<20), limit: 4) { (n: Int) -> Int in
			await gauge.enter()
			try? await Task.sleep(for: .milliseconds(5))
			await gauge.leave()
			return n * 2
		}
		#expect(results == (0..<20).map { $0 * 2 })
		let peak = await gauge.peak
		#expect(peak <= 4)
		#expect(peak > 1)
	}

	@Test("boundedMap on nothing returns nothing")
	func mapEmpty() async {
		let results = await boundedMap([Int](), limit: 4) { $0 }
		#expect(results.isEmpty)
	}

	@Test("the limiter lets at most `limit` through at once and lets every caller finish")
	func limiterIsBounded() async {
		let limiter = ConcurrencyLimiter(limit: 3)
		let gauge = Gauge()
		let done = await withTaskGroup(of: Int.self) { group in
			for n in 0..<12 {
				group.addTask {
					await limiter.run {
						await gauge.enter()
						try? await Task.sleep(for: .milliseconds(5))
						await gauge.leave()
						return n
					}
				}
			}
			var all: [Int] = []
			for await n in group { all.append(n) }
			return all
		}
		#expect(done.sorted() == Array(0..<12))
		#expect(await gauge.peak <= 3)
	}
}
