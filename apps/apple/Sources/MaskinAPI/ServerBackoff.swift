import Foundation
import HTTPTypes

/// How long the server last asked callers to wait after refusing a request with a 503.
///
/// The server sends `Retry-After` with every refusal (3 s when one sign-in key has too many
/// requests in flight, 5 s when the database is backed up). `ErrorReportingMiddleware` records it,
/// and anything that retries after a refusal reads it here instead of waiting a fixed time.
public final class ServerBackoff: @unchecked Sendable {
	public static let shared = ServerBackoff()
	/// A value older than this says nothing about now, so it is ignored.
	public static let freshFor: TimeInterval = 60
	/// A header that asks for more than this is taken as this much, so a bad value never stalls a screen.
	public static let longest: TimeInterval = 30

	private let lock = NSLock()
	private let now: @Sendable () -> Date
	private var seconds: TimeInterval?
	private var recordedAt = Date.distantPast

	public init(now: @escaping @Sendable () -> Date = { Date() }) { self.now = now }

	/// Remembers a `Retry-After` value in whole seconds. Anything else (a date, text, zero) is ignored.
	public func record(retryAfter header: String?) {
		guard let header, let value = TimeInterval(header.trimmingCharacters(in: .whitespaces)), value > 0 else {
			return
		}
		let at = now()
		lock.lock()
		seconds = min(value, Self.longest)
		recordedAt = at
		lock.unlock()
	}

	/// The wait the server last asked for, or nil when it has not refused anything in the last minute.
	public var retryAfter: TimeInterval? {
		let at = now()
		lock.lock()
		defer { lock.unlock() }
		guard let seconds, at.timeIntervalSince(recordedAt) < Self.freshFor else { return nil }
		return seconds
	}
}

/// What a 503 from our own server says, for the error report.
public enum ServerRefusal {
	/// Longest message kept; a tag value stays short.
	public static let maxMessageLength = 120

	/// The `error.message` of the server's JSON error body, or nil when the body is anything else
	/// (an HTML page from a proxy, an empty body). Only this one field is read.
	public static func message(from body: [UInt8]) -> String? {
		guard
			let json = try? JSONSerialization.jsonObject(with: Data(body)) as? [String: Any],
			let error = json["error"] as? [String: Any],
			let message = error["message"] as? String
		else { return nil }
		let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
		return trimmed.isEmpty ? nil : String(trimmed.prefix(maxMessageLength))
	}
}
