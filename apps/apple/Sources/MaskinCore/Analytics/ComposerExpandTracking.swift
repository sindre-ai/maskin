import Foundation

extension Analytics {
	/// The full-screen message view opened. Numbers only, never the text.
	public func composerExpanded(characterCount: Int) {
		track("composer_expanded", Self.composerExpandProperties(characterCount: characterCount))
	}

	/// A message was sent from the full-screen view.
	public func composerExpandedSend(characterCount: Int) {
		track("composer_expanded_send", Self.composerExpandProperties(characterCount: characterCount))
	}

	/// Same names as the web events: platform and char_count, so one PostHog query reads both.
	static func composerExpandProperties(characterCount: Int) -> AnalyticsProperties {
		["platform": "iphone", "char_count": .int(max(characterCount, 0))]
	}
}
