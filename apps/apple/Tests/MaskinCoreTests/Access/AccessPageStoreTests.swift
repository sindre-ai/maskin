import Foundation
import Testing

@testable import MaskinCore

private final class FakeAccessRemote: AccessPageRemote, @unchecked Sendable {
	var snapshot: AccessPageSnapshot
	var failSet = false
	private(set) var saved: [(thing: String, agent: String, rung: AccessRung)] = []

	init(snapshot: AccessPageSnapshot) { self.snapshot = snapshot }

	func page() async throws -> AccessPageSnapshot { snapshot }

	func setRung(thing: String, agent: String, rung: AccessRung) async throws {
		if failSet { throw AccessPageError("Couldn't save that. Nothing changed.") }
		saved.append((thing, agent, rung))
		snapshot.grants = snapshot.grants.map { grant in
			guard grant.agent == agent, grant.thing == thing else { return grant }
			var changed = grant
			changed.rung = rung.rawValue
			return changed
		}
	}
}

private func sample() -> AccessPageSnapshot {
	AccessPageSnapshot(
		canEdit: true,
		agents: [AccessAgent(id: "a1", name: "Alma"), AccessAgent(id: "a2", name: "Bo")],
		things: [
			AccessThing(id: "t-slack", name: "Slack", only: ["off", "read", "ask", "do"]),
			AccessThing(id: "t-gmail", name: "Gmail", only: ["off", "read", "ask", "do"]),
		],
		grants: [
			AccessGrant(agent: "a1", thing: "t-gmail", rung: "ask"),
			AccessGrant(agent: "a1", thing: "t-slack", rung: "do", narrowedBy: 2),
			AccessGrant(agent: "a2", thing: "t-gmail", rung: "read"),
		],
		floors: [AccessFloor(id: "finance_write", name: "Writing in the books")])
}

@Suite("AccessPageStore")
@MainActor
struct AccessPageStoreTests {
	@Test("lists the selected agent's things A to Z with the rung of each")
	func rowsAndRungs() async {
		let store = AccessPageStore(remote: FakeAccessRemote(snapshot: sample()))
		await store.load()
		#expect(store.phase == .loaded)
		#expect(store.rows.map(\.name) == ["Gmail", "Slack"])
		#expect(store.rung(of: store.rows[0]) == .ask)
		#expect(store.rung(of: store.rows[1]) == .do)
		#expect(store.narrowedBy(store.rows[1]) == 2)
	}

	@Test("picking another agent shows only that agent's things")
	func otherAgent() async {
		let store = AccessPageStore(remote: FakeAccessRemote(snapshot: sample()))
		await store.load()
		store.selectedAgentId = "a2"
		#expect(store.rows.map(\.name) == ["Gmail"])
		#expect(store.rung(of: store.rows[0]) == .read)
	}

	@Test("a change is saved once and shown")
	func saves() async {
		let remote = FakeAccessRemote(snapshot: sample())
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.set(.read, for: store.rows[0])
		#expect(remote.saved.count == 1)
		#expect(remote.saved.first?.rung == .read)
		#expect(store.rung(of: store.rows[0]) == .read)
		#expect(store.actionError == nil)
	}

	@Test("choosing the rung it already has saves nothing")
	func sameRung() async {
		let remote = FakeAccessRemote(snapshot: sample())
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.set(.ask, for: store.rows[0])
		#expect(remote.saved.isEmpty)
	}

	@Test("a refused change puts the old rung back and says so")
	func refused() async {
		let remote = FakeAccessRemote(snapshot: sample())
		remote.failSet = true
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.set(.off, for: store.rows[0])
		#expect(store.rung(of: store.rows[0]) == .ask)
		#expect(store.actionError == "Couldn't save that. Nothing changed.")
	}

	@Test("only the four tool rungs map to an integration level")
	func levels() {
		#expect(AccessRung.off.integrationAccess == "none")
		#expect(AccessRung.ask.integrationAccess == "draft")
		#expect(AccessRung.do.integrationAccess == "read_write")
		#expect(AccessRung.check.integrationAccess == nil)
	}
}
