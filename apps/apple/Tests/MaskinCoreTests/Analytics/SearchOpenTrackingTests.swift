import Foundation
import Testing

@testable import MaskinCore

@MainActor
private final class RecordingSink: AnalyticsSink {
	var events: [(name: String, properties: AnalyticsProperties)] = []
	func start() {}
	func identify(_ distinctId: String) {}
	func group(type: String, key: String) {}
	func capture(_ event: String, properties: AnalyticsProperties) { events.append((event, properties)) }
	func reset() {}
	func stop() {}
}

@Suite("Search open tracking")
struct SearchOpenTrackingTests {
	@MainActor
	@Test("an opened result carries kinds, counts and the row id, with surface iphone, and passes the allowlist")
	func opened() {
		let sink = RecordingSink()
		let analytics = Analytics()
		analytics.configure(sink: sink, storage: InMemoryAnalyticsStorage())
		analytics.sessionChanged(actorId: "actor-1", workspaceId: "ws-1")
		analytics.setConsent(true)
		sink.events.removeAll()

		analytics.searchResultOpened(
			entityId: "0b7e2c1a-1111-2222-3333-444455556666", entityType: "chat", resultGroup: "chats",
			position: 2, resultCount: 7, hasQuery: true)

		#expect(sink.events.map(\.name) == ["search_result_opened"])
		let props = sink.events[0].properties
		#expect(props["result_group"] == "chats")
		#expect(props["position"] == 2)
		#expect(props["result_count"] == 7)
		#expect(props["has_query"] == true)
		#expect(props["feature_area"] == "search")
		#expect(props["surface"] == "iphone")
		let cleaned = AnalyticsAllowlist.clean(event: "search_result_opened", properties: props)
		#expect(cleaned?["entity_id"] == "0b7e2c1a-1111-2222-3333-444455556666")
		#expect(cleaned?["position"] == 2)
		#expect(cleaned?["has_query"] == true)
	}

	@Test("the group names match the web's result_group values")
	func groupKeys() {
		#expect(SearchGroup.displayOrder.map(\.analyticsKey) == ["chats", "loops", "agents", "people", "objects", "automations", "files"])
	}
}
