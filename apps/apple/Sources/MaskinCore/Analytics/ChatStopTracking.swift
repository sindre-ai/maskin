import Foundation

extension Analytics {
	/// The person pressed Stop on a reply that was still being written. Same event and property
	/// names as the web's `chat_stop_clicked`. `activityCard` says whether the new activity card
	/// (flag chat-activity-v2) was showing, so PostHog can split card from no card.
	public func chatStopClicked(sessionID: String, secondsRunning: Int?, activityCard: Bool) {
		track("chat_stop_clicked", Self.chatStopProperties(
			sessionID: sessionID, secondsRunning: secondsRunning, activityCard: activityCard))
	}

	static func chatStopProperties(
		sessionID: String, secondsRunning: Int?, activityCard: Bool
	) -> AnalyticsProperties {
		var properties: AnalyticsProperties = [
			"entity_id": .string(sessionID), "entity_type": "session", "session_id": .string(sessionID),
			"chat_activity_card": .bool(activityCard),
		]
		if let secondsRunning { properties["seconds_running"] = .int(max(secondsRunning, 0)) }
		return properties
	}
}
