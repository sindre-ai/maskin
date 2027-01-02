import Foundation
import HTTPTypes
import MaskinAPI
import OpenAPIRuntime
import Testing

@testable import MaskinCore

@Suite("Top of the item page: next step, done when, go-ahead")
struct ObjectJobStateTests {
	private let body = Data(
		#"""
		{"id":"t1","type":"task","title":"Ship it","status":"in_progress","metadata":{},
		 "next_step":{"id":"n","object_id":"t1","action":"Review the PR","owner_id":"dev","due_at":"2027-01-05T13:30:00.000Z",
		  "status":"blocked","blocked_on_object_id":null,"blocked_on_actor_id":"seb","blocked_on_decision_comment_id":null,
		  "blocked_reason":"needs a price","evidence":null,"wake_count":0,"created_by":null,"created_at":"2027-01-01T00:00:00.000Z",
		  "updated_at":"2027-01-01T00:00:00.000Z","closed_at":null},
		 "go_ahead":{"id":"g","object_id":"t1","granted_by":"seb","granted_by_name":"Sebastian","via":"chat","message_id":4,
		  "granted_at":"2027-01-02T10:00:00.000Z"},
		 "done_when":{"object_id":"t1","status":"approved","version":1,"approved_by":"seb","approved_by_name":"Sebastian",
		  "approved_at":"2027-01-02T10:00:00.000Z","true_count":2,"total":3,
		  "lines":[{"id":"a","position":0,"text":"A","checked_by":"code","needs_yes":false,"reading":null,"comparison":null,"state":"true","state_set_at":null},
		           {"id":"b","position":1,"text":"B","checked_by":"person","needs_yes":false,"reading":null,"comparison":null,"state":"true","state_set_at":null},
		           {"id":"c","position":2,"text":"C","checked_by":"person","needs_yes":false,"reading":null,"comparison":null,"state":"not_checked","state_set_at":null}]}}
		"""#.utf8)

	@Test("reads the next step, the list and the go-ahead off the object")
	func parse() throws {
		let object = try #require(APIObjectsRemote.workObject(fromJSON: body))
		let step = try #require(object.nextStep)
		#expect(step.action == "Review the PR")
		#expect(step.ownerId == "dev")
		#expect(step.isBlocked)
		#expect(step.blockedOnActorId == "seb")
		#expect(step.blockedOnObjectId == nil)
		#expect(!step.blockedOnDecision)
		#expect(step.blockedReason == "needs a price")
		#expect(step.dueAt != nil)
		#expect(object.doneWhen == ObjectDoneWhen(isApproved: true, trueCount: 2, total: 3, lineStates: [true, true, false]))
		#expect(object.goAhead?.grantedByName == "Sebastian")
		#expect(object.goAhead?.grantedAt != nil)
	}

	@Test("an object with none of them carries none, and a finished step is not shown")
	func absent() throws {
		let bare = Data(#"{"id":"t1","type":"task","status":"todo","next_step":null,"go_ahead":null,"done_when":null}"#.utf8)
		let object = try #require(APIObjectsRemote.workObject(fromJSON: bare))
		#expect(object.nextStep == nil && object.doneWhen == nil && object.goAhead == nil)
		let done = Data(
			#"{"id":"t1","type":"task","status":"todo","next_step":{"action":"Done already","status":"done","due_at":"2027-01-05T13:30:00.000Z"}}"#
				.utf8)
		#expect(APIObjectsRemote.workObject(fromJSON: done)?.nextStep == nil)
	}

	@Test("a decision card counts as something the step waits on")
	func decision() throws {
		let json = Data(
			#"{"id":"t1","type":"task","status":"todo","next_step":{"action":"Ask","status":"blocked","due_at":"2027-01-05T13:30:00.000Z","blocked_on_decision_comment_id":12}}"#
				.utf8)
		let step = try #require(APIObjectsRemote.workObject(fromJSON: json)?.nextStep)
		#expect(step.blockedOnDecision)
		#expect(ObjectJobCopy.blockedLine(step, waitingOn: nil) == "Blocked, waiting on a decision")
	}

	@Test("Done when reads as web does, before and after approval")
	func doneWhenTitle() {
		#expect(
			ObjectJobCopy.doneWhenTitle(ObjectDoneWhen(isApproved: true, trueCount: 3, total: 6))
				== "Done when: 3 of 6 true")
		#expect(
			ObjectJobCopy.doneWhenTitle(ObjectDoneWhen(isApproved: false, trueCount: 0, total: 6))
				== "Done when: waiting for your approval, 6 lines")
	}

	@Test("a blocked step names what it waits on, with web's fallbacks")
	func blocked() {
		let onItem = ObjectNextStep(action: "x", isBlocked: true, blockedOnObjectId: "o", blockedReason: "review")
		#expect(ObjectJobCopy.blockedLine(onItem, waitingOn: "Billing fix") == "Blocked, waiting on Billing fix: review")
		#expect(ObjectJobCopy.blockedLine(onItem, waitingOn: nil) == "Blocked, waiting on another item: review")
		let onPerson = ObjectNextStep(action: "x", isBlocked: true, blockedOnActorId: "p")
		#expect(ObjectJobCopy.blockedLine(onPerson, waitingOn: "Sebastian") == "Blocked, waiting on Sebastian")
		#expect(ObjectJobCopy.blockedLine(onPerson, waitingOn: nil) == "Blocked, waiting on an answer")
		#expect(ObjectJobCopy.blockedLine(ObjectNextStep(action: "x"), waitingOn: nil) == nil)
	}

	@Test("only an open step can be overdue, and the due line says so")
	func due() {
		let due = Date(timeIntervalSince1970: 1_767_619_800)  // 2026-01-05 14:30 in Copenhagen
		let open = ObjectNextStep(action: "x", dueAt: due)
		#expect(open.isOverdue(now: due.addingTimeInterval(60)))
		#expect(!open.isOverdue(now: due.addingTimeInterval(-60)))
		#expect(!ObjectNextStep(action: "x", dueAt: due, isBlocked: true).isOverdue(now: due.addingTimeInterval(60)))
		#expect(ObjectJobCopy.dueText(open, now: due.addingTimeInterval(-60)) == "Due Mon 5 Jan, 14:30")
		#expect(ObjectJobCopy.dueText(open, now: due.addingTimeInterval(60)) == "Overdue · Mon 5 Jan, 14:30")
		#expect(ObjectJobCopy.dueText(ObjectNextStep(action: "x"), now: due) == nil)
	}

	@Test("the Running chip shows seconds, then minutes, then hours")
	func running() {
		let start = Date(timeIntervalSince1970: 1_000)
		#expect(ObjectJobCopy.runningLabel(since: start, now: start.addingTimeInterval(12)) == "Running · 12s")
		#expect(ObjectJobCopy.runningLabel(since: start, now: start.addingTimeInterval(65)) == "Running · 1m")
		#expect(ObjectJobCopy.runningLabel(since: start, now: start.addingTimeInterval(3_900)) == "Running · 1h 5m")
		#expect(ObjectJobCopy.runningLabel(since: start, now: start.addingTimeInterval(-3)) == "Running · 0s")
		#expect(ObjectJobCopy.runningLabel(since: nil, now: start) == "Running")
	}

	@Test("Take back sends a DELETE on the go-ahead with the person's credentials")
	func takeBackRequest() async throws {
		let creds: MaskinCredentialsProvider = {
			MaskinCredentials(apiKey: "ank_x", workspaceId: "7d1f0c52-0e0a-4f43-9c1e-aaaaaaaaaaaa")
		}
		let api = APIObjectsRemote(
			client: Client(serverURL: URL(string: "http://localhost:3000")!, transport: NoTransport()), credentials: creds,
			baseURL: URL(string: "http://localhost:3000")!, clientSource: "ios")
		let transport = try #require(api.rawTransportForTesting)
		let request = await api.makeTakeBackGoAheadRequest(objectId: "obj-1", transport: transport)
		#expect(request.url?.path == "/api/objects/obj-1/go-ahead")
		#expect(request.httpMethod == "DELETE")
		#expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer ank_x")
		#expect(request.value(forHTTPHeaderField: "X-Workspace-Id") == "7d1f0c52-0e0a-4f43-9c1e-aaaaaaaaaaaa")
	}

	@Test("a 404 on Take back is fine, a refusal is said plainly")
	func takeBackResult() throws {
		try APIObjectsRemote.takeBackGoAheadResult(status: 200)
		try APIObjectsRemote.takeBackGoAheadResult(status: 404)
		#expect(throws: ObjectsError.self) { try APIObjectsRemote.takeBackGoAheadResult(status: 403) }
		#expect(throws: ObjectsError.self) { try APIObjectsRemote.takeBackGoAheadResult(status: 500) }
	}

	@MainActor
	@Test("taking the go-ahead back clears it at once and puts it back if the server refuses")
	func takeBackStore() async {
		var object = Fixtures.objects.first { $0.id == "t1" }!
		object.goAhead = ObjectGoAhead(grantedByName: "Sebastian")
		let remote = FakeObjectsRemote(objects: [object])
		remote.setGraph(Fixtures.graph(for: object))
		let store = ObjectDetailStore(
			objectId: "t1", remote: remote, directory: ObjectsDirectory(remote: remote, actors: Fixtures.actors),
			currentActorId: "me", preload: nil, defaults: UserDefaults(suiteName: "ObjectJobStateTests.\(UUID().uuidString)")!)
		await store.load()
		#expect(store.object?.goAhead?.grantedByName == "Sebastian")

		remote.fail("goAhead")
		await store.takeBackGoAhead()
		#expect(store.object?.goAhead?.grantedByName == "Sebastian")
		#expect(store.actionError != nil)

		remote.heal()
		await store.takeBackGoAhead()
		#expect(store.object?.goAhead == nil)
		#expect(store.actionError == nil)
		#expect(remote.takenBackGoAheads == ["t1", "t1"])
	}
}

private struct NoTransport: ClientTransport {
	func send(
		_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String
	) async throws -> (HTTPResponse, HTTPBody?) {
		(HTTPResponse(status: .notFound), nil)
	}
}
