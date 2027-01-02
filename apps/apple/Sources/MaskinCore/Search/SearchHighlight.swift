import Foundation

/// Pure helpers for showing why a result matched: where the query occurs, and a window of text
/// around the first occurrence.
public enum SearchHighlight {
	static let options: String.CompareOptions = [.caseInsensitive, .diacriticInsensitive]

	/// Every non-overlapping occurrence of `query` in `text`, case and diacritic insensitive.
	public static func ranges(of query: String, in text: String) -> [Range<String.Index>] {
		let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !needle.isEmpty else { return [] }
		var found: [Range<String.Index>] = []
		var from = text.startIndex
		while from < text.endIndex,
			let range = text.range(of: needle, options: options, range: from..<text.endIndex)
		{
			found.append(range)
			from = range.upperBound
		}
		return found
	}

	public static func matches(_ query: String, in text: String) -> Bool {
		let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
		return needle.isEmpty || text.range(of: needle, options: options) != nil
	}

	/// Text that starts as markdown read as plain words, the same steps as `plainSnippet` on the web:
	/// links keep their label, heading, quote and list marks go, and so do bold and code marks. The server
	/// cuts a snippet at 160 characters, so a link can end half way ("[label](https://"): its label stays too.
	public static func plain(_ text: String) -> String {
		let steps: [(pattern: String, with: String)] = [
			("```", " "),
			("!\\[([^\\]]*)\\]\\([^)]*\\)", "$1"),
			("\\[([^\\]]*)\\]\\([^)]*\\)", "$1"),
			("\\[([^\\]]*)\\]\\([^)]*$", "$1"),
			("(?m)^\\s{0,3}(?:#{1,6}|>+|[-*+]|\\d+\\.)\\s+", ""),
			("(\\*\\*|__|~~|\\*|`)", ""),
			("\\s+", " "),
		]
		var result = text
		for step in steps {
			result = result.replacingOccurrences(of: step.pattern, with: step.with, options: .regularExpression)
		}
		return result.trimmingCharacters(in: .whitespacesAndNewlines)
	}

	/// One line of `text` centred on the first match (ellipsised when cut), whitespace collapsed.
	/// Without a match it is the start of the text.
	public static func snippet(of text: String, around query: String, radius: Int = 60) -> String {
		let flat = text.split(whereSeparator: \.isNewline).joined(separator: " ")
			.trimmingCharacters(in: .whitespaces)
		guard let match = ranges(of: query, in: flat).first else {
			return flat.count > radius * 2 ? String(flat.prefix(radius * 2)) + "…" : flat
		}
		let start = flat.index(match.lowerBound, offsetBy: -radius, limitedBy: flat.startIndex) ?? flat.startIndex
		let end = flat.index(match.upperBound, offsetBy: radius, limitedBy: flat.endIndex) ?? flat.endIndex
		return (start > flat.startIndex ? "…" : "") + flat[start..<end] + (end < flat.endIndex ? "…" : "")
	}
}
