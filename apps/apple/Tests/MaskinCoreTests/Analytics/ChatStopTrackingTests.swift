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

@Suite("Chat stop tracking")
struct ChatStopTrackingTests {
	@MainActor
	@Test("a Stop click carries the run, how long it ran and whether the new card showed")
	func stopClicked() {
		let sink = RecordingSink()
		let analytics = Analytics()
		analytics.configure(sink: sink, storage: InMemoryAnalyticsStorage())
		analytics.sessionChanged(actorId: "actor-1", workspaceId: "ws-1")
		analytics.setConsent(true)
		sink.events.removeAll()

		analytics.chatStopClicked(sessionID: "s-1", secondsRunning: 42, activityCard: true)
		analytics.chatStopClicked(sessionID: "s-2", secondsRunning: nil, activityCard: false)

		#expect(sink.events.map(\.name) == ["chat_stop_clicked", "chat_stop_clicked"])
		let on = sink.events[0].properties
		#expect(on["session_id"] == "s-1")
		#expect(on["entity_type"] == "session")
		#expect(on["seconds_running"] == 42)
		#expect(on["chat_activity_card"] == true)
		#expect(on["feature_area"] == "chats")
		#expect(on["surface"] == "iphone")
		let off = sink.events[1].properties
		#expect(off["chat_activity_card"] == false)
		#expect(off["seconds_running"] == nil)
	}
}
