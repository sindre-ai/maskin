import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Text with every occurrence of `query` emphasised.
struct HighlightedText: View {
	let text: String
	let query: String

	var body: some View {
		Text(attributed)
	}

	var attributed: AttributedString {
		var result = AttributedString(text)
		for range in SearchHighlight.ranges(of: query, in: text) {
			guard let lower = AttributedString.Index(range.lowerBound, within: result),
				let upper = AttributedString.Index(range.upperBound, within: result)
			else { continue }
			result[lower..<upper].backgroundColor = MaskinSurface.fillStrong
			result[lower..<upper].foregroundColor = MaskinColor.ink
		}
		return result
	}
}

/// One search hit, the same anatomy as the web row: kind glyph, then three lines (highlighted title,
/// kind and status or sub, one-line snippet), then a short age at the right. People have no age;
/// files show "File" and then kind and size, and no snippet.
struct SearchResultRow: View {
	let result: SearchResult
	let query: String

	var body: some View {
		HStack(alignment: .top, spacing: MaskinSpace.s7) {
			leading
			VStack(alignment: .leading, spacing: MaskinSpace.s2) {
				HighlightedText(text: result.title, query: query)
					.maskinText(.headline)
					.foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
				HStack(spacing: MaskinSpace.s3) {
					if let label = kindLabel { MonoLabel(label) }
					if !result.subtitle.isEmpty {
						Text(result.subtitle).lineLimit(1)
					}
				}
				.maskinText(.caption)
				.foregroundStyle(MaskinColor.ink4)
				if !snippet.isEmpty {
					HighlightedText(text: snippet, query: query)
						.maskinText(.subhead)
						.foregroundStyle(MaskinColor.ink4)
						.lineLimit(1)
				}
			}
			Spacer(minLength: MaskinSpace.s2)
			if showsAge {
				RelativeTime(result.updatedAt, style: .compact)
					.maskinText(.caption)
					.foregroundStyle(MaskinColor.ink4)
					.monospacedDigit()
			}
		}
		.padding(.vertical, MaskinSpace.s2)
		.contentShape(Rectangle())
		.accessibilityElement(children: .combine)
	}

	private var snippet: String {
		SearchHighlight.snippet(of: result.snippet, around: query)
	}

	/// People never show a date (their updated time is a profile edit), and a row with none omits it.
	private var showsAge: Bool { result.kind != .person && result.updatedAt != nil }

	/// The kind word of the web row: Chat, Flow, Agent, Person, Automation, or the item type.
	private var kindLabel: String? {
		switch result.kind {
		case .object: result.isFlow ? L10n.tr("Flow") : result.detail
		case .chat: L10n.tr("Chat")
		case .agent: L10n.tr("Agent")
		case .person: L10n.tr("Person")
		case .automation: L10n.tr("Automation")
		case .file: L10n.tr("File")
		}
	}

	@ViewBuilder private var leading: some View {
		switch result.kind {
		case .object:
			TypeBadge(result.detail ?? "task", style: .tile)
		case .agent:
			ActorAvatar(name: result.title, kind: .agent, seed: result.entityId)
		case .person:
			ActorAvatar(name: result.title, kind: .human, seed: result.entityId)
		case .chat:
			glyph("bubble.left.and.bubble.right")
		case .automation:
			glyph("bolt")
		case .file:
			glyph(fileGlyph)
		}
	}

	/// One glyph per kind of file, the same symbols as the Files list.
	private var fileGlyph: String {
		switch result.fileKind {
		case .image: FileKindIcon.symbol(for: .image)
		case .html: FileKindIcon.symbol(for: .html)
		case .document: FileKindIcon.symbol(for: .pdf)
		case .other, nil: FileKindIcon.symbol(for: .other)
		}
	}

	private func glyph(_ name: String) -> some View {
		Image(systemName: name)
			.maskinSymbol(MaskinFontSize.t16)
			.foregroundStyle(MaskinColor.ink4)
			.frame(width: MaskinSpace.s13, height: MaskinSpace.s13)
			.background(MaskinSurface.cardInset2, in: RoundedRectangle(cornerRadius: MaskinRadius.input))
			.accessibilityHidden(true)
	}
}
