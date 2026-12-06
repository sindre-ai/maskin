import Foundation
import Testing

@testable import MaskinCore

private final class FakeGateRecords: GateRecordRemote, @unchecked Sendable {
	var chain = GateWhyChain(entityId: "obj", decisions: [])
	var pages: [Bool: [GateRecordPage]] = [:]
	var replayResult: GateReplayResult = .inputsNotRecorded(message: "Inputs not recorded.")
	var fail = false
	private(set) var listCalls: [(nobodyWatching: Bool, cursor: Int?)] = []
	private(set) var replayCalls: [Int] = []

	func list(nobodyWatching: Bool, cursor: Int?) async throws -> GateRecordPage {
		listCalls.append((nobodyWatching, cursor))
		if fail { throw GateRecordsError("Couldn't reach the server. Check your connection.") }
		let pages = pages[nobodyWatching] ?? []
		return cursor == nil ? (pages.first ?? GateRecordPage(items: [], nextCursor: nil)) : (pages.last ?? GateRecordPage(items: [], nextCursor: nil))
	}

	func why(entityId: String) async throws -> GateWhyChain {
		if fail { throw GateRecordsError("Couldn't load the record.") }
		return chain
	}

	func replay(eventId: Int) async throws -> GateReplayResult {
		replayCalls.append(eventId)
		return replayResult
	}
}

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
	try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private let decisionJSON = """
	{"eventId":7,"at":"2026-12-06T21:00:00.000Z","outcome":"ask",
	 "wording":{"cause":"Price is a fixed rule that always needs a person.","changedBy":"No setting changes it.","text":"Held for a person."},
	 "rehearsed":false,"initiator":"routine","nobodyWatching":true,
	 "agent":{"recorded":true,"value":{"id":"a1","name":"Sales"}},
	 "startedBy":{"recorded":false},
	 "session":{"recorded":false},
	 "model":{"recorded":true,"value":{"provider":"anthropic","model":"sonnet"}},
	 "rule":{"recorded":true,"value":{"rule":"floor","rowId":null,"tier":null,"floorId":"price"}},
	 "check":{"recorded":false},
	 "decidedBy":{"recorded":false},
	 "shadow":{"recorded":true,"value":"pass"},
	 "outcomes":[],"result":{"recorded":false},"rowChanges":[],"replayable":true,"corrects":null}
	"""

@MainActor
@Suite("Why page")
struct WhyStoreTests {
	@Test("a decision decodes, and a link the records do not hold reads Not recorded")
	func decodes() throws {
		let decision = try decode(GateDecision.self, decisionJSON)
		#expect(decision.outcome == .ask)
		#expect(decision.initiator == .routine)
		let rows = WhyWording.chainRows(decision)
		func value(_ label: String) -> String? { rows.first { $0.label == label }?.value }
		#expect(value("Agent") == "Sales")
		#expect(value("Rule") == "A fixed rule: Price")
		#expect(value("Checks") == WhyWording.notRecorded)
		#expect(value("Who decided") == WhyWording.notRecorded)
		#expect(value("Result") == WhyWording.notRecorded)
		#expect(value("Session") == WhyWording.notRecorded)
		#expect(rows.allSatisfy { !$0.value.isEmpty })
	}

	@Test("an initiator the app does not know is unknown, never a person")
	func unknownInitiator() throws {
		let initiator = try decode(GateInitiator.self, "\"somebody\"")
		#expect(initiator == .unknown)
		#expect(initiator.isNobodyWatching)
		#expect(WhyWording.initiator(.unknown) == "Unknown (not a person)")
		#expect(!GateInitiator.person.isNobodyWatching)
	}

	@Test("an item with no decisions is not recorded, not an empty page")
	func notRecorded() async {
		let remote = FakeGateRecords()
		let store = WhyStore(entityId: "obj", remote: remote)
		await store.load()
		#expect(store.phase == .loaded)
		#expect(store.isNotRecorded)
	}

	@Test("a failed load says so and keeps no stale page")
	func failed() async {
		let remote = FakeGateRecords()
		remote.fail = true
		let store = WhyStore(entityId: "obj", remote: remote)
		await store.load()
		#expect(store.phase == .failed("Couldn't load the record."))
		#expect(!store.isNotRecorded)
	}

	@Test("Replay shows then and now, one row per control, and reads only")
	func replay() async throws {
		let remote = FakeGateRecords()
		remote.replayResult = try decode(
			GateReplayResult.self,
			"""
			{"status":"ok","thenOutcome":"allow","nowOutcome":"ask","changed":true,
			 "summary":"Then it went ahead. Today it asked a person.",
			 "thenWording":"Allowed.","nowWording":"Held for a person.",
			 "rows":[{"control":"row","before":"Do and tell","now":"Ask","differs":true,"note":null},
			         {"control":"initiator","before":"routine","now":"routine","differs":false,"note":null}]}
			""")
		let store = WhyStore(entityId: "obj", remote: remote)
		await store.replay(eventId: 7)
		guard case .loaded(.ok(_, _, let changed, _, let rows))? = store.replays[7] else {
			Issue.record("expected a loaded replay")
			return
		}
		#expect(changed)
		#expect(rows.count == 2)
		#expect(rows[0].differs)
		#expect(WhyWording.replayValue(.initiator, "routine") == "A routine")
		#expect(remote.replayCalls == [7])
		store.hideReplay(eventId: 7)
		#expect(store.replays[7] == nil)
	}

	@Test("a record with no stored inputs says Inputs not recorded")
	func inputsNotRecorded() throws {
		let result = try decode(
			GateReplayResult.self,
			"{\"status\":\"inputs_not_recorded\",\"message\":\"Inputs not recorded: this decision was made before the inputs were stored.\"}"
		)
		#expect(result == .inputsNotRecorded(message: "Inputs not recorded: this decision was made before the inputs were stored."))
	}

	@Test("the Nobody watching filter asks the server for routine, agent and unknown runs")
	func nobodyWatching() async throws {
		let item = try decode(
			GateRecordItem.self,
			"{\"eventId\":9,\"at\":null,\"entityType\":\"object\",\"entityId\":\"o\",\"agentId\":null,\"kind\":null,\"outcome\":null,\"initiator\":\"unknown\",\"nobodyWatching\":true,\"rehearsed\":false}"
		)
		let remote = FakeGateRecords()
		remote.pages[true] = [GateRecordPage(items: [item], nextCursor: nil)]
		let store = WhyListStore(remote: remote)
		await store.load()
		#expect(store.items.isEmpty)
		await store.setNobodyWatching(true)
		#expect(store.nobodyWatching)
		#expect(store.items.map(\.eventId) == [9])
		#expect(remote.listCalls.last?.nobodyWatching == true)
		#expect(store.agentName(item) == WhyWording.notRecorded)
	}

	@Test("Load more follows the cursor and appends")
	func loadMore() async throws {
		func item(_ id: Int) throws -> GateRecordItem {
			try decode(
				GateRecordItem.self,
				"{\"eventId\":\(id),\"at\":null,\"entityType\":\"object\",\"entityId\":\"o\",\"agentId\":null,\"kind\":null,\"outcome\":\"allow\",\"initiator\":\"person\",\"nobodyWatching\":false,\"rehearsed\":false}"
			)
		}
		let remote = FakeGateRecords()
		remote.pages[false] = [
			GateRecordPage(items: [try item(5)], nextCursor: 5),
			GateRecordPage(items: [try item(3)], nextCursor: nil),
		]
		let store = WhyListStore(remote: remote)
		await store.load()
		#expect(store.hasMore)
		await store.loadMore()
		#expect(store.items.map(\.eventId) == [5, 3])
		#expect(!store.hasMore)
		#expect(remote.listCalls.last?.cursor == 5)
	}
}
