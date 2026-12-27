import Foundation
import Testing

@testable import MaskinCore

@Suite("Agent tags")
@MainActor
struct AgentTagsTests {
	private func profile(tags: [String]?) -> AgentProfile {
		var p = agentProfile()
		p.tags = tags
		return p
	}

	private func make(tags: [String]? = ["Growth"]) async -> (AgentDetailStore, FakeAgentDetailAPI) {
		let api = FakeAgentDetailAPI(profile(tags: tags))
		let store = AgentDetailStore(agentID: "forge", api: api, events: nil)
		await store.refresh()
		return (store, api)
	}

	@Test("a tag keeps its case, is trimmed and cut at 40 characters")
	func rules() {
		#expect(AgentTagRules.adding("  Tech Team ", to: ["Growth"]) == .success(["Growth", "Tech Team"]))
		let long = String(repeating: "a", count: 60)
		#expect(AgentTagRules.adding(long, to: []) == .success([String(repeating: "a", count: 40)]))
	}

	@Test("a duplicate in any case, a blank and an eleventh tag are refused")
	func refused() {
		#expect(AgentTagRules.adding("growth", to: ["Growth"]) == .failure(.duplicate))
		#expect(AgentTagRules.adding("   ", to: ["Growth"]) == .failure(.blank))
		let ten = (0..<10).map { "t\($0)" }
		#expect(AgentTagRules.adding("more", to: ten) == .failure(.tooMany))
		#expect(AgentTagRules.Failure.blank.message == nil)
		#expect(AgentTagRules.Failure.duplicate.message == "Already on this agent.")
		#expect(AgentTagRules.Failure.tooMany.message == "An agent can have up to 10 tags.")
		#expect(AgentTagRules.Failure.busy.message == AgentTagRules.busyMessage)
	}

	@Test("adding sends the whole list and shows the chip")
	func add() async {
		let (store, api) = await make()
		#expect(await store.addTag("Tech") == nil)
		#expect(await api.edits.map(\.tags) == [["Growth", "Tech"]])
		#expect(store.profile?.tags == ["Growth", "Tech"])
	}

	@Test("removing sends the list without it")
	func remove() async {
		let (store, api) = await make(tags: ["Growth", "Tech"])
		#expect(await store.removeTag("Growth"))
		#expect(await api.edits.map(\.tags) == [["Tech"]])
		#expect(store.profile?.tags == ["Tech"])
	}

	@Test("a refused add never reaches the server")
	func refusedAdd() async {
		let (store, api) = await make()
		#expect(await store.addTag("growth") == .duplicate)
		#expect(await api.edits.isEmpty)
	}

	@Test("a failed save puts the chip back and says so")
	func rollback() async {
		let (store, api) = await make(tags: ["Growth", "Tech"])
		await api.fail(next: "Couldn't save your changes.")
		#expect(await store.removeTag("Growth") == false)
		#expect(store.profile?.tags == ["Growth", "Tech"])
		#expect(store.notice == "Couldn't save your changes.")
	}

	@Test("tags that could not be read are never overwritten")
	func unknown() async {
		let (store, api) = await make(tags: nil)
		#expect(await store.addTag("Tech") == .blank)
		#expect(await api.edits.isEmpty)
	}

	@Test("a tag typed while another save runs is refused with a message, never dropped silently")
	func busy() async {
		let (store, api) = await make(tags: ["Growth", "Tech"])
		await api.setDelay(.milliseconds(300))
		let saving = Task { await store.removeTag("Tech") }
		#expect(await eventually { store.busy == .save })
		#expect(await store.addTag("Ops") == .busy)
		#expect(AgentTagRules.Failure.busy.message != nil)
		_ = await saving.value
		// Only the first save reached the server; the refused tag was kept by the screen, not sent.
		#expect(await api.edits.map(\.tags) == [["Growth"]])
	}
}
