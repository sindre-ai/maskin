import Foundation
import Testing

@testable import MaskinCore

private final class FakeAccessRemote: AccessPageRemote, @unchecked Sendable {
	var snapshot: AccessPageSnapshot
	var failSet = false
	var failStop = false
	private(set) var stopped: [String?] = []
	private(set) var resumed: [String?] = []
	var protectionRows: [AccessProtection] = []
	var failProtection = false
	private(set) var protectionCalls: [(String, Bool)] = []
	private(set) var turnedAllOn = 0
	var failApprove = false
	private(set) var approved: [String] = []
	private(set) var trusted: [String] = []
	private(set) var flagged: [String] = []
	private(set) var lifted: [String] = []
	private(set) var saved: [(thing: String, agent: String, rung: AccessRung)] = []
	var sheet = WhoMaySheetData(canEdit: true, agents: [], capabilities: [])
	private(set) var savedRules: [WhoMayRuleDraft] = []
	private(set) var removedRules: [String] = []

	var heldRows: [HeldAction] = []
	var failHeldTap = false
	private(set) var cancelledHeld: [String] = []
	private(set) var markedWrong: [String] = []

	init(snapshot: AccessPageSnapshot) { self.snapshot = snapshot }

	func heldActions() async throws -> [HeldAction] { heldRows }

	func cancelHeldAction(id: String) async throws {
		if failHeldTap { throw AccessPageError("Couldn't save that. Nothing changed.") }
		cancelledHeld.append(id)
		heldRows.removeAll { $0.id == id }
	}

	func markHeldActionWrong(id: String) async throws {
		if failHeldTap { throw AccessPageError("Couldn't save that. Nothing changed.") }
		markedWrong.append(id)
	}

	func page() async throws -> AccessPageSnapshot { snapshot }

	func whoMay(thing: String) async throws -> WhoMaySheetData { sheet }

	func saveRule(_ draft: WhoMayRuleDraft) async throws {
		if failSet { throw AccessPageError("Couldn't save that. Nothing changed.") }
		savedRules.append(draft)
	}

	func removeRule(id: String) async throws { removedRules.append(id) }
	func protections() async throws -> [AccessProtection] { protectionRows }

	func setProtection(_ protection: String, on: Bool) async throws {
		if failProtection { throw AccessPageError("Couldn't save that. Nothing changed.") }
		protectionCalls.append((protection, on))
		protectionRows = protectionRows.map { row in
			guard row.protection == protection else { return row }
			var changed = row
			changed.mode = on ? "on" : "shadow"
			return changed
		}
	}

	func turnAllProtectionsOn() async throws {
		turnedAllOn += 1
		protectionRows = protectionRows.map { row in
			var changed = row
			changed.mode = "on"
			return changed
		}
	}

	func stop(agent: String?) async throws {
		if failStop { throw AccessPageError("Couldn't save that. Nothing changed.") }
		stopped.append(agent)
		snapshot.stops.append(AccessStop(agent: agent, by: "Sam", at: "2026-12-24T08:00:00.000Z"))
	}

	func resume(agent: String?) async throws {
		resumed.append(agent)
		snapshot.stops.removeAll { $0.agent == agent }
	}

	func approveToolChanges(thing: String) async throws {
		if failApprove { throw AccessPageError("Couldn't save that. Nothing changed.") }
		approved.append(thing)
		snapshot.things = snapshot.things.map { t in
			guard t.id == thing else { return t }
			var cleared = t
			cleared.changedTools = []
			return cleared
		}
	}

	func trustToolServer(thing: String) async throws {
		if failApprove { throw AccessPageError("Couldn't save that. Nothing changed.") }
		trusted.append(thing)
		snapshot.things = snapshot.things.map { t in
			guard t.id == thing else { return t }
			var next = t
			next.trust = AccessTrust(state: "trusted", label: "Trusted", trustedBy: "Sam")
			return next
		}
	}

	func flagToolServer(thing: String) async throws {
		flagged.append(thing)
		snapshot.things = snapshot.things.map { t in
			guard t.id == thing else { return t }
			var next = t
			next.trust = AccessTrust(state: "flagged", label: "Flagged", trustedBy: "Sam")
			return next
		}
	}

	func liftToolFlag(thing: String) async throws {
		lifted.append(thing)
		snapshot.things = snapshot.things.map { t in
			guard t.id == thing else { return t }
			var next = t
			next.trust = AccessTrust(state: "changed", label: "Changed", trustedBy: "Sam")
			return next
		}
	}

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

	@Test("a rule's line says which action types it covers, in the web page's words")
	func limitLineNamesActionTypes() {
		let limit = AccessLimit(rung: "tell", maxPerDay: 3, actionTypes: ["create", "update"])
		#expect(limit.line.hasSuffix("At most 3 a day · Only Create, Update"))
		#expect(!AccessLimit(rung: "tell").line.contains("Only"))
	}

	@Test("only the four tool rungs map to an integration level")
	func levels() {
		#expect(AccessRung.off.integrationAccess == "none")
		#expect(AccessRung.ask.integrationAccess == "draft")
		#expect(AccessRung.do.integrationAccess == "read_write")
		#expect(AccessRung.check.integrationAccess == nil)
	}

	@Test("opening the sheet reads the rules of that thing")
	func opensWhoMay() async {
		let remote = FakeAccessRemote(snapshot: sample())
		remote.sheet = WhoMaySheetData(
			canEdit: true, agents: [AccessAgent(id: "a1", name: "Alma")],
			capabilities: [
				WhoMayCapability(
					kind: "email", label: "Email", tiers: ["ask", "check_then_do", "do_and_tell"],
					scopes: .init(audience: true, initiator: true), editable: true,
					rules: [WhoMayRule(id: "r1", agentId: "a1", tier: "ask", sentence: "Alma asks a person first on Email.")])
			])
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.openWhoMay(store.rows[0])
		#expect(store.whoMayThing?.name == "Gmail")
		#expect(store.whoMay?.capabilities.first?.rules.first?.sentence == "Alma asks a person first on Email.")
	}

	@Test("a rule saved with the same scope replaces nothing else")
	func savesRuleInPlace() async {
		let remote = FakeAccessRemote(snapshot: sample())
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.openWhoMay(store.rows[0])
		let old = WhoMayRule(id: "r1", agentId: "a1", audience: "first_contact", tier: "ask", sentence: "")
		let saved = await store.saveRule(
			WhoMayRuleDraft(kind: "email", agentId: "a1", tier: "check_then_do", audience: "first_contact", replaces: old))
		#expect(saved)
		#expect(remote.savedRules.count == 1)
		#expect(remote.removedRules.isEmpty)
	}

	@Test("moving a rule's scope saves the new rule and removes the old one")
	func movesScope() async {
		let remote = FakeAccessRemote(snapshot: sample())
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.openWhoMay(store.rows[0])
		let old = WhoMayRule(id: "r1", agentId: "a1", audience: "first_contact", tier: "ask", sentence: "")
		_ = await store.saveRule(
			WhoMayRuleDraft(kind: "email", agentId: "a1", tier: "ask", audience: "public", replaces: old))
		#expect(remote.savedRules.count == 1)
		#expect(remote.removedRules == ["r1"])
	}

	@Test("a refused rule says so and saves nothing")
	func refusedRule() async {
		let remote = FakeAccessRemote(snapshot: sample())
		remote.failSet = true
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.openWhoMay(store.rows[0])
		let saved = await store.saveRule(WhoMayRuleDraft(kind: "email", tier: "ask"))
		#expect(!saved)
		#expect(remote.savedRules.isEmpty)
		#expect(store.whoMayError == "Couldn't save that. Nothing changed.")
	}

	@Test("a stop of one agent shows on that agent and can be resumed")
	func stopsOneAgent() async {
		let remote = FakeAccessRemote(snapshot: sample())
		let store = AccessPageStore(remote: remote)
		await store.load()
		let alma = store.agents[0]
		#expect(store.agentStop == nil)
		await store.stop(agent: alma)
		#expect(remote.stopped == ["a1"])
		#expect(store.agentStop?.who == "Sam")
		#expect(store.isStopped(alma))
		#expect(!store.isStopped(store.agents[1]))
		#expect(store.canResumeAgent)
		await store.resume(agent: alma)
		#expect(store.agentStop == nil)
		#expect(!store.isStopped(alma))
	}

	@Test("while the workspace is stopped every agent shows stopped and none can be resumed alone")
	func workspaceStop() async {
		let remote = FakeAccessRemote(snapshot: sample())
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.stop(agent: store.agents[0])
		await store.stop(agent: nil)
		#expect(store.workspaceStop != nil)
		#expect(store.agents.allSatisfy { store.isStopped($0) })
		#expect(!store.canResumeAgent)
		await store.resume(agent: nil)
		#expect(store.workspaceStop == nil)
		// The agent stopped on its own stays stopped.
		#expect(store.agentStop != nil)
		#expect(store.canResumeAgent)
	}

	@Test("a pause a person pressed has no reason, and one an agent made carries its reason")
	func pauseReason() throws {
		let person = try JSONDecoder().decode(
			AccessStop.self, from: Data(#"{"agent":"a1","by":"Sam","at":"2026-12-24T08:00:00.000Z"}"#.utf8))
		#expect(person.reason == nil)
		let automatic = try JSONDecoder().decode(
			AccessStop.self,
			from: Data(
				#"{"agent":"a1","by":null,"at":"2026-12-24T08:00:00.000Z","reason":"Paused after 14 sends"}"#
					.utf8))
		#expect(automatic.reason == "Paused after 14 sends")
		#expect(automatic.by == nil)
	}

	@Test("a refused stop says so and changes nothing")
	func stopRefused() async {
		let remote = FakeAccessRemote(snapshot: sample())
		remote.failStop = true
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.stop(agent: store.agents[0])
		#expect(store.actionError != nil)
		#expect(store.agentStop == nil)
	}

	@Test("a caller who cannot edit cannot resume")
	func readOnlyCannotResume() async {
		var snapshot = sample()
		snapshot.canEdit = false
		snapshot.stops = [AccessStop(agent: "a1", by: nil, at: "2026-12-24T08:00:00Z")]
		let store = AccessPageStore(remote: FakeAccessRemote(snapshot: snapshot))
		await store.load()
		#expect(store.agentStop?.who == "Someone")
		#expect(!store.canResumeAgent)
	}

	@Test("a server that sends no stops list means nothing is stopped")
	func decodesWithoutStops() throws {
		let json = """
			{"canEdit":true,"agents":[],"things":[],"grants":[],"floors":[]}
			"""
		let decoded = try JSONDecoder().decode(AccessPageSnapshot.self, from: Data(json.utf8))
		#expect(decoded.stops.isEmpty)
	}

	@Test("a stop time with or without fractional seconds reads as a date")
	func stopDate() {
		#expect(AccessStop(agent: nil, by: nil, at: "2026-12-24T08:00:00.123Z").date != nil)
		#expect(AccessStop(agent: nil, by: nil, at: "2026-12-24T08:00:00Z").date != nil)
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

	@Test("the switches load with their counts, and Stop is not one of them")
	func switchesLoad() async {
		let remote = FakeAccessRemote(snapshot: sample())
		remote.protectionRows = [
			AccessProtection(protection: "stopped", mode: "on"),
			AccessProtection(protection: "outside_content", mode: "shadow", wouldHaveStopped30Days: 7),
		]
		let store = AccessPageStore(remote: remote)
		await store.load()
		#expect(store.protections.map(\.protection) == ["outside_content"])
		#expect(store.protections.first?.wouldHaveStopped30Days == 7)
	}

	@Test("a caller who cannot edit never asks for the switches")
	func switchesNeedEdit() async {
		var snapshot = sample()
		snapshot.canEdit = false
		let remote = FakeAccessRemote(snapshot: snapshot)
		remote.protectionRows = [AccessProtection(protection: "handoff_cap", mode: "shadow")]
		let store = AccessPageStore(remote: remote)
		await store.load()
		#expect(store.protections.isEmpty)
	}

	@Test("a flip is saved once, and a refused flip puts the old state back")
	func flips() async {
		let remote = FakeAccessRemote(snapshot: sample())
		remote.protectionRows = [AccessProtection(protection: "handoff_cap", mode: "shadow")]
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.setProtection(store.protections[0], on: true)
		#expect(remote.protectionCalls.count == 1)
		#expect(store.protections[0].isOn)
		remote.failProtection = true
		await store.setProtection(store.protections[0], on: false)
		#expect(store.protections[0].isOn)
		#expect(store.actionError == "Couldn't save that. Nothing changed.")
	}

	@Test("a protection that is on from day one has no switch back")
	func lockedStaysOn() async {
		let remote = FakeAccessRemote(snapshot: sample())
		remote.protectionRows = [
			AccessProtection(protection: "person_only_changes", mode: "on", locked: true)
		]
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.setProtection(store.protections[0], on: false)
		#expect(remote.protectionCalls.isEmpty)
		#expect(store.protections[0].isOn)
	}

	@Test("Turn all on asks the server once")
	func turnAllOn() async {
		let remote = FakeAccessRemote(snapshot: sample())
		remote.protectionRows = [
			AccessProtection(protection: "handoff_cap", mode: "shadow"),
			AccessProtection(protection: "daily_cap", mode: "shadow"),
		]
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.turnAllProtectionsOn()
		#expect(remote.turnedAllOn == 1)
		#expect(store.protections.allSatisfy { $0.isOn })
	}
}

@MainActor
@Suite("Held actions on the access page")
struct HeldActionsTests {
	private let waiting = HeldAction(
		id: "w", kind: "slack_message", agentName: "Writer",
		statusLine: "Waiting, cancel until 14:20", canCancel: true)
	private let sent = HeldAction(
		id: "s", kind: "email", agentName: "Writer", statusLine: "Sent 14:20", canMarkWrong: true)

	private func loaded(_ rows: [HeldAction]) async -> (AccessPageStore, FakeAccessRemote) {
		let remote = FakeAccessRemote(snapshot: sample())
		remote.heldRows = rows
		let store = AccessPageStore(remote: remote)
		await store.load()
		return (store, remote)
	}

	@Test func keepsTheServersSentenceAndOrder() async {
		let (store, _) = await loaded([waiting, sent])
		#expect(store.heldActions.map(\.statusLine) == ["Waiting, cancel until 14:20", "Sent 14:20"])
		#expect(store.heldActions[0].title == "Writer: slack message")
	}

	@Test func cancelsOnlyWhileItWaits() async {
		let (store, remote) = await loaded([waiting, sent])
		await store.tap(.cancel, on: sent)
		#expect(remote.cancelledHeld.isEmpty)
		await store.tap(.cancel, on: waiting)
		#expect(remote.cancelledHeld == ["w"])
		#expect(store.heldActions.map(\.id) == ["s"])
	}

	@Test func marksWrongOnlyAfterItWent() async {
		let (store, remote) = await loaded([waiting, sent])
		await store.tap(.markWrong, on: waiting)
		#expect(remote.markedWrong.isEmpty)
		await store.tap(.markWrong, on: sent)
		#expect(remote.markedWrong == ["s"])
	}

	@Test func saysSoAndKeepsTheListWhenTheServerRefuses() async {
		let (store, remote) = await loaded([waiting])
		remote.failHeldTap = true
		await store.tap(.cancel, on: waiting)
		#expect(store.actionError == "Couldn't save that. Nothing changed.")
		#expect(store.heldActions.map(\.id) == ["w"])
	}

	@Test func decodesTheTapsFromTheApi() throws {
		let json = Data(
			"""
			{"held_sends":[{"id":"a","kind":"email","agent_name":null,
			"status_line":"Sent 14:20","actions":{"cancel":false,"mark_wrong":true}}]}
			""".utf8)
		let rows = try JSONDecoder().decode(HeldActionsResponse.self, from: json).heldSends
		#expect(rows.first?.canMarkWrong == true)
		#expect(rows.first?.canCancel == false)
		#expect(rows.first?.title == "An agent: email")
	}

	@Test("a snapshot with changed tools carries them, and an older one has none")
	func changedToolsDecode() throws {
		let json = """
			{"canEdit":true,"agents":[{"id":"a1","name":"Alma"}],
			 "things":[{"id":"t","name":"Books","only":["off"],"hasGroupLevels":false,
			 "changedTools":["get_report","delete_report"]},
			 {"id":"u","name":"Calendar","only":["off"],"hasGroupLevels":false}],
			 "grants":[],"floors":[]}
			"""
		let snapshot = try JSONDecoder().decode(AccessPageSnapshot.self, from: Data(json.utf8))
		#expect(snapshot.things[0].changedTools == ["get_report", "delete_report"])
		#expect(snapshot.things[1].changedTools.isEmpty)
	}

	@Test("approving the change clears the mark, asks the server once and changes no rung")
	func approvesTheChange() async {
		var snapshot = sample()
		snapshot.things[1].changedTools = ["delete_report", "get_report"]
		let remote = FakeAccessRemote(snapshot: snapshot)
		let store = AccessPageStore(remote: remote)
		await store.load()
		let gmail = store.allThings.first { $0.id == "t-gmail" }
		#expect(gmail.map { store.changedTools(of: $0) } == ["delete_report", "get_report"])
		let rungBefore = gmail.map { store.rung(of: $0) }
		await store.approveToolChanges(of: gmail!)
		#expect(remote.approved == ["t-gmail"])
		#expect(remote.saved.isEmpty)
		#expect(store.thing(id: "t-gmail")?.changedTools.isEmpty == true)
		#expect(store.thing(id: "t-gmail").map { store.rung(of: $0) } == rungBefore)
		#expect(store.actionError == nil)
	}

	@Test("when the server refuses, the mark stays and the error shows")
	func refusedApproval() async {
		var snapshot = sample()
		snapshot.things[1].changedTools = ["delete_report"]
		let remote = FakeAccessRemote(snapshot: snapshot)
		remote.failApprove = true
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.approveToolChanges(of: store.allThings.first { $0.id == "t-gmail" }!)
		#expect(store.thing(id: "t-gmail")?.changedTools == ["delete_report"])
		#expect(store.actionError == "Couldn't save that. Nothing changed.")
	}

	@Test("a tool server carries what a person decided about it, and anything else has none")
	func trustDecodes() throws {
		let json = """
			{"canEdit":true,"agents":[{"id":"a1","name":"Alma"}],
			 "things":[{"id":"t","name":"Books","only":["off"],"hasGroupLevels":false,
			 "trust":{"state":"unknown","label":"Not trusted yet","trustedBy":null,"trustedAt":null,
			 "newTools":[],"flaggedTools":[],"declared":true,"unpinned":true}},
			 {"id":"u","name":"Calendar","only":["off"],"hasGroupLevels":false}],
			 "grants":[],"floors":[]}
			"""
		let snapshot = try JSONDecoder().decode(AccessPageSnapshot.self, from: Data(json.utf8))
		#expect(snapshot.things[0].trust?.label == "Not trusted yet")
		#expect(snapshot.things[0].trust?.unpinned == true)
		#expect(snapshot.things[1].trust == nil)
	}

	@Test("trusting, flagging and lifting a flag each ask the server once and reload the page")
	func trustActions() async {
		var snapshot = sample()
		snapshot.things[1].trust = AccessTrust(state: "unknown", label: "Not trusted yet")
		let remote = FakeAccessRemote(snapshot: snapshot)
		let store = AccessPageStore(remote: remote)
		await store.load()
		let gmail = store.allThings.first { $0.id == "t-gmail" }!
		await store.trustToolServer(of: gmail)
		#expect(remote.trusted == ["t-gmail"])
		#expect(store.thing(id: "t-gmail")?.trust?.state == "trusted")
		await store.flagToolServer(of: gmail)
		#expect(remote.flagged == ["t-gmail"])
		#expect(store.thing(id: "t-gmail")?.trust?.state == "flagged")
		await store.liftToolFlag(of: gmail)
		#expect(remote.lifted == ["t-gmail"])
		#expect(store.thing(id: "t-gmail")?.trust?.state == "changed")
		#expect(store.actionError == nil)
	}

	@Test("when the server refuses to trust it, the state stays and the error shows")
	func refusedTrust() async {
		var snapshot = sample()
		snapshot.things[1].trust = AccessTrust(state: "unknown", label: "Not trusted yet")
		let remote = FakeAccessRemote(snapshot: snapshot)
		remote.failApprove = true
		let store = AccessPageStore(remote: remote)
		await store.load()
		await store.trustToolServer(of: store.allThings.first { $0.id == "t-gmail" }!)
		#expect(store.thing(id: "t-gmail")?.trust?.state == "unknown")
		#expect(store.actionError == "Couldn't save that. Nothing changed.")
	}

	@Test("a changed tool's name is read aloud like any tool's")
	func changedNamesRead() {
		#expect(AccessTool.plainName(of: "mcp__books__delete_report") == "Delete report")
	}
}
