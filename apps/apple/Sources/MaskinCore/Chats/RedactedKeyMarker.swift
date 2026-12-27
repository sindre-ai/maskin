import Foundation

/// Finds the marker a saved key leaves in a message (`sk_live_[REDACTED · vaulted as Stripe key]`,
/// see `SecretScanner.redactionMarker`), so the chat can draw one calm row in its place instead of
/// the raw marker text. Reading only: the server and the message box write the marker.
public enum RedactedKeyMarker {
	public struct Found: Equatable, Sendable {
		/// The Keychain name inside the marker, for example "Stripe key".
		public var name: String
		/// True when the message holds nothing but the marker (and spaces), so the row can stand in for it.
		public var onlyMarker: Bool
	}

	// An optional provider prefix (letters, digits, `_` and `-`, as in `sk-proj-`), then
	// `[REDACTED · vaulted as NAME]` or `… · env VAR]`.
	private static let pattern = #"(?:[A-Za-z0-9_-]{2,}[_-])?\[REDACTED · vaulted as ([^\]·]+?)(?: · env [^\]]+)?\]"#

	// Compiled once. `find` runs for every chat row on every view update, and compiling the
	// pattern each time kept the main thread busy (Sentry MASKIN-IOS-1G). The pattern is fixed
	// and NSRegularExpression is immutable, so sharing it is safe. Internal so a test can check it compiles.
	static let regex = try? NSRegularExpression(pattern: pattern)

	public static func find(in text: String) -> Found? {
		// Nearly every message has no marker. A plain literal search is far cheaper than the regex
		// pass and the replace pass below, which scan the whole text on every row update (Sentry MASKIN-IOS-1R).
		guard text.range(of: "[REDACTED", options: .literal) != nil, let regex else { return nil }
		let whole = NSRange(text.startIndex..., in: text)
		let found = regex.matches(in: text, range: whole)
		guard let first = found.first, let nameRange = Range(first.range(at: 1), in: text) else { return nil }
		let rest = regex.stringByReplacingMatches(in: text, range: whole, withTemplate: "")
		return Found(
			name: String(text[nameRange]).trimmingCharacters(in: .whitespaces),
			onlyMarker: rest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
	}
}
