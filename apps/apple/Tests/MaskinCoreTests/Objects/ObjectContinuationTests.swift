import Foundation
import HTTPTypes
import MaskinAPI
import OpenAPIRuntime
import Testing

@testable import MaskinCore

@Suite("Runs today and last stop reason")
struct ObjectContinuationTests {
	@Test("says how often it ran today and why it last stopped, in the web app's words")
	func line() {
		let blocked = ObjectContinuation(sessionsToday: 3, lastStopReason: "blocked_on_person", lastStopDetail: "Sebastian")
		#expect(blocked.line == "Ran 3 times today. Last stopped: waiting on Sebastian.")
		let capped = ObjectContinuation(sessionsToday: 1, lastStopReason: "cap_cost")
		#expect(capped.line == "Ran 1 time today. Last stopped: reached the daily cost limit.")
	}

	@Test("drops the part it has nothing for")
	func parts() {
		#expect(ObjectContinuation(sessionsToday: 3).line == "Ran 3 times today.")
		#expect(ObjectContinuation(sessionsToday: 0, lastStopReason: "nothing_changed").line == "Last stopped: the last runs changed nothing.")
		#expect(ObjectContinuation(sessionsToday: 0, lastStopReason: "not_applicable").line == nil)
		#expect(ObjectContinuation(sessionsToday: 0).line == nil)
	}

	@Test("a wait without a reason, and a stop without a name, still read")
	func fallbacks() {
		#expect(ObjectContinuation.stopPhrase("waiting_with_reason", detail: nil) == "waiting")
		#expect(ObjectContinuation.stopPhrase("waiting_with_reason", detail: "a price") == "waiting for a price")
		#expect(ObjectContinuation.stopPhrase("blocked_on_person", detail: nil) == "waiting on a person")
		#expect(ObjectContinuation.stopPhrase("blocked_on_object", detail: nil) == "waiting on another item")
	}

	@Test("reads the continuation from the object, and nothing when it has none")
	func parse() {
		let body = Data(
			#"{"id":"x","continuation":{"sessions_today":2,"cost_today_usd":0.4,"last_stop_reason":"paused","last_stop_detail":null,"last_decision_at":null}}"#
				.utf8)
		#expect(
			APIObjectsRemote.continuationResult(status: 200, body: body)
				== ObjectContinuation(sessionsToday: 2, lastStopReason: "paused"))
		#expect(APIObjectsRemote.continuationResult(status: 200, body: Data(#"{"id":"x","continuation":null}"#.utf8)) == nil)
		#expect(APIObjectsRemote.continuationResult(status: 200, body: Data(#"{"id":"x"}"#.utf8)) == nil)
		#expect(APIObjectsRemote.continuationResult(status: 500, body: body) == nil)
		#expect(APIObjectsRemote.continuationResult(status: 200, body: Data("nope".utf8)) == nil)
	}

	@Test("asks for the object with the person's credentials")
	func request() async throws {
		let creds: MaskinCredentialsProvider = {
			MaskinCredentials(apiKey: "ank_x", workspaceId: "7d1f0c52-0e0a-4f43-9c1e-aaaaaaaaaaaa")
		}
		let api = APIObjectsRemote(
			client: Client(serverURL: URL(string: "http://localhost:3000")!, transport: NoTransport()), credentials: creds,
			baseURL: URL(string: "http://localhost:3000")!, clientSource: "ios")
		let transport = try #require(api.rawTransportForTesting)
		let request = await api.makeContinuationRequest(objectId: "obj-1", transport: transport)
		#expect(request.url?.path == "/api/objects/obj-1")
		#expect(request.httpMethod == "GET")
		#expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer ank_x")
		#expect(request.value(forHTTPHeaderField: "X-Workspace-Id") == "7d1f0c52-0e0a-4f43-9c1e-aaaaaaaaaaaa")
	}

	@MainActor
	@Test("only a task or a bet shows it")
	func which() {
		#expect(ObjectDetailStore.showsContinuation(WorkObject(id: "1", type: "bet", status: "active")))
		#expect(ObjectDetailStore.showsContinuation(WorkObject(id: "1", type: "task", status: "todo")))
		#expect(!ObjectDetailStore.showsContinuation(WorkObject(id: "1", type: "insight", status: "new")))
	}
}

private struct NoTransport: ClientTransport {
	func send(
		_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String
	) async throws -> (HTTPResponse, HTTPBody?) {
		(HTTPResponse(status: .notFound), nil)
	}
}
