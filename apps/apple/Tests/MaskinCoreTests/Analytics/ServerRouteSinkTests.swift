import Foundation
import MaskinAPI
import Testing

@testable import MaskinCore

private let day = Date(timeIntervalSince1970: 1_800_000_000)  // 2027-01-15 UTC

@MainActor
@Suite("Analytics: the server route")
struct ServerRouteSinkTests {
	// MARK: What reaches the queue

	@Test("the server stamps the base fields, so none of them is queued as a property")
	func baseFieldsStayOff() {
		let rig = AnalyticsRig()
		rig.analytics.track("object_viewed", ["entity_id": "o-1", "entity_type": "object", "object_type": "bet"])
		let event = rig.queued.last
		#expect(event?.name == "object_viewed")
		#expect(event?.properties == ["entity_id": "o-1", "entity_type": "object", "object_type": "bet"])
		#expect(event?.workspaceId == "ws-1")
		#expect(event?.actorId == "actor-1")
	}

	@Test("an event the server does not allow is dropped on the phone, the rest still go")
	func unknownEventDropped() {
		let rig = AnalyticsRig()
		let before = rig.queued.count
		rig.analytics.track("made_up_event")
		#expect(rig.queued.count == before)
		rig.analytics.track("object_viewed", ["entity_id": "o-1", "colour": "red"])
		#expect(rig.queued.last?.properties == ["entity_id": "o-1"])
	}

	@Test("nothing is queued before the person agrees, and agreeing queues the waiting events")
	func consentGates() {
		let rig = AnalyticsRig(consent: nil)
		rig.analytics.appOpened()
		rig.analytics.track("object_viewed", ["entity_id": "o-1"])
		#expect(rig.queued.isEmpty)
		rig.analytics.setConsent(true)
		#expect(rig.queued.map(\.name) == ["app_installed", "first_sign_in", "app_opened", "app_active"])
	}

	@Test("taking consent back forgets what was not sent")
	func consentTakenBack() {
		let rig = AnalyticsRig()
		#expect(!rig.queued.isEmpty)
		rig.analytics.setConsent(false)
		#expect(rig.queued.isEmpty)
		#expect(rig.storage.value(for: ServerRouteSink.queueKey) == nil)
		rig.analytics.track("object_viewed", ["entity_id": "o-1"])
		#expect(rig.queued.isEmpty)
	}

	@Test("signing out forgets what was not sent, and the next person starts clean")
	func signOut() {
		let rig = AnalyticsRig()
		rig.analytics.sessionChanged(actorId: nil, workspaceId: nil)
		#expect(rig.queued.isEmpty)
		#expect(rig.storage.value(for: ServerRouteSink.queueKey) == nil)
		rig.analytics.sessionChanged(actorId: "actor-2", workspaceId: "ws-2")
		#expect(rig.queued.contains { $0.actorId == "actor-2" })
		#expect(rig.queued.allSatisfy { $0.actorId == "actor-2" })
	}

	@Test("another person signing in does not send the first person's events under their key")
	func otherPersonDropped() async {
		let rig = AnalyticsRig()
		rig.analytics.track("object_viewed", ["entity_id": "o-1"])
		rig.analytics.sessionChanged(actorId: "actor-2", workspaceId: "ws-1")
		await rig.flush()
		#expect(rig.transport.sent.allSatisfy { $0.actorId == "actor-2" })
	}

	// MARK: A workspace that does not share usage

	@Test("a workspace with usage sharing off sends nothing, and what waited for it is forgotten")
	func workspaceOff() {
		let rig = AnalyticsRig()
		#expect(!rig.queued.isEmpty)
		rig.analytics.workspacesLoaded([WorkspaceSummary(id: "ws-1", name: "A", role: "owner", memberCount: 1, shareUsage: false)])
		#expect(rig.queued.isEmpty)
		#expect(!rig.analytics.isActive)
		rig.analytics.track("object_viewed")
		rig.analytics.appOpened()
		#expect(rig.queued.isEmpty)
	}

	@Test("only the selected workspace's setting counts, and it can come back on")
	func workspaceSetting() {
		let rig = AnalyticsRig()
		rig.analytics.workspacesLoaded([
			WorkspaceSummary(id: "ws-1", name: "A", role: "owner", memberCount: 1, shareUsage: true),
			WorkspaceSummary(id: "ws-2", name: "B", role: "owner", memberCount: 1, shareUsage: false),
		])
		#expect(rig.analytics.isActive)
		rig.analytics.sessionChanged(actorId: "actor-1", workspaceId: "ws-2")
		#expect(!rig.analytics.isActive)
		rig.analytics.workspacesLoaded([WorkspaceSummary(id: "ws-2", name: "B", role: "owner", memberCount: 1, shareUsage: true)])
		#expect(rig.analytics.isActive)
	}

	@Test("the wrapper tells the sink which workspaces stopped sharing")
	func discardIsPassedOn() {
		let sink = CapturingSink()
		let storage = InMemoryAnalyticsStorage()
		storage.set(AnalyticsConsent.granted.rawValue, for: Analytics.consentKey)
		let analytics = Analytics()
		analytics.configure(sink: sink, storage: storage)
		analytics.workspacesLoaded([
			WorkspaceSummary(id: "ws-1", name: "A", role: "owner", memberCount: 1, shareUsage: true),
			WorkspaceSummary(id: "ws-9", name: "Off", role: "owner", memberCount: 1, shareUsage: false),
		])
		#expect(sink.discarded == ["ws-9"])
	}

	@Test("a workspace with usage sharing off is not sent even if its events were queued first")
	func workspaceOffAtFlush() async {
		let rig = AnalyticsRig()
		rig.analytics.sessionChanged(actorId: "actor-1", workspaceId: "ws-9")
		rig.analytics.track("object_viewed", ["entity_id": "o-1"])
		rig.analytics.workspacesLoaded([WorkspaceSummary(id: "ws-9", name: "Off", role: "owner", memberCount: 1, shareUsage: false)])
		await rig.flush()
		#expect(rig.transport.sent.allSatisfy { $0.workspaceId != "ws-9" })
	}

	// MARK: The queue and the send

	@Test("a flush sends the queue as one batch for the workspace, and empties it")
	func flushSends() async {
		let rig = AnalyticsRig()
		rig.analytics.appOpened()
		await rig.flush()
		#expect(rig.transport.batches.count == 1)
		#expect(rig.transport.batches[0].workspaceId == "ws-1")
		#expect(rig.transport.names == ["app_installed", "first_sign_in", "app_opened", "app_active"])
		#expect(rig.queued.isEmpty)
		#expect(rig.storage.value(for: ServerRouteSink.queueKey) == nil)
	}

	@Test("a batch holds at most 50 events")
	func batchesOf50() async {
		let rig = AnalyticsRig()
		for index in 0..<58 { rig.analytics.track("object_viewed", ["entity_id": .string("o-\(index)")]) }
		await rig.flush()
		#expect(rig.transport.batches.map(\.events.count) == [50, 10])
	}

	@Test("a failed send keeps the events for the next try")
	func transientFailureKeeps() async {
		let rig = AnalyticsRig()
		let waiting = rig.queued.count
		rig.transport.fail(with: TransientFailure())
		await rig.flush()
		#expect(rig.queued.count == waiting)
		rig.transport.fail(with: nil)
		await rig.flush()
		#expect(rig.transport.sent.count == waiting)
		#expect(rig.queued.isEmpty)
	}

	@Test("a batch the server refuses is dropped, so it cannot block the ones behind it")
	func rejectedDrops() async {
		let rig = AnalyticsRig()
		rig.transport.fail(with: AnalyticsRejected())
		await rig.flush()
		#expect(rig.queued.isEmpty)
		#expect(rig.transport.sent.isEmpty)
	}

	@Test("unsent events survive a relaunch")
	func queuePersists() {
		let rig = AnalyticsRig(now: day)
		rig.analytics.track("object_viewed", ["entity_id": "o-1"])
		let relaunched = AnalyticsRig(storage: rig.storage, now: day, signedIn: false)
		#expect(relaunched.queued == rig.queued)
		#expect(relaunched.queued.last?.occurredAt == day)
	}

	@Test("events older than six days are dropped, the server refuses a week")
	func staleDropped() async {
		let rig = AnalyticsRig(now: day)
		let later = AnalyticsRig(storage: rig.storage, now: day.addingTimeInterval(7 * 86_400), signedIn: false)
		later.analytics.sessionChanged(actorId: "actor-1", workspaceId: "ws-1")
		await later.flush()
		#expect(later.transport.sent.isEmpty)
		#expect(later.queued.isEmpty)
	}

	@Test("the queue holds at most 200 events, oldest first out")
	func queueCap() {
		let rig = AnalyticsRig()
		for index in 0..<230 { rig.analytics.track("object_viewed", ["entity_id": .string("o-\(index)")]) }
		#expect(rig.queued.count == 200)
		#expect(rig.queued.last?.properties["entity_id"] == "o-229")
	}

	@Test("a phone that took consent back does not send what was left from before")
	func consentBackDoesNotFlush() async {
		let rig = AnalyticsRig()
		rig.analytics.setConsent(false)
		await rig.flush()
		#expect(rig.transport.sent.isEmpty)
	}

	// MARK: Every event the phone's code sends reaches the queue with its properties

	@Test("every event the app sends today passes the allowlist with all its properties")
	func appEventsPass() {
		let rig = AnalyticsRig()
		let analytics = rig.analytics
		analytics.appOpened()
		analytics.screen("For you", area: .forYou)
		analytics.foryouCardShown(cardKind: "decision", cardId: "c-1")
		analytics.track("foryou_card_action", ["card_kind": "thread", "card_id": "c-1", "action_id": "dismiss"])
		analytics.chatSessionStarted(conversationId: "chat-1", participants: [], entryPoint: "person_message_row")
		analytics.objectCreated(id: "o-1", type: "task")
		analytics.objectUpdated(id: "o-1", mutationType: "field")
		analytics.track("object_viewed", ["entity_id": "o-1", "entity_type": "object", "object_type": "task"])
		analytics.track("push_permission_granted")
		analytics.track("push_permission_denied")
		analytics.pushNotificationOpened(notificationId: "n-1", type: "needs_input")
		analytics.chatOpenedFromList(
			.init(source: .search, section: .search, position: 30, marker: .unread, filter: nil, groupBy: nil))
		analytics.chatRowAction(.done, via: .swipe)
		analytics.chatListSearchUsed(resultCount: 25, operators: [.agent, .from])
		analytics.chatStopClicked(sessionID: "s-1", secondsRunning: 12, activityCard: true)
		analytics.callerIDStatus(.enabled, loadedCount: 250)
		let byName = Dictionary(grouping: rig.queued, by: \.name)
		#expect(byName["object_updated"]?.first?.properties.count == 4)
		#expect(byName["chat_session_started"]?.first?.properties.count == 5)
		#expect(byName["screen_viewed"]?.first?.properties.count == 2)
		#expect(byName["push_notification_opened"]?.first?.properties.count == 2)
		#expect(byName["chat_opened_from_list"]?.first?.properties.count == 4)
		#expect(byName["chat_row_action"]?.first?.properties.count == 2)
		#expect(byName["chat_list_search_used"]?.first?.properties.count == 2)
		#expect(byName["chat_list_search_used"]?.first?.properties["operators"] == "agent,from")
		#expect(byName["chat_stop_clicked"]?.first?.properties.count == 5)
		#expect(byName["chat_stop_clicked"]?.first?.properties["chat_activity_card"] == true)
		#expect(byName["caller_id_status"]?.first?.properties.count == 2)
		for name in ["push_permission_granted", "push_permission_denied"] {
			#expect(byName[name]?.count == 1)
		}
	}

	// MARK: The request

	@Test("the request goes to the client route with the workspace, the key and the action times")
	func requestShape() async throws {
		let transport = APIAnalyticsTransport(
			baseURL: URL(string: "https://example.test")!, clientSource: "ios",
			credentials: { MaskinCredentials(apiKey: "key-1", workspaceId: nil) })
		let event = AnalyticsEvent(
			name: "object_created", properties: ["entity_id": "o-1", "entity_type": "object", "ok": true, "n": 2],
			occurredAt: day, workspaceId: "ws-1", actorId: "actor-1")
		let request = try await transport.makeRequest([event], workspaceId: "ws-1")
		#expect(request.url?.absoluteString == "https://example.test/api/telemetry/client")
		#expect(request.httpMethod == "POST")
		#expect(request.value(forHTTPHeaderField: "X-Workspace-Id") == "ws-1")
		#expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer key-1")
		let body = try #require(request.httpBody)
		let json = try #require(try JSONSerialization.jsonObject(with: body) as? [String: [[String: Any]]])
		let sent = try #require(json["events"]?.first)
		#expect(sent["name"] as? String == "object_created")
		#expect(sent["occurred_at"] as? String == "2027-01-15T08:00:00Z")
		let properties = try #require(sent["properties"] as? [String: Any])
		#expect(properties["entity_id"] as? String == "o-1")
		#expect(properties["ok"] as? Bool == true)
		#expect(properties["n"] as? Int == 2)
		// The ids of the queue and the person stay on the phone: the server reads them from the key.
		#expect(sent["id"] == nil)
		#expect(sent["actorId"] == nil)
	}

	@Test("a list saved by an older build reads as sharing")
	func oldWorkspaceListDecodes() throws {
		let json = #"[{"id":"w","name":"N","role":"owner","memberCount":2}]"#
		let list = try JSONDecoder().decode([WorkspaceSummary].self, from: Data(json.utf8))
		#expect(list.first?.shareUsage == true)
		#expect(list.first?.anonymize == false)
	}
}
