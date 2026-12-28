import MaskinDesign
import SwiftUI

/// What the app knows about a URL that points inside Maskin (an object, a chat): enough to draw
/// it as a chip or card with a real name instead of an underlined address.
public struct MarkdownLinkInfo: Equatable, Sendable {
	/// SF Symbol for the kind of thing it opens.
	public var symbol: String
	/// "Bet", "Task", "Chat": what it is, shown when no title is known.
	public var kindLabel: String
	/// The thing's own name once it has been looked up; nil while unresolved.
	public var title: String?
	/// How far the lookup got. Only an object is looked up; everything else is `ready`.
	public var phase: Phase
	/// The object's type key once looked up. Set only for an object, and it is what gives its chip dots.
	public var objectType: String?
	/// The object's status once looked up; nil when it has none.
	public var status: String?

	public enum Phase: Sendable, Equatable {
		/// Known, or not looked up at all (a chat, an agent, an object that cannot be read now).
		case ready
		/// An object being looked up: the chip keeps the author's words and a grey type dot.
		case loading
		/// An object that is gone.
		case deleted
	}

	/// The link leaves the app (a GitHub pull request, a web address): drawn as a chip with a small arrow,
	/// and a tap opens it at once.
	public var leavesApp: Bool

	public init(
		symbol: String, kindLabel: String, title: String? = nil, phase: Phase = .ready, objectType: String? = nil,
		status: String? = nil, leavesApp: Bool = false
	) {
		self.symbol = symbol
		self.kindLabel = kindLabel
		self.title = title
		self.phase = phase
		self.objectType = objectType
		self.status = status
		self.leavesApp = leavesApp
	}
}

extension EnvironmentValues {
	/// Describes a URL that points inside the app, or nil for an outside link. Called while a view
	/// builds its body, so an implementation that reads observable state re-renders the text when
	/// a title arrives. Supplied by the app root, which knows its own link shapes.
	@Entry public var markdownInternalLinkInfo: (@MainActor (URL) -> MarkdownLinkInfo?)? = nil
}

extension EnvironmentValues {
	/// The preview sheet a tap on an in-app chip opens: the card, Open and Copy link. Returns nil when
	/// the link has none (not an object, not looked up yet), and the tap opens the link as before.
	/// Supplied by the app root, which knows what a link points at.
	@Entry public var markdownChipPreview: (@MainActor (URL) -> AnyView?)? = nil
}

extension EnvironmentValues {
	/// Asks "Open this link?" for an outside address, the way a tap on a chip does. The markdown view sets it for
	/// the sheet it presents, so a button in that sheet (Open on GitHub) can close the sheet and then ask. Nil
	/// elsewhere.
	@Entry public var markdownOpenOutside: (@MainActor (URL) -> Void)? = nil
}

/// How a link that stands alone on its line is drawn.
public enum MarkdownStandaloneLinkStyle {
	/// The card the app supplies for it (an object's card face).
	case card(AnyView)
	/// An inline link, as inside a sentence: a link the message has no room to draw as a card.
	case inline
	/// The thin icon-and-name card.
	case simple
}

extension EnvironmentValues {
	/// Chooses how a link that stands alone on its line is drawn. Nil, as in previews and tests,
	/// draws every internal link as the thin card. Supplied by the app root, which knows what a link
	/// points at; a chat message overrides it, since it places its own cards.
	@Entry public var markdownStandaloneLink: (@MainActor (URL, String?) -> MarkdownStandaloneLinkStyle)? = nil
}

extension EnvironmentValues {
	/// Whether a link alone on its line may draw as a card. On by default; a surface that already sits
	/// in a card (the For You card) turns it off, and the link draws as a chip instead.
	@Entry public var markdownCards: Bool = true
}

/// A link that is the whole of a message or paragraph: `[Title](url)` or a bare address.
public enum MarkdownStandaloneLink {
	public struct Match: Equatable, Sendable {
		public var url: URL
		/// The link's own text, when it has words (not just the address again).
		public var title: String?
	}

	private static let titled = try! NSRegularExpression(pattern: #"^\[([^\]\n]+)\]\(([^)\s]+)\)$"#)
	private static let bare = try! NSRegularExpression(pattern: #"^<?((?:https?|maskin)://[^\s<>]+)>?$"#)

	/// Longest text, in UTF-8 bytes, that can still be a standalone link. A card link is an address and
	/// a short title; anything longer is prose, and running the expressions over it on the main thread
	/// while a view draws was freezing the app.
	static let longestLink = 4096

	/// The starts a standalone link can have: `[title](url)`, `<url>` or an address.
	private static func canStartLink(_ text: Substring) -> Bool {
		guard let first = text.first else { return false }
		return first == "[" || first == "<" || text.hasPrefix("https://") || text.hasPrefix("http://")
			|| text.hasPrefix("maskin://")
	}

	public static func match(_ text: String) -> Match? {
		// utf8.count is constant time for a Swift string, so a long paragraph costs nothing here.
		guard text.utf8.count <= longestLink else { return nil }
		let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
		guard canStartLink(trimmed[...]) else { return nil }
		let whole = NSRange(trimmed.startIndex..., in: trimmed)
		if let m = titled.firstMatch(in: trimmed, range: whole),
			let titleRange = Range(m.range(at: 1), in: trimmed), let urlRange = Range(m.range(at: 2), in: trimmed),
			let url = URL(string: String(trimmed[urlRange]))
		{
			let title = String(trimmed[titleRange]).trimmingCharacters(in: .whitespaces)
			let repeatsAddress = title == url.absoluteString
			return Match(url: url, title: title.isEmpty || repeatsAddress ? nil : title)
		}
		if let m = bare.firstMatch(in: trimmed, range: whole), let urlRange = Range(m.range(at: 1), in: trimmed),
			let url = URL(string: String(trimmed[urlRange]))
		{
			return Match(url: url, title: nil)
		}
		return nil
	}
}

extension MarkdownStandaloneLink {
	/// The paragraph as inline markdown when it is only a link, so it draws as a chip. A bare address
	/// becomes a link whose text is the address, which the chip then replaces with the thing's name.
	/// Nil when the paragraph is anything else.
	public static func chipMarkdown(for text: String) -> String? {
		guard let link = match(text) else { return nil }
		return chipMarkdown(for: text, link: link)
	}

	/// The same, for a paragraph the caller has already matched, so the expressions do not run twice.
	public static func chipMarkdown(for text: String, link: Match) -> String {
		if link.title != nil { return text.trimmingCharacters(in: .whitespacesAndNewlines) }
		let address = link.url.absoluteString
		let destination = address.replacingOccurrences(of: "(", with: "%28").replacingOccurrences(of: ")", with: "%29")
		return "[\(address.replacingOccurrences(of: "]", with: "%5D"))](\(destination))"
	}
}

/// An internal link shown as a thin card: a tinted symbol, the thing's name, and what kind of thing
/// it is. Objects and files have the fuller card face instead (see `markdownStandaloneLink`); this
/// stays for chats, agents and the other links. Tapping opens it in the app through the same
/// handler as any other internal link. A link that leaves the app is a chip instead.
public struct MarkdownLinkCard: View {
	private let url: URL
	private let title: String?
	@Environment(\.markdownInternalLinkInfo) private var linkInfo
	@Environment(\.markdownInternalLinkHandler) private var internalHandler
	@Environment(\.markdownOnInverse) private var onInverse
	@Environment(\.openURL) private var openURL

	public init(url: URL, title: String? = nil) {
		self.url = url
		self.title = title
	}

	public var body: some View {
		if let info = linkInfo?(url) {
			let name = title ?? info.title ?? info.kindLabel
			if info.leavesApp {
				outsideChip(info, name: name)
			} else {
				card(info, name: name)
			}
		}
	}

	private func open() {
		if internalHandler?(url) != true { openURL(url) }
	}

	/// A link that leaves the app: the kind's symbol, the name and a small arrow, in a capsule. The
	/// tap opens it at once.
	private func outsideChip(_ info: MarkdownLinkInfo, name: String) -> some View {
		Button(action: open) {
			HStack(spacing: MaskinSpace.s3) {
				Image(systemName: info.symbol)
					.maskinSymbol(MaskinFontSize.t14, weight: .semibold)
					.accessibilityHidden(true)
				// One line; a name too long for it loses its middle, so the number at the end stays.
				Text(name).maskinText(.subhead).fontWeight(.semibold).lineLimit(1).truncationMode(.middle)
				Image(systemName: "arrow.up.right")
					.maskinSymbol(MaskinFontSize.t11, weight: .semibold)
					.foregroundStyle(onInverse ? MaskinSurface.onInverse.opacity(0.7) : MaskinColor.ink4)
					.accessibilityHidden(true)
				// A GitHub pull request or issue the server has answered for: its state as the status ring, in plain ink.
				if info.objectType == nil, let stage = MarkdownChip.statusStage(for: info.status) {
					if onInverse {
						Text(stage.chipGlyph).foregroundStyle(MaskinSurface.onInverse.opacity(0.7)).accessibilityHidden(true)
					} else if let status = info.status {
						StatusRing(status, size: 14).accessibilityHidden(true)
					}
				}
			}
			// On your own ink bubble the chip takes the bubble's text colour and a see-through fill, like the sentence chip.
			.foregroundStyle(onInverse ? MaskinSurface.onInverse : MaskinColor.ink)
			.padding(.horizontal, MaskinSpace.s5)
			.padding(.vertical, MaskinSpace.s3)
			.background(onInverse ? MaskinSurface.onInverse.opacity(0.16) : MaskinSurface.fill, in: Capsule())
			// The capsule is smaller than a finger; the tap area is not.
			.frame(minHeight: MaskinSpace.touchMin)
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed(.shrink))
		.accessibilityLabel("\(info.kindLabel): \(name)")
		.accessibilityHint("Opens outside Maskin")
	}

	private func card(_ info: MarkdownLinkInfo, name: String) -> some View {
		Button(action: open) {
			HStack(spacing: MaskinSpace.s6) {
				Image(systemName: info.symbol)
					.maskinSymbol(MaskinFontSize.t15, weight: .semibold)
					.foregroundStyle(MaskinColor.ink)
					.frame(width: MaskinSpace.s14, height: MaskinSpace.s14)
					.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.btnLg, style: .continuous))
					.accessibilityHidden(true)
				VStack(alignment: .leading, spacing: 0) {
					Text(name).maskinText(.subhead).fontWeight(.semibold)
						.foregroundStyle(MaskinColor.ink).lineLimit(2).multilineTextAlignment(.leading)
					if name != info.kindLabel {
						Text(info.kindLabel).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					}
				}
				Spacer(minLength: 0)
				Image(systemName: "chevron.right").font(.caption.weight(.semibold))
					.foregroundStyle(MaskinColor.ink5).accessibilityHidden(true)
			}
			.padding(.horizontal, MaskinSpace.s6)
			.padding(.vertical, MaskinSpace.s5)
			.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous))
			.overlay(
				RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
					.strokeBorder(MaskinSurface.line, lineWidth: 1))
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed(.shrink))
		.accessibilityLabel(name == info.kindLabel ? name : "\(name), \(info.kindLabel)")
		.accessibilityHint("Opens in Maskin")
	}
}
