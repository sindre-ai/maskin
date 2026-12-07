import Foundation
import Testing

@testable import MaskinCore

/// Holds the poll's wait until the test lets it go, and records how long it was asked to wait.
private actor TickGate {
	private var waiting: [CheckedContinuation<Void, Never>] = []
	private(set) var requested: [Duration] = []

	func wait(_ duration: Duration) async {
		requested.append(duration)
		await withCheckedContinuation { waiting.append($0) }
	}

	func releaseOne() { if !waiting.isEmpty { waiting.removeFirst().resume() } }
	func releaseAll() {
		let all = waiting
		waiting = []
		for c in all { c.resume() }
	}
}

private func working(_ id: String) -> ConversationSummary {
	var c = chatConvo(id)
	c.working = [ChatWorkingAgent(agentID: "agent", sessionID: "s-\(id)")]
	return c
}

@MainActor
private func makeStore(_ api: FakeListAPI, hub: EventHub? = nil, gate: TickGate) -> ConversationsStore {
	let store = ConversationsStore(api: api, events: hub)
	store.workingSleep = { await gate.wait($0) }
	return store
}

@Suite("ConversationsStore working re-read")
@MainActor
struct ConversationsWorkingPollTests {
	@Test("while a row works the list is re-read every 15 seconds, and it stops once none does")
	func pollsThenStops() async {
		let api = FakeListAPI([working("a")])
		let gate = TickGate()
		let store = makeStore(api, gate: gate)
		await store.refresh()
		#expect(await eventually { await gate.requested == [.seconds(15)] })
		#expect(await api.listCalls == 1)

		// The agent finished without an event: the next re-read returns the row without working.
		await api.set([chatConvo("a")])
		await gate.releaseOne()
		#expect(await eventually { await api.listCalls == 2 })
		#expect(await eventually { store.conversations.allSatisfy { $0.working.isEmpty } })

		// No further wait is asked for, and no further re-read happens.
		try? await Task.sleep(for: .milliseconds(100))
		#expect(await gate.requested.count == 1)
		await gate.releaseAll()
		try? await Task.sleep(for: .milliseconds(100))
		#expect(await api.listCalls == 2)
	}

	@Test("a list with no working row never starts the re-read")
	func idleListDoesNotPoll() async {
		let api = FakeListAPI([chatConvo("a"), chatConvo("b")])
		let gate = TickGate()
		let store = makeStore(api, gate: gate)
		await store.refresh()
		try? await Task.sleep(for: .milliseconds(100))
		#expect(await gate.requested.isEmpty)
	}

	@Test("it keeps going while the row still works after a re-read")
	func keepsGoing() async {
		let api = FakeListAPI([working("a")])
		let gate = TickGate()
		let store = makeStore(api, gate: gate)
		await store.refresh()
		#expect(await eventually { await gate.requested.count == 1 })
		await gate.releaseOne()
		#expect(await eventually { await gate.requested.count == 2 })
		#expect(await api.listCalls == 2)
		store.stop()
		await gate.releaseAll()
	}

	@Test("in the background it does not re-read, and the return reloads once")
	func backgroundSkips() async {
		let api = FakeListAPI([working("a")])
		let gate = TickGate()
		let hub = scriptedHub([])
		let store = makeStore(api, hub: hub, gate: gate)
		await store.refresh()
		#expect(await eventually { await gate.requested.count == 1 })

		let signals = hub.subscribe()
		hub.setForeground(false)
		await gate.releaseOne()
		try? await Task.sleep(for: .milliseconds(100))
		#expect(await api.listCalls == 1)

		// The skip was noted, so the hub asks every store to reload when the app returns.
		hub.setForeground(true)
		var iterator = signals.makeAsyncIterator()
		let signal = await iterator.next()
		guard case .reconnected? = signal else {
			Issue.record("expected a reload signal on return, got \(String(describing: signal))")
			return
		}
	}

	@Test("stop ends the re-read")
	func stopEnds() async {
		let api = FakeListAPI([working("a")])
		let gate = TickGate()
		let store = makeStore(api, gate: gate)
		await store.refresh()
		#expect(await eventually { await gate.requested.count == 1 })
		store.stop()
		await gate.releaseAll()
		try? await Task.sleep(for: .milliseconds(100))
		#expect(await api.listCalls == 1)
	}
}
