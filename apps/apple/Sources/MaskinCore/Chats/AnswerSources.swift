import Foundation

/// Where the numbers or lists in an agent's answer came from, and when they were read: one name and
/// one time per source. The server saves it on the answer as `metadata.sources` (version 1, at most
/// five items, each a name of up to 120 characters and an ISO 8601 time with its offset). It is read
/// here the way the server checks it: anything that does not fit gives no sources, so a footer is
/// never drawn from a guess and an answer with none shows none.
public struct AnswerSources: Equatable, Sendable {
	public struct Item: Equatable, Sendable {
		public var name: String
		public var asOf: Date

		public init(name: String, asOf: Date) {
			self.name = name
			self.asOf = asOf
		}
	}

	public static let version = 1
	public static let maxItems = 5
	public static let maxNameLength = 120

	public var items: [Item]

	public init(items: [Item]) {
		self.items = items
	}

	/// Reads `metadata.sources`. Nil when it is missing, in another version, empty, over five items,
	/// or an item has no name, a name over 120 characters or a time that is not a time.
	public init?(metadata: JSONValue?) {
		guard let block = metadata?["sources"],
			case .number(let version)? = block["version"], version == Double(Self.version),
			case .array(let raw)? = block["items"], (1...Self.maxItems).contains(raw.count)
		else { return nil }
		var items: [Item] = []
		for entry in raw {
			guard let name = entry["name"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
				!name.isEmpty, name.count <= Self.maxNameLength,
				let time = entry["as_of"]?.stringValue, let asOf = Self.parse(time)
			else { return nil }
			items.append(Item(name: name, asOf: asOf))
		}
		self.items = items
	}

	/// The oldest time among the sources: the answer is only as fresh as the stalest thing it read.
	public var asOf: Date { items.map(\.asOf).min() ?? .distantPast }

	// MARK: - The footer

	/// "Sources: Tasks list, done in the last 7 days · As of 5 Dec, 20:16". Several sources are
	/// separated by a semicolon, because a name can hold a comma. The time is shown on the phone's
	/// own clock unless a time zone is given.
	public func footer(timeZone: TimeZone = .current) -> String {
		footerNames + footerTime(timeZone: timeZone)
	}

	/// "Sources: Tasks list, done in the last 7 days": the part a narrow phone may cut.
	public var footerNames: String {
		L10n.tr("Sources: {{names}}", ["names": items.map(\.name).joined(separator: "; ")])
	}

	/// " · As of 5 Dec, 20:16": the part that always stays in full, because the date is the reason
	/// the footer exists.
	public func footerTime(timeZone: TimeZone = .current) -> String {
		L10n.tr(" · As of {{time}}", ["time": Self.format(asOf, timeZone: timeZone)])
	}

	/// "5 Dec, 20:16".
	public static func format(_ date: Date, timeZone: TimeZone = .current) -> String {
		let formatter = DateFormatter()
		formatter.locale = UILanguageState.current == .da ? UIFormat.locale : Locale(identifier: "en_US_POSIX")
		formatter.timeZone = timeZone
		formatter.dateFormat = "d MMM, HH:mm"
		return formatter.string(from: date)
	}

	/// Made once: the `answerSources` getter runs on every render of a message row, and building an
	/// ISO 8601 formatter each time blocked the main thread (Sentry MASKIN-IOS-1K). The formatter is
	/// documented as safe to use from any thread, and nothing changes it after it is made.
	nonisolated(unsafe) private static let plainTime: ISO8601DateFormatter = {
		let formatter = ISO8601DateFormatter()
		formatter.formatOptions = [.withInternetDateTime]
		return formatter
	}()
	nonisolated(unsafe) private static let fractionalTime: ISO8601DateFormatter = {
		let formatter = ISO8601DateFormatter()
		formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
		return formatter
	}()

	private static func parse(_ text: String) -> Date? {
		plainTime.date(from: text) ?? fractionalTime.date(from: text)
	}

	// MARK: - The hidden line

	private static let marker = "<!--sources"

	/// An agent ends its closing answer with one hidden last line holding the sources
	/// (`<!--sources {...}-->`). The server takes it out before saving, so saved answers are clean.
	/// This is for text that has not been through the server yet (a reply that is still streaming):
	/// it leaves out that last line, and a last line that has only begun to look like it
	/// (`<!--sou`), so the line is never on screen, not even for a moment. Text without the line is
	/// returned as it was.
	public static func hidingSourcesLine(in text: String) -> String {
		let lineStart = text.lastIndex(of: "\n").map { text.index(after: $0) } ?? text.startIndex
		let line = text[lineStart...].drop(while: { $0 == " " || $0 == "\t" })
		guard isSourcesLine(line) else { return text }
		var kept = String(text[..<lineStart])
		while let last = kept.last, last.isWhitespace { kept.removeLast() }
		return kept
	}

	private static func isSourcesLine(_ line: Substring) -> Bool {
		// Begun but not finished: "<!" up to the whole marker. A single "<" could be a reply's own.
		if line.count >= 2, marker.hasPrefix(line) { return true }
		guard line.hasPrefix("<!--") else { return false }
		let rest = line.dropFirst(4).drop(while: { $0 == " " || $0 == "\t" })
		guard rest.hasPrefix("sources") else { return false }
		guard let after = rest.dropFirst("sources".count).first else { return true }
		return !(after.isLetter || after.isNumber || after == "_")
	}
}

extension ChatMessage {
	/// The sources and times behind the figures in this message, when its agent gave them.
	public var answerSources: AnswerSources? {
		guard author == .agent else { return nil }
		return AnswerSources(metadata: metadata)
	}
}
