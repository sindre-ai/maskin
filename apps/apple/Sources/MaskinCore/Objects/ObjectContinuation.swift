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
			parts.append(
				L10n.tr(
					sessionsToday == 1 ? "Ran {{count}} time today." : "Ran {{count}} times today.",
					["count": String(sessionsToday)]))
		}
		if let phrase = Self.stopPhrase(lastStopReason, detail: lastStopDetail) {
			parts.append(L10n.tr("Last stopped: {{phrase}}.", ["phrase": phrase]))
		}
		return parts.isEmpty ? nil : parts.joined(separator: " ")
	}

	static func stopPhrase(_ reason: String?, detail: String?) -> String? {
		switch reason {
		case "done": L10n.tr("nothing left to do")
		case "blocked_on_person": L10n.tr("waiting on {{name}}", ["name": detail ?? L10n.tr("a person")])
		case "blocked_on_object": L10n.tr("waiting on {{name}}", ["name": detail ?? L10n.tr("another item")])
		case "waiting_with_reason": detail.map { L10n.tr("waiting for {{reason}}", ["reason": $0]) } ?? L10n.tr("waiting")
		case "cap_in_a_row": L10n.tr("reached the limit of runs in a row")
		case "cap_per_day": L10n.tr("reached the daily run limit")
		case "cap_cost": L10n.tr("reached the daily cost limit")
		case "nothing_changed": L10n.tr("the last runs changed nothing")
		case "paused": L10n.tr("the agent is paused")
		default: nil
		}
	}
}
