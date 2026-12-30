import Foundation

/// The runs the platform started on its own for a task or a bet, and why the last one stopped
/// (`continuation` on `GET /api/objects/{id}`). The one line a person reads under the header.
public struct ObjectContinuation: Sendable, Equatable {
	public var sessionsToday: Int
	public var lastStopReason: String?
	public var lastStopDetail: String?

	public init(sessionsToday: Int, lastStopReason: String? = nil, lastStopDetail: String? = nil) {
		self.sessionsToday = sessionsToday
		self.lastStopReason = lastStopReason
		self.lastStopDetail = lastStopDetail
	}

	/// "Ran 3 times today. Last stopped: waiting on Sebastian." Same words as the web app.
	/// Nil when there is nothing to say (no run today and a stop reason that needs no words).
	public var line: String? {
		var parts: [String] = []
		if sessionsToday > 0 {
			parts.append("Ran \(sessionsToday) \(sessionsToday == 1 ? "time" : "times") today.")
		}
		if let phrase = Self.stopPhrase(lastStopReason, detail: lastStopDetail) {
			parts.append("Last stopped: \(phrase).")
		}
		return parts.isEmpty ? nil : parts.joined(separator: " ")
	}

	static func stopPhrase(_ reason: String?, detail: String?) -> String? {
		switch reason {
		case "done": "nothing left to do"
		case "blocked_on_person": "waiting on \(detail ?? "a person")"
		case "blocked_on_object": "waiting on \(detail ?? "another item")"
		case "waiting_with_reason": detail.map { "waiting for \($0)" } ?? "waiting"
		case "cap_in_a_row": "reached the limit of runs in a row"
		case "cap_per_day": "reached the daily run limit"
		case "cap_cost": "reached the daily cost limit"
		case "nothing_changed": "the last runs changed nothing"
		case "paused": "the agent is paused"
		default: nil
		}
	}
}
