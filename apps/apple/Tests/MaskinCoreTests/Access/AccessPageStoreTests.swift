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

	private func toolsSnapshot() -> AccessPageSnapshot {
		AccessPageSnapshot(
			canEdit: true,
			agents: [AccessAgent(id: "a1", name: "Alma")],
			things: [
				AccessThing(id: "t-slack", name: "Slack", only: ["off", "read", "ask", "do"]),
				AccessThing(
					id: "t-li", name: "LinkedIn", only: ["off", "read", "ask", "do"], hasGroupLevels: true,
					tools: [
						AccessTool(name: "publish_post", tag: "send", group: "posts"),
						AccessTool(name: "acc__get_profile", tag: "read"),
					],
					groups: [AccessToolGroup(key: "posts", label: "Posts")]),
			],
			grants: [
				AccessGrant(agent: "a1", thing: "t-slack", rung: "do"),
				AccessGrant(
					agent: "a1", thing: "t-li", rung: "do", narrowedBy: 1, groupRungs: ["posts": "ask"],
					limits: [AccessLimit(rung: "tell", maxPerDay: 3)]),
			],
			floors: [])
	}

	@Test("lists every thing A to Z and the tools of one, with the group's rung where there is one")
	func toolsTab() async {
		let store = AccessPageStore(remote: FakeAccessRemote(snapshot: toolsSnapshot()))
		await store.load()
		#expect(store.allThings.map(\.name) == ["LinkedIn", "Slack"])
		let linkedin = store.allThings[0]
		let tools = store.tools(of: linkedin)
		#expect(tools.map(\.plainName) == ["Get profile", "Publish post"])
		#expect(store.rung(of: tools[0], in: linkedin) == .do)
		#expect(store.rung(of: tools[1], in: linkedin) == .ask)
		#expect(tools[1].tagValue?.label == "Sends")
		#expect(store.grant(of: linkedin)?.limits.first?.line == "Do and tell · At most 3 a day")
	}

	@Test("a thing the agent has no grant on shows no rung")
	func noGrant() async {
		var snapshot = toolsSnapshot()
		snapshot.grants = []
		let store = AccessPageStore(remote: FakeAccessRemote(snapshot: snapshot))
		await store.load()
		let linkedin = store.allThings[0]
		#expect(store.grant(of: linkedin) == nil)
		#expect(store.rung(of: linkedin.tools[0], in: linkedin) == nil)
	}

	@Test("a snapshot from an older server, with no tools or limits, still decodes")
	func decodesWithoutTools() throws {
		let json = """
			{"canEdit":true,"agents":[{"id":"a1","name":"Alma"}],
			 "things":[{"id":"t","name":"Slack","only":["off"],"hasGroupLevels":false}],
			 "grants":[{"agent":"a1","thing":"t","rung":"off","narrowedBy":0}],"floors":[]}
			"""
		let snapshot = try JSONDecoder().decode(AccessPageSnapshot.self, from: Data(json.utf8))
		#expect(snapshot.things[0].tools.isEmpty)
		#expect(snapshot.grants[0].limits.isEmpty)
	}
}
