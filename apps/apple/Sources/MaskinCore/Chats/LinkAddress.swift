import Foundation

/// The address rules shared by the message box and the sent message: what counts as one web or mail
/// address, and how a bare domain is written. The web's `normalizeLinkUrl` does the same.
public enum LinkAddress {
	/// An address ready to store in a markdown link, or nil when the text is not one. Accepts
	/// `http`, `https` and `mailto` addresses, and a bare domain with a dot (`maskin.io/docs`), which
	/// gets `https://` in front. Anything else (other schemes, words, a name with no dot) is nil.
	/// Spaces, line breaks and brackets are never part of an address, since the address goes inside `[words](address)`.
	public static func normalized(_ raw: String) -> String? {
		let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !value.isEmpty, value.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
			!value.contains("("), !value.contains(")"), !value.contains("["), !value.contains("]")
		else { return nil }
		let lower = value.lowercased()
		if lower.hasPrefix("mailto:") {
			let rest = value.dropFirst("mailto:".count)
			guard rest.contains("@"), !rest.hasPrefix("@"), !rest.hasSuffix("@") else { return nil }
			return value
		}
		if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
			guard let host = URL(string: value)?.host, !host.isEmpty else { return nil }
			return value
		}
		// Any other scheme (ftp://, javascript:) is not an address we link.
		if value.contains("://") { return nil }
		guard isBareDomain(value) else { return nil }
		return "https://" + value
	}

	/// The address to link a selection to when this text is pasted over it: the whole clipboard text is one
	/// address, with no spaces or line breaks inside it. Nil means the paste stays plain text, as before.
	public static func pasted(_ clipboard: String?) -> String? {
		guard let clipboard else { return nil }
		return normalized(clipboard)
	}

	/// `maskin.io`, `docs.maskin.io/start?x=1`: dotted labels with a last label of two or more letters (as
	/// every top-level domain is), then an optional port, path, query or fragment.
	private static func isBareDomain(_ value: String) -> Bool {
		let hostEnd = value.firstIndex(where: { "/?#".contains($0) }) ?? value.endIndex
		var host = String(value[value.startIndex..<hostEnd])
		if let colon = host.lastIndex(of: ":") {
			let port = host[host.index(after: colon)...]
			guard !port.isEmpty, port.allSatisfy(\.isNumber) else { return false }
			host = String(host[host.startIndex..<colon])
		}
		let labels = host.split(separator: ".", omittingEmptySubsequences: false)
		guard labels.count >= 2, let last = labels.last, last.count >= 2, last.allSatisfy(\.isLetter) else { return false }
		return labels.allSatisfy { label in
			!label.isEmpty && !label.hasPrefix("-") && !label.hasSuffix("-")
				&& label.unicodeScalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "-") }
		}
	}
}
