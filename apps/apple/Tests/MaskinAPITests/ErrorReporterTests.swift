import Foundation
import HTTPTypes
import OpenAPIRuntime
import Testing

@testable import MaskinAPI

private final class RecordingSink: ErrorReportSink, @unchecked Sendable {
	private let lock = NSLock()
	private var _reports: [ErrorReport] = []
	private var _workspaces: [String?] = []
	var reports: [ErrorReport] {
		lock.lock()
		defer { lock.unlock() }
		return _reports
	}
	var workspaces: [String?] {
		lock.lock()
		defer { lock.unlock() }
		return _workspaces
	}
	func send(_ report: ErrorReport) {
		lock.lock()
		_reports.append(report)
		lock.unlock()
	}
	func workspaceChanged(_ workspaceId: String?) {
		lock.lock()
		_workspaces.append(workspaceId)
		lock.unlock()
	}
}

private final class Clock: @unchecked Sendable {
	private let lock = NSLock()
	private var at = Date(timeIntervalSince1970: 1_800_000_000)
	func now() -> Date {
		lock.lock()
		defer { lock.unlock() }
		return at
	}
	func advance(_ seconds: TimeInterval) {
		lock.lock()
		at = at.addingTimeInterval(seconds)
		lock.unlock()
	}
}

private func make() -> (ErrorReporter, RecordingSink, Clock) {
	let clock = Clock()
	let sink = RecordingSink()
	let reporter = ErrorReporter(now: { clock.now() })
	reporter.configure(sink: sink)
	return (reporter, sink, clock)
}

private func clientError(_ underlying: any Error, operation: String = "get_sol_api_sol_objects") -> ClientError {
	ClientError(
		operationID: operation, operationInput: (), causeDescription: "Response deserialization failed",
		underlyingError: underlying)
}

@Suite("Error reporter")
struct ErrorReporterTests {
	@Test("a 5xx is reported once per hour per operation, then again after the hour")
	func dedupesServerErrors() {
		let (reporter, sink, clock) = make()
		reporter.reportResponse(status: 500, operationID: "a")
		reporter.reportResponse(status: 502, operationID: "a")
		reporter.reportResponse(status: 500, operationID: "b")
		#expect(sink.reports.map(\.operationID) == ["a", "b"])
		clock.advance(ErrorReporter.window - 1)
		reporter.reportResponse(status: 500, operationID: "a")
		#expect(sink.reports.count == 2)
		clock.advance(2)
		reporter.reportResponse(status: 500, operationID: "a")
		#expect(sink.reports.count == 3)
	}

	@Test("a client error (4xx) and a success are not reported")
	func ignoresNon5xx() {
		let (reporter, sink, _) = make()
		for status in [200, 204, 301, 401, 404, 409, 422, 429] {
			reporter.reportResponse(status: status, operationID: "a")
		}
		#expect(sink.reports.isEmpty)
	}

	@Test("no network and a cancelled request are not reported")
	func ignoresOfflineAndCancelled() {
		let (reporter, sink, _) = make()
		let quiet: [URLError.Code] = [
			.cancelled, .notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost,
			.cannotFindHost, .timedOut, .dataNotAllowed,
		]
		for code in quiet { reporter.reportTransport(URLError(code), operationID: "a") }
		#expect(sink.reports.isEmpty)
		reporter.reportTransport(URLError(.secureConnectionFailed), operationID: "a")
		#expect(sink.reports.map(\.kind) == [.transport])
	}

	@Test("a reply that cannot be read is reported as decoding, once per operation per hour")
	func decoding() {
		let (reporter, sink, _) = make()
		let failure = clientError(DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "secret text")))
		reporter.reportThrown(failure)
		reporter.reportThrown(failure)
		reporter.reportThrown(DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "x")))
		#expect(sink.reports.map(\.kind) == [.decoding, .decoding])
		#expect(sink.reports.map(\.operationID) == ["get_sol_api_sol_objects", "unknown"])
	}

	@Test("network failures and cancellation seen by a store are not decoding errors")
	func thrownNetworkIsNotDecoding() {
		let (reporter, sink, _) = make()
		reporter.reportThrown(clientError(URLError(.notConnectedToInternet)))
		reporter.reportThrown(clientError(URLError(.secureConnectionFailed)))
		reporter.reportThrown(clientError(CancellationError()))
		reporter.reportThrown(CancellationError())
		reporter.reportThrown(URLError(.cancelled))
		#expect(sink.reports.isEmpty)
	}

	@Test("the same failure in another workspace is its own report")
	func perWorkspace() {
		let (reporter, sink, _) = make()
		reporter.setWorkspace("ws-1")
		reporter.reportResponse(status: 500, operationID: "a")
		reporter.setWorkspace("ws-2")
		reporter.reportResponse(status: 500, operationID: "a")
		#expect(sink.reports.map(\.workspaceId) == ["ws-1", "ws-2"])
		#expect(sink.workspaces == [nil, "ws-1", "ws-2"])
	}

	@Test("without a sink nothing happens")
	func inertWithoutSink() {
		let reporter = ErrorReporter()
		reporter.reportResponse(status: 500, operationID: "a")
		reporter.reportThrown(clientError(DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: ""))))
		reporter.setWorkspace("ws-1")
	}

	@Test("a report carries only the allowed tags, never a URL or body")
	func tagsAreTheAllowList() {
		let report = ErrorReport(kind: .server, operationID: "a", statusCode: 503, workspaceId: "ws-1")
		#expect(report.tags == ["kind": "server", "operation": "a", "status": "503", "workspace_id": "ws-1"])
		#expect(Set(report.tags.keys).isSubset(of: ErrorReportTags.allowed))
		let bare = ErrorReport(kind: .decoding, operationID: "a")
		#expect(bare.tags == ["kind": "decoding", "operation": "a"])
		let refused = ErrorReport(kind: .server, operationID: "a", statusCode: 503, message: "The server is busy.")
		#expect(refused.tags["message"] == "The server is busy.")
		#expect(Set(refused.tags.keys).isSubset(of: ErrorReportTags.allowed))
	}

	@Test("a 503 message reaches the report, and a message on any other status is dropped")
	func messageIsKeptForA503Only() {
		let (reporter, sink, _) = make()
		reporter.reportResponse(status: 503, operationID: "a", message: "Too many requests at once.")
		reporter.reportResponse(status: 500, operationID: "b", message: "boom")
		#expect(sink.reports.map(\.message) == ["Too many requests at once.", nil])
	}

	@Test("the two kinds of 503 on one operation are both reported inside the hour")
	func twoRefusalsAreToldApart() {
		let (reporter, sink, _) = make()
		reporter.reportResponse(status: 503, operationID: "a", message: "Too many requests at once.")
		reporter.reportResponse(status: 503, operationID: "a", message: "The server is busy.")
		reporter.reportResponse(status: 503, operationID: "a", message: "The server is busy.")
		#expect(sink.reports.count == 2)
	}

	@Test("scrubbing drops every tag outside the allow list")
	func scrubDropsOtherTags() {
		let scrubbed = ErrorReportTags.scrub([
			"kind": "server", "workspace_id": "ws-1", "app_version": "1.2", "build": "2611171200",
			"user": "alex@example.com", "url": "https://maskin.io/api/objects", "body": "hello",
			"device.name": "Alex's iPhone",
		])
		#expect(Set(scrubbed.keys) == ["kind", "workspace_id", "app_version", "build"])
	}

	@Test("a message tag survives scrubbing")
	func scrubKeepsTheMessage() {
		#expect(ErrorReportTags.scrub(["message": "The server is busy.", "url": "x"]) == ["message": "The server is busy."])
	}

	@Test("scrubbing keeps only the app, device and OS context blocks")
	func scrubKeepsOnlyHardwareContexts() {
		let scrubbed = ErrorReportScrub.contexts([
			"app": ["app_version": "1.2"], "device": ["model": "iPhone17,1"], "os": ["name": "iOS"],
			"user": ["email": "alex@example.com"], "culture": ["locale": "da_DK"],
			"trace": ["trace_id": "abc"], "profile": ["profile_id": "def"],
		])
		#expect(Set(scrubbed.keys) == ["app", "device", "os"])
		#expect(ErrorReportScrub.contexts([String: [String: String]]()).isEmpty)
	}

	@Test("an exception keeps its type and never its text")
	func exceptionKeepsOnlyType() {
		#expect(ErrorReportScrub.exceptionText(type: "WatchdogTermination") == "WatchdogTermination")
		#expect(ErrorReportScrub.exceptionText(type: nil).isEmpty)
	}
}

@Suite("Error reporting middleware")
struct ErrorReportingMiddlewareTests {
	private func run(
		_ reporter: ErrorReporter, result: @escaping @Sendable () throws -> HTTPResponse
	) async throws {
		let middleware = ErrorReportingMiddleware(reporter: reporter)
		_ = try await middleware.intercept(
			HTTPRequest(method: .get, scheme: nil, authority: nil, path: "/api/x"), body: nil,
			baseURL: URL(string: "http://localhost")!, operationID: "get_x"
		) { _, _, _ in (try result(), nil) }
	}

	@Test("a 500 answer is reported and still returned")
	func serverError() async throws {
		let (reporter, sink, _) = make()
		try await run(reporter) { HTTPResponse(status: .internalServerError) }
		#expect(sink.reports == [ErrorReport(kind: .server, operationID: "get_x", statusCode: 500)])
	}

	@Test("a 404 answer is not reported")
	func notFound() async throws {
		let (reporter, sink, _) = make()
		try await run(reporter) { HTTPResponse(status: .notFound) }
		#expect(sink.reports.isEmpty)
	}

	@Test("a thrown network error is reported once and rethrown, unless it is offline")
	func transportError() async {
		let (reporter, sink, _) = make()
		await #expect(throws: URLError.self) {
			try await run(reporter) { throw URLError(.secureConnectionFailed) }
		}
		await #expect(throws: URLError.self) {
			try await run(reporter) { throw URLError(.notConnectedToInternet) }
		}
		#expect(sink.reports.map(\.kind) == [.transport])
	}
}

@Suite("503 refusals")
struct RefusalTests {
	private func run(
		_ reporter: ErrorReporter, backoff: ServerBackoff, retryAfter: String?, body: String
	) async throws -> String {
		let middleware = ErrorReportingMiddleware(reporter: reporter, backoff: backoff)
		var mutableFields = HTTPFields()
		if let retryAfter { mutableFields[.retryAfter] = retryAfter }
		// The next closure runs concurrently, so it captures a constant, not the var.
		let fields = mutableFields
		let result = try await middleware.intercept(
			HTTPRequest(method: .get, scheme: nil, authority: nil, path: "/api/x"), body: nil,
			baseURL: URL(string: "http://localhost")!, operationID: "get_x"
		) { _, _, _ in
			(HTTPResponse(status: .serviceUnavailable, headerFields: fields), HTTPBody(body))
		}
		// The caller still reads the whole body after the middleware has looked at it.
		return try await String(collecting: try #require(result.1), upTo: 1 << 20)
	}

	private let busy = #"{"error":{"code":"INTERNAL_ERROR","message":"The server is busy. Try again in a few seconds."}}"#

	@Test("a 503 records the wait it asks for, puts its message on the report and hands the body on")
	func recordsWaitAndMessage() async throws {
		let (reporter, sink, _) = make()
		let backoff = ServerBackoff()
		let body = try await run(reporter, backoff: backoff, retryAfter: "5", body: busy)
		#expect(backoff.retryAfter == 5)
		#expect(sink.reports.first?.message == "The server is busy. Try again in a few seconds.")
		#expect(sink.reports.first?.statusCode == 503)
		#expect(body == busy)
	}

	@Test("a 503 that is not a JSON error still records the wait and sends no message")
	func htmlRefusal() async throws {
		let (reporter, sink, _) = make()
		let backoff = ServerBackoff()
		_ = try await run(reporter, backoff: backoff, retryAfter: "3", body: "<html>Service Unavailable</html>")
		#expect(backoff.retryAfter == 3)
		#expect(sink.reports.first?.message == nil)
	}

	@Test("the wait is read from the header, ignored when it is not whole seconds, and capped")
	func backoffValues() {
		let backoff = ServerBackoff()
		#expect(backoff.retryAfter == nil)
		backoff.record(retryAfter: "Wed, 21 Oct 2026 07:28:00 GMT")
		backoff.record(retryAfter: "0")
		backoff.record(retryAfter: nil)
		#expect(backoff.retryAfter == nil)
		backoff.record(retryAfter: "3")
		#expect(backoff.retryAfter == 3)
		backoff.record(retryAfter: "3600")
		#expect(backoff.retryAfter == ServerBackoff.longest)
	}

	@Test("a wait older than a minute is forgotten")
	func backoffExpires() {
		let clock = Clock()
		let backoff = ServerBackoff(now: { clock.now() })
		backoff.record(retryAfter: "5")
		clock.advance(ServerBackoff.freshFor - 1)
		#expect(backoff.retryAfter == 5)
		clock.advance(2)
		#expect(backoff.retryAfter == nil)
	}

	@Test("the message is the JSON error's text, trimmed and kept short")
	func messageParsing() {
		#expect(ServerRefusal.message(from: Array(busy.utf8)) == "The server is busy. Try again in a few seconds.")
		#expect(ServerRefusal.message(from: Array("not json".utf8)) == nil)
		#expect(ServerRefusal.message(from: Array(#"{"error":{"message":"   "}}"#.utf8)) == nil)
		let long = String(repeating: "a", count: 500)
		#expect(ServerRefusal.message(from: Array(#"{"error":{"message":"\#(long)"}}"#.utf8))?.count == ServerRefusal.maxMessageLength)
	}
}
