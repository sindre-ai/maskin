import Foundation

/// What the server saved about one web address in a message: `metadata.link_previews`, a list with one entry
/// per address. Web and iPhone read this exact shape.
public struct LinkPreview: Equatable, Sendable {
	public enum Status: String, Sendable {
		/// The page was read and has something to show.
		case ready
		/// The page could not be read, or had nothing usable: the card says nothing, the link still works.
		case none
		/// The sender took the preview off: the address shows as a chip.
		case removed
	}

	public var url: String
	public var status: Status
	public var title: String?
	public var summary: String?
	public var siteName: String?
	/// A copy of the page's picture on our own storage, never the site's address.
	public var imageURL: String?
	public var iconURL: String?

	public init(
		url: String, status: Status, title: String? = nil, summary: String? = nil, siteName: String? = nil,
		imageURL: String? = nil, iconURL: String? = nil
	) {
		self.url = url
		self.status = status
		self.title = title
		self.summary = summary
		self.siteName = siteName
		self.imageURL = imageURL
		self.iconURL = iconURL
	}

	/// The entries of a message's metadata. An entry that is not an object, has no address or has an unknown
	/// status is skipped: a message never fails to draw because of a preview.
	public static func entries(in metadata: JSONValue?) -> [LinkPreview] {
		guard case .array(let list)? = metadata?["link_previews"] else { return [] }
		return list.compactMap { entry in
			guard let url = entry["url"]?.stringValue, !url.isEmpty,
				let status = entry["status"]?.stringValue.flatMap(Status.init(rawValue:))
			else { return nil }
			func text(_ key: String) -> String? {
				entry[key]?.stringValue.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.flatMap { $0.isEmpty ? nil : $0 }
			}
			return LinkPreview(
				url: url, status: status, title: text("title"), summary: text("description"), siteName: text("site_name"),
				imageURL: text("image_url"), iconURL: text("icon_url"))
		}
	}
}

/// The rules for web addresses in a chat message: which become a card, which a chip, and what a card shows.
/// A web address on a line of its own is a card; one inside a sentence is a chip; words the sender linked
/// themselves stay words.
public enum LinkCards {
	/// At most this many cards in one message; further addresses are chips.
	public static let maxPerMessage = 3
	/// A card with no saved preview shows Loading for this long after the message, then No preview.
	public static let loadingSeconds: TimeInterval = 6
	/// A chip shows the address without its scheme, cut at this many characters.
	public static let chipLength = 30

	/// One piece of a message once its card lines are lifted out.
	public enum Part: Equatable, Sendable {
		case text(String)
		case card(String)
	}

	/// What a card shows right now.
	public enum Face: Equatable, Sendable {
		case loading
		case ready(LinkPreview)
		case noPreview
	}

	// MARK: Which addresses

	/// An http or https address that is not a Maskin link and not a GitHub pull request or issue (those keep
	/// their own chips).
	public static func isWebAddress(_ address: String) -> Bool {
		guard let url = URL(string: address), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
			let host = url.host?.lowercased(), !host.isEmpty
		else { return false }
		if host == "maskin.io" || host.hasSuffix(".maskin.io") { return false }
		return DeepLink(url: url) == nil && GitHubLink(url: url) == nil
	}

	private static let bareLine = try! NSRegularExpression(pattern: #"^<?(https?://[^\s<>]+)>?$"#)
	private static let titledLine = try! NSRegularExpression(pattern: #"^\[([^\]\n]+)\]\(([^)\s]+)\)$"#)

	/// The address when the line is nothing but one: written bare, in angle brackets, or as a link whose words
	/// are the address again. Words a person chose (`[the report](https://…)`) are not an address line.
	static func addressLine(_ line: String) -> String? {
		let trimmed = line.trimmingCharacters(in: .whitespaces)
		let whole = NSRange(trimmed.startIndex..., in: trimmed)
		if let m = bareLine.firstMatch(in: trimmed, range: whole), let r = Range(m.range(at: 1), in: trimmed) {
			return String(trimmed[r])
		}
		if let m = titledLine.firstMatch(in: trimmed, range: whole), let words = Range(m.range(at: 1), in: trimmed),
			let url = Range(m.range(at: 2), in: trimmed), trimmed[words] == trimmed[url]
		{
			return String(trimmed[url])
		}
		return nil
	}

	/// `addressLine` per line, remembered by the line: a message row asks on every render of the thread, and each
	/// ask is a regex pass per line (Sentry MASKIN-IOS-1J). Only this pure step is remembered, never the parts:
	/// a GitHub line is a card or stays text depending on `githubCard`, which changes as replies arrive.
	static func cachedAddressLine(_ line: String, cache: LinkScanCache<String?> = LinkScanCaches.addressLines) -> String? {
		cache.value(for: line) { addressLine(line) }
	}

	// MARK: Layout

	/// The message as text and cards, or nil when no line is a card. The first three address lines are cards;
	/// fenced code is never touched. A GitHub pull request or issue on a line of its own is a card too, but only
	/// once `githubCard` says its reply has arrived: until then (or when it cannot be read) the line stays as it
	/// is. GitHub cards count toward the same three.
	public static func parts(of markdown: String, githubCard: (GitHubLink) -> Bool = { _ in false }) -> [Part]? {
		var parts: [Part] = []
		var pending: [String] = []
		var cards = 0
		var fence: Character?
		func flush() {
			guard !pending.isEmpty else { return }
			parts.append(.text(pending.joined(separator: "\n")))
			pending = []
		}
		for line in markdown.components(separatedBy: "\n") {
			let marker = LinkScanner.fenceMarker(of: line)
			if fence == nil, let marker {
				fence = marker
				pending.append(line)
			} else if fence != nil {
				if marker == fence { fence = nil }
				pending.append(line)
			} else if cards < maxPerMessage, let address = cachedAddressLine(line),
				isWebAddress(address) || isGitHubCard(address, githubCard)
			{
				flush()
				parts.append(.card(address))
				cards += 1
			} else {
				pending.append(line)
			}
		}
		guard cards > 0 else { return nil }
		flush()
		return parts
	}

	private static func isGitHubCard(_ address: String, _ githubCard: (GitHubLink) -> Bool) -> Bool {
		guard let url = URL(string: address), let link = GitHubLink(url: url) else { return false }
		return githubCard(link)
	}

	/// The text with each bare web address inside it written as a link to itself, so it draws as a chip. An
	/// address that is already a link (with words or not), and anything in code, is left as it is.
	public static func chipMarkdown(_ markdown: String) -> String {
		chipMarkdown(markdown, cache: LinkScanCaches.chipMarkdown)
	}

	static func chipMarkdown(_ markdown: String, cache: LinkScanCache<String>) -> String {
		cache.value(for: markdown) { scanChipMarkdown(markdown) }
	}

	private static func scanChipMarkdown(_ markdown: String) -> String {
		var text = markdown
		for link in LinkScanner.links(in: markdown).reversed() where !link.isImage {
			let written = markdown[link.range]
			guard !written.hasPrefix("["), !written.hasPrefix("<"), isWebAddress(link.href) else { continue }
			let destination = link.href.replacingOccurrences(of: "(", with: "%28").replacingOccurrences(of: ")", with: "%29")
			text.replaceSubrange(link.range, with: "[\(link.href.replacingOccurrences(of: "]", with: "%5D"))](\(destination))")
		}
		return text
	}

	/// The web addresses a sentence shows as chips: those written as the address itself, never words the sender
	/// linked. The chip is told apart from linked words by this set.
	public static func chipAddresses(in markdown: String) -> Set<String> {
		chipAddresses(in: markdown, cache: LinkScanCaches.chipAddresses)
	}

	static func chipAddresses(in markdown: String, cache: LinkScanCache<Set<String>>) -> Set<String> {
		cache.value(for: markdown) { scanChipAddresses(in: markdown) }
	}

	private static func scanChipAddresses(in markdown: String) -> Set<String> {
		var found = Set<String>()
		for link in LinkScanner.links(in: markdown) where !link.isImage && isWebAddress(link.href) {
			let written = String(markdown[link.range])
			if !written.hasPrefix("[") {
				found.insert(link.href)
			} else if let words = linkWords(written), words == link.href {
				found.insert(link.href)
			}
		}
		return found
	}

	private static let linkWordsPattern = try! NSRegularExpression(pattern: #"^\[(.*)\]\("#, options: [.dotMatchesLineSeparators])

	private static func linkWords(_ written: String) -> String? {
		let whole = NSRange(written.startIndex..., in: written)
		guard let m = linkWordsPattern.firstMatch(in: written, range: whole), let r = Range(m.range(at: 1), in: written)
		else { return nil }
		return String(written[r])
	}

	// MARK: What a card shows

	/// "maskin.io": the address's host without `www.`.
	public static func domain(of address: String) -> String {
		guard let host = URL(string: address)?.host else { return address }
		return host.lowercased().hasPrefix("www.") ? String(host.dropFirst(4)) : host
	}

	/// The address without its scheme, a lone trailing slash and any `www.`, cut at 30 characters.
	public static func shortAddress(_ address: String) -> String {
		var text = address
		for scheme in ["https://", "http://"] where text.lowercased().hasPrefix(scheme) {
			text = String(text.dropFirst(scheme.count))
			break
		}
		if text.hasSuffix("/"), text.filter({ $0 == "/" }).count == 1 { text.removeLast() }
		guard text.count > chipLength else { return text }
		return String(text.prefix(chipLength - 1)) + "\u{2026}"
	}

	/// The saved entry for an address, comparing without a trailing slash.
	public static func savedEntry(for address: String, in entries: [LinkPreview]) -> LinkPreview? {
		func key(_ s: String) -> String { s.hasSuffix("/") ? String(s.dropLast()) : s }
		return entries.first { key($0.url) == key(address) }
	}

	/// What the card for `address` shows, or nil when the sender removed the preview (the address is then a chip).
	/// Without a saved entry the card is Loading until six seconds after the message, then No preview. A page with
	/// no title and no description is No preview too.
	public static func face(for address: String, entries: [LinkPreview], sentAt: Date?, now: Date) -> Face? {
		guard let entry = savedEntry(for: address, in: entries) else {
			guard let sentAt else { return .loading }
			return now.timeIntervalSince(sentAt) < loadingSeconds ? .loading : .noPreview
		}
		switch entry.status {
		case .removed: return nil
		case .none: return .noPreview
		case .ready: return entry.title == nil && entry.summary == nil ? .noPreview : .ready(entry)
		}
	}
}
