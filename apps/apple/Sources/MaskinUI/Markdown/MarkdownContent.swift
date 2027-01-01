import MaskinDesign
import SwiftUI

#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

extension EnvironmentValues {
	/// Offered every tapped markdown link before the web policy applies. Return `true` when the
	/// app took it (a Maskin object/chat link opens in the app instead of the browser). `MaskinUI`
	/// can't know the app's link shapes, so the app root supplies this.
	@Entry public var markdownInternalLinkHandler: (@MainActor (URL) -> Bool)? = nil
}

/// How compact the rendered markdown is. `document` is the reading scale used on files;
/// `description` is an object's description (handoff `specs/8-Objects.md` → Description
/// rendering: every heading 17 / bold, body 16 / 1.5 in the reading grey, paragraph gap 10,
/// list markers `ink5`); `chat` is the tighter scale for a message in a thread (smaller headings,
/// closer blocks, code with a copy header).
public enum MarkdownStyle: Sendable { case document, description, chat }

extension EnvironmentValues {
	@Entry var markdownStyle: MarkdownStyle = .document
	/// Lets rendered markdown be only as wide as its content (a short line in a chat bubble) instead of
	/// filling the width it is offered. Blocks that need the width (code, tables) still take it.
	@Entry public var markdownHugsContent: Bool = false
	/// The markdown sits on an ink surface (your own chat bubble), so text, links and mentions flip
	/// to the on-ink colours instead of ink.
	@Entry public var markdownOnInverse: Bool = false
}

/// Parsed blocks, remembered by source text. A thread re-renders its rows whenever anything in
/// the store changes, and parsing every visible message each time is wasted work.
enum MarkdownParseCache {
	private final class Box: @unchecked Sendable {
		let blocks: [MarkdownBlock]
		init(_ blocks: [MarkdownBlock]) { self.blocks = blocks }
	}

	nonisolated(unsafe) private static let cache: NSCache<NSString, Box> = {
		let cache = NSCache<NSString, Box>()
		cache.countLimit = 300
		return cache
	}()

	/// Sources past this size are parsed each time rather than held (a file preview).
	private static let cacheableUTF8Limit = 20_000

	static func blocks(for source: String, hardBreaks: Bool) -> [MarkdownBlock] {
		guard source.utf8.count <= cacheableUTF8Limit else {
			return MarkdownParser.parse(source, hardBreaks: hardBreaks)
		}
		let key = ((hardBreaks ? "h\u{0}" : "s\u{0}") + source) as NSString
		if let hit = cache.object(forKey: key) { return hit.blocks }
		let blocks = MarkdownParser.parse(source, hardBreaks: hardBreaks)
		cache.setObject(Box(blocks), forKey: key)
		return blocks
	}
}

/// Renders markdown natively. Block structure comes from `MarkdownParser`; inline
/// styling from `AttributedString(markdown:)`, restyled with design tokens.
///
/// The text is untrusted (agents and other people write it), so links are filtered: only
/// http(s), mailto and tel survive, and an http(s) link in plain words asks for confirmation naming its host first (a chip opens at once).
/// A `tel:` link is never taken from the author: a phone number in the text becomes one here, and the
/// system shows its own Call confirmation.
public struct MarkdownContent: View {
	private let blocks: [MarkdownBlock]
	private let style: MarkdownStyle
	@Environment(\.openURL) private var openURL
	@Environment(\.markdownInternalLinkHandler) private var internalLinkHandler
	@Environment(\.markdownChipPreview) private var chipPreview
	@Environment(\.markdownInternalLinkInfo) private var linkInfo
	@Environment(\.canPlaceCalls) private var canPlaceCalls
	@Environment(\.showToast) private var showToast
	@State private var pending: URL?
	@State private var preview: ChipPreview?

	private struct ChipPreview: Identifiable {
		let id = UUID()
		let content: AnyView
	}

	/// - Parameter hardBreaks: keep every line break (what a person typed in a chat message).
	public init(_ markdown: String, style: MarkdownStyle = .document, hardBreaks: Bool = false) {
		blocks = MarkdownParseCache.blocks(for: markdown, hardBreaks: hardBreaks)
		self.style = style
	}

	public var body: some View {
		MarkdownBlocksView(blocks: blocks)
			.environment(\.markdownStyle, style)
			.environment(
				\.openURL,
				OpenURLAction { url in
					if let content = chipPreview?(url) {
						preview = ChipPreview(content: content)
						return .handled
					}
					if internalLinkHandler?(url) == true { return .handled }
					switch MarkdownLinkPolicy.decision(for: url, isChip: linkInfo?(url)?.leavesApp == true) {
					case .open:
						// A phone number where this device cannot call (iPad without iPhone calling, Mac): copy it.
						if url.scheme?.lowercased() == "tel", !canPlaceCalls {
							MarkdownClipboard.copy(PhoneNumberLink.dialString(of: url))
							showToast?(MaskinWording.tr("Copied"))
							return .handled
						}
						return .systemAction
					case .confirm: pending = url; return .handled
					case .reject: return .discarded
					}
				}
			)
			.sheet(item: $preview) { shown in
				shown.content.environment(\.markdownOpenOutside, { @MainActor url in pending = url })
			}
			.confirmationDialog(
				"Open this link?", isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
				titleVisibility: .visible, presenting: pending
			) { url in
				Button("Open \(MarkdownLinkPolicy.host(of: url) ?? "link")") { openURL(url) }
			} message: { url in
				Text(url.absoluteString)
			}
	}
}

/// How a comment marks an `@mention` for the renderer: `[@Name](mention:<actor id>)`.
public enum MarkdownMention {
	public static let scheme = "mention"
}

/// What may happen when a link in untrusted markdown is tapped.
enum MarkdownLinkPolicy {
	enum Decision: Equatable { case open, confirm, reject }

	/// - Parameter isChip: the link is drawn as an outside chip (GitHub, a web address). A tap on it opens at
	///   once, as on the web; words a sender linked still ask first.
	static func decision(for url: URL, isChip: Bool = false) -> Decision {
		switch url.scheme?.lowercased() {
		case "mailto": return url.absoluteString.count > "mailto:".count ? .open : .reject
		case "tel": return PhoneNumberLink.isDialable(String(url.absoluteString.dropFirst("tel:".count))) ? .open : .reject
		case "http", "https": return host(of: url) == nil ? .reject : (isChip ? .open : .confirm)
		default: return .reject
		}
	}

	static func host(of url: URL) -> String? {
		guard let host = url.host(percentEncoded: false), !host.isEmpty else { return nil }
		return host
	}
}

struct MarkdownBlocksView: View {
	let blocks: [MarkdownBlock]
	@Environment(\.markdownStyle) private var style
	@Environment(\.markdownHugsContent) private var hugsContent

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
				MarkdownBlockView(block: block)
					.padding(.top, index == 0 ? 0 : Self.gap(after: blocks[index - 1], before: block, style: style))
			}
		}
		.frame(maxWidth: hugsContent ? nil : .infinity, alignment: .leading)
	}

	/// Space between two neighbouring blocks. The reading scale is one even rhythm; in a chat
	/// message a heading binds to what it introduces and a list sits close under its lead-in.
	static func gap(after previous: MarkdownBlock, before next: MarkdownBlock, style: MarkdownStyle) -> CGFloat {
		if style == .description { return MaskinSpace.s5 }
		guard style == .chat else { return MaskinSpace.s7 }
		switch (previous, next) {
		case (.heading, _): return MaskinSpace.s3
		case (_, .heading): return MaskinSpace.s7
		case (.paragraph, .bulletList), (.paragraph, .orderedList): return MaskinSpace.s4
		default: return MaskinSpace.s6
		}
	}
}

private struct MarkdownBlockView: View {
	let block: MarkdownBlock
	@Environment(\.markdownStyle) private var style
	@Environment(\.markdownInternalLinkInfo) private var linkInfo
	@Environment(\.markdownStandaloneLink) private var standaloneLink
	@Environment(\.markdownCards) private var cards
	@Environment(\.markdownOnInverse) private var onInverse

	private var primary: Color { onInverse ? MaskinSurface.onInverse : MaskinColor.ink }

	private func paragraph(_ text: String) -> some View {
		inline(text, base: MaskinTextRole.body.font)
			.maskinText(.body)
			// A message is read, so its body is full ink; documents keep the softer reading grey.
			.foregroundStyle(onInverse || style == .chat ? primary : MaskinColor.ink2)
			.lineSpacing(style == .description ? MaskinSpace.s4 : MaskinSpace.s2)
	}

	var body: some View {
		switch block {
		case .heading(let level, let text):
			inline(text, base: headingFont(level))
				.font(headingFont(level))
				.foregroundStyle(primary)
				.padding(.top, level <= 2 && style == .document ? MaskinSpace.s2 : 0)
				.accessibilityAddTraits(.isHeader)
		case .paragraph(let text):
			if let link = MarkdownStandaloneLink.match(text), linkInfo?(link.url) != nil {
				if cards {
					// A paragraph that is only an internal link reads as a card, not an underlined address.
					switch standaloneLink?(link.url, link.title) ?? .simple {
					case .card(let card): card
					case .simple: MarkdownLinkCard(url: link.url, title: link.title)
					case .inline: paragraph(text)
					}
				} else {
					// Cards are off here (a card inside a card is a box in a box): the link is a chip.
					paragraph(MarkdownStandaloneLink.chipMarkdown(for: text, link: link))
				}
			} else {
				paragraph(text)
			}
		case .bulletList(let items):
			VStack(alignment: .leading, spacing: MaskinSpace.s3) {
				ForEach(Array(items.enumerated()), id: \.offset) { _, item in
					listRow(marker: "\u{2022}", item: item, isBullet: true)
				}
			}
		case .orderedList(let start, let items):
			VStack(alignment: .leading, spacing: MaskinSpace.s3) {
				ForEach(Array(items.enumerated()), id: \.offset) { index, item in
					listRow(marker: "\(start + index).", item: item)
				}
			}
		case .blockquote(let inner):
			HStack(alignment: .top, spacing: MaskinSpace.s5) {
				RoundedRectangle(cornerRadius: MaskinRadius.tag, style: .continuous)
					.fill(MaskinColor.ruleStrong)
					.frame(width: MaskinSpace.s2)
				MarkdownBlocksView(blocks: inner).foregroundStyle(onInverse ? primary.opacity(0.8) : MaskinColor.ink3)
			}
		case .codeBlock(let language, let code):
			if language?.lowercased() == "chart" {
				MarkdownChartBlock(source: code)
			} else {
				MarkdownCodeBlock(language: language, code: code, showsHeader: style == .chat)
			}
		case .table(let header, let alignments, let rows):
			MarkdownTable(header: header, alignments: alignments, rows: rows)
		case .thematicBreak:
			Rectangle().fill(MaskinSurface.line).frame(height: 1)
		}
	}

	private func listRow(marker: String, item: [MarkdownBlock], isBullet: Bool = false) -> some View {
		let task = isBullet ? MarkdownTask.split(item) : nil
		return HStack(alignment: .firstTextBaseline, spacing: style == .description ? MaskinSpace.s5 : MaskinSpace.s4) {
			if let task {
				Image(systemName: task.checked ? "checkmark.square.fill" : "square")
					.maskinText(.body)
					.foregroundStyle(task.checked ? primary : MaskinColor.ink4)
					.frame(minWidth: MaskinSpace.s8, alignment: .trailing)
					.accessibilityLabel(task.checked ? "Done" : "Not done")
			} else {
				Text(marker).maskinText(.body)
					.foregroundStyle(onInverse ? primary.opacity(0.7) : (style == .description ? MaskinColor.ink5 : MaskinColor.ink4))
					.frame(minWidth: MaskinSpace.s8, alignment: .trailing)
			}
			MarkdownBlocksView(blocks: task?.blocks ?? item)
		}
	}

	private func headingFont(_ level: Int) -> Font {
		if style == .description {
			// A description's headings are labels inside a card, one size for every level.
			return MaskinTypeface.sans(MaskinFontSize.t17, weight: .bold, relativeTo: .headline)
		}
		if style == .chat {
			// A heading inside a message is a label, not a page title.
			switch level {
			case 1: return MaskinTypeface.sans(MaskinFontSize.t17, weight: .bold, relativeTo: .headline)
			case 2: return MaskinTypeface.sans(MaskinFontSize.t16, weight: .bold, relativeTo: .body)
			default: return MaskinTypeface.sans(MaskinFontSize.t15, weight: .semibold, relativeTo: .subheadline)
			}
		}
		return switch level {
		case 1: MaskinTypeface.sans(MaskinFontSize.t22, weight: .bold, relativeTo: .title2)
		case 2: MaskinTypeface.sans(MaskinFontSize.t19, weight: .bold, relativeTo: .title3)
		case 3: MaskinTypeface.sans(MaskinFontSize.t17, weight: .semibold, relativeTo: .headline)
		default: MaskinTypeface.sans(MaskinFontSize.t15, weight: .semibold, relativeTo: .subheadline)
		}
	}

	private func inline(_ markdown: String, base: Font) -> Text {
		Text(
			MarkdownInline.attributed(
				markdown, base: base, linkInfo: linkInfo.map { info in { info($0) } }, onInverse: onInverse))
	}
}

/// A `- [ ]` / `- [x]` list item: whether it is ticked, and the item with its marker removed.
enum MarkdownTask {
	static func split(_ item: [MarkdownBlock]) -> (checked: Bool, blocks: [MarkdownBlock])? {
		guard case .paragraph(let text)? = item.first else { return nil }
		let checked: Bool
		if text.hasPrefix("[ ] ") || text == "[ ]" {
			checked = false
		} else if text.hasPrefix("[x] ") || text.hasPrefix("[X] ") || text == "[x]" || text == "[X]" {
			checked = true
		} else {
			return nil
		}
		var rest = item
		rest[0] = .paragraph(String(text.dropFirst(4)))
		return (checked, rest)
	}
}

public enum MarkdownClipboard {
	public static func copy(_ string: String) {
		// Watch and TV have no general pasteboard: Copy is a no-op there.
		#if os(iOS)
		UIPasteboard.general.string = string
		#elseif os(macOS)
		NSPasteboard.general.clearContents()
		NSPasteboard.general.setString(string, forType: .string)
		#endif
	}
}

/// Fenced code. In a chat message it carries a header with the language and a Copy button; on
/// a document page it is the bare block. Wide lines scroll sideways; code that fits does not
/// sit inside a scroll view at all.
private struct MarkdownCodeBlock: View {
	let language: String?
	let code: String
	let showsHeader: Bool
	@State private var copied = false

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			if showsHeader { header }
			ViewThatFits(in: .horizontal) {
				codeText.fixedSize(horizontal: true, vertical: true)
				ScrollView(.horizontal, showsIndicators: false) { codeText.fixedSize(horizontal: true, vertical: true) }
			}
			.frame(maxWidth: .infinity, alignment: .leading)
		}
		.background(MaskinSurface.cardInset2, in: RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous))
		.overlay(
			RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
				.strokeBorder(MaskinSurface.line, lineWidth: showsHeader ? 1 : 0)
		)
		.clipShape(RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous))
	}

	private var codeText: some View {
		Text(SyntaxHighlightCache.attributed(code, language: language))
			.maskinText(.mono)
			.foregroundStyle(MaskinColor.ink2)
			.padding(.horizontal, MaskinSpace.s7)
			.padding(.vertical, showsHeader ? MaskinSpace.s5 : MaskinSpace.s7)
			#if os(iOS) || os(macOS)
			.textSelection(.enabled)
			#endif
	}

	private var header: some View {
		HStack(spacing: MaskinSpace.s4) {
			Text((language ?? MaskinWording.tr("code")).uppercased())
				.maskinText(.microLabel).foregroundStyle(MaskinColor.ink4).lineLimit(1)
			Spacer(minLength: 0)
			Button {
				MarkdownClipboard.copy(code)
				MaskinHaptics.play(.selection)
				copied = true
				Task {
					try? await Task.sleep(for: .seconds(1.6))
					copied = false
				}
			} label: {
				Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
					.maskinText(.caption)
					.foregroundStyle(copied ? MaskinColor.ink : MaskinColor.ink3)
					.padding(.horizontal, MaskinSpace.s4)
					.frame(minHeight: MaskinSpace.s14 + MaskinSpace.s2)
					.contentShape(Rectangle())
			}
			.buttonStyle(.maskinPressed)
			.accessibilityLabel(copied ? "Code copied" : "Copy code")
		}
		.padding(.leading, MaskinSpace.s7)
		.padding(.trailing, MaskinSpace.s3)
		.overlay(alignment: .bottom) { Rectangle().fill(MaskinSurface.line).frame(height: 1) }
	}
}

/// A pipe table. Every column is as wide as its widest cell (a cell wraps past `maxCellWidth`),
/// every row as tall as its tallest wrapped cell, and the table scrolls sideways when it is wider
/// than the message. Columns never share out the message's width between them: that squeezes the
/// first column until words break mid-way. (`Grid` and a hugging `ViewThatFits` were tried; both
/// mis-measured wrapping cells, clipping or overlapping them, so layout is explicit.)
private struct MarkdownTable: View {
	let header: [String]
	let alignments: [MarkdownColumnAlignment]
	let rows: [[String]]

	private static let maxCellWidth: CGFloat = 260
	private static let minCellWidth: CGFloat = 56
	private static let cellPadding = MaskinSpace.s6

	private struct Cell: Identifiable {
		let id: Int
		let text: String
		let row: Int
		let column: Int
	}

	private var cells: [Cell] {
		let all = [header] + rows
		var result: [Cell] = []
		for (r, row) in all.enumerated() {
			for (c, text) in row.enumerated() { result.append(Cell(id: result.count, text: text, row: r, column: c)) }
		}
		return result
	}

	var body: some View {
		ScrollView(.horizontal, showsIndicators: false) {
			MarkdownTableLayout(
				columns: header.count, minColumnWidth: Self.minCellWidth + Self.cellPadding * 2,
				maxColumnWidth: Self.maxCellWidth + Self.cellPadding * 2
			) {
				ForEach(cells) { cell($0) }
			}
			.clipShape(RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous))
			.overlay(
				RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
					.strokeBorder(MaskinSurface.line, lineWidth: 1)
			)
		}
		.scrollBounceBehavior(.basedOnSize, axes: .horizontal)
		.frame(maxWidth: .infinity, alignment: .leading)
		.accessibilityElement(children: .contain)
	}

	private func cell(_ cell: Cell) -> some View {
		let isHeader = cell.row == 0
		let alignment = alignments.indices.contains(cell.column) ? alignments[cell.column] : .leading
		let font = isHeader
			? MaskinTypeface.sans(MaskinFontSize.t14, weight: .semibold, relativeTo: .subheadline)
			: MaskinTypeface.sans(MaskinFontSize.t14, relativeTo: .subheadline)
		return Text(MarkdownInline.attributed(cell.text, base: font))
			.font(font)
			.foregroundStyle(isHeader ? MaskinColor.ink : MaskinColor.ink2)
			.multilineTextAlignment(alignment.text)
			.fixedSize(horizontal: false, vertical: true)
			.padding(.horizontal, Self.cellPadding)
			.padding(.vertical, MaskinSpace.s4)
			// Fills the column the layout gives it, so narrower cells align inside it.
			.frame(maxWidth: .infinity, alignment: alignment.frame)
			.background(isHeader ? MaskinSurface.cardInset2 : Color.clear)
			.overlay(alignment: .top) {
				if !isHeader { Rectangle().fill(MaskinSurface.line).frame(height: 1) }
			}
	}
}

/// Lays `columns` cells per row: a column is its widest cell's natural width (within bounds), a
/// row its tallest cell at that column width.
private struct MarkdownTableLayout: Layout {
	let columns: Int
	let minColumnWidth: CGFloat
	let maxColumnWidth: CGFloat

	struct Metrics {
		var widths: [CGFloat] = []
		var heights: [CGFloat] = []
	}

	func makeCache(subviews: Subviews) -> Metrics { Metrics() }

	private func metrics(_ subviews: Subviews, _ cache: inout Metrics) -> Metrics {
		if !cache.widths.isEmpty || columns <= 0 { return cache }
		var widths = [CGFloat](repeating: minColumnWidth, count: columns)
		for (index, view) in subviews.enumerated() {
			let natural = view.sizeThatFits(.unspecified).width
			widths[index % columns] = max(widths[index % columns], min(natural, maxColumnWidth))
		}
		var heights = [CGFloat](repeating: 0, count: (subviews.count + columns - 1) / columns)
		for (index, view) in subviews.enumerated() {
			let height = view.sizeThatFits(ProposedViewSize(width: widths[index % columns], height: nil)).height
			heights[index / columns] = max(heights[index / columns], height)
		}
		cache = Metrics(widths: widths, heights: heights)
		return cache
	}

	func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Metrics) -> CGSize {
		let m = metrics(subviews, &cache)
		return CGSize(width: m.widths.reduce(0, +), height: m.heights.reduce(0, +))
	}

	func placeSubviews(
		in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Metrics
	) {
		let m = metrics(subviews, &cache)
		var y = bounds.minY
		for row in m.heights.indices {
			var x = bounds.minX
			for column in 0..<columns {
				let index = row * columns + column
				if index < subviews.count {
					subviews[index].place(
						at: CGPoint(x: x, y: y), anchor: .topLeading,
						proposal: ProposedViewSize(width: m.widths[column], height: m.heights[row]))
				}
				x += m.widths[column]
			}
			y += m.heights[row]
		}
	}
}

private extension MarkdownColumnAlignment {
	var text: TextAlignment {
		switch self {
		case .leading: .leading
		case .center: .center
		case .trailing: .trailing
		}
	}
	var frame: Alignment {
		switch self {
		case .leading: .topLeading
		case .center: .top
		case .trailing: .topTrailing
		}
	}
	var horizontal: HorizontalAlignment {
		switch self {
		case .leading: .leading
		case .center: .center
		case .trailing: .trailing
		}
	}
}

/// Inline markdown → `AttributedString`, restyled with tokens. Falls back to the raw text.
///
/// Bold / italic are applied as explicit fonts derived from `base` rather than left as
/// `inlinePresentationIntent`: SwiftUI does not reliably apply those intents on top of a
/// custom (`Font.custom`) font, so `**bold**` rendered as regular weight.
enum MarkdownInline {
	/// - Parameter linkInfo: describes a URL that points inside the app (nil for an outside one), so
	///   an internal link can be drawn as a chip carrying the thing's name.
	static func attributed(
		_ markdown: String, base: Font, linkInfo: ((URL) -> MarkdownLinkInfo?)? = nil,
		onInverse: Bool = false
	) -> AttributedString {
		// A row's body runs again on every store change; the markdown read, the run walk and the phone
		// number scan below are the cost of a long message (Sentry MASKIN-IOS-1S). Text that no
		// `linkInfo` answer shaped looks the same each time, so it is remembered.
		let key = InlineCache.Key(markdown: markdown, base: base, onInverse: onInverse)
		if let hit = InlineCache.value(for: key) { return hit }
		var consultedLinkInfo = false
		let result = build(markdown, base: base, onInverse: onInverse) { url in
			consultedLinkInfo = true
			return linkInfo?(url)
		}
		if !consultedLinkInfo { InlineCache.store(result, for: key) }
		return result
	}

	/// Remembers inline results that do not depend on the app's link lookup (no link into the app in
	/// the text), by source text, font and surface. Sources past the size limit are built each time.
	private enum InlineCache {
		final class Key: NSObject {
			let markdown: String
			let base: Font
			let onInverse: Bool
			init(markdown: String, base: Font, onInverse: Bool) {
				self.markdown = markdown
				self.base = base
				self.onInverse = onInverse
			}
			override var hash: Int {
				var hasher = Hasher()
				hasher.combine(markdown)
				hasher.combine(base)
				hasher.combine(onInverse)
				return hasher.finalize()
			}
			override func isEqual(_ object: Any?) -> Bool {
				guard let other = object as? Key else { return false }
				return onInverse == other.onInverse && base == other.base && markdown == other.markdown
			}
		}

		final class Box: @unchecked Sendable {
			let value: AttributedString
			init(_ value: AttributedString) { self.value = value }
		}

		nonisolated(unsafe) private static let cache: NSCache<Key, Box> = {
			let cache = NSCache<Key, Box>()
			cache.countLimit = 300
			return cache
		}()

		private static let cacheableUTF8Limit = 20_000

		static func value(for key: Key) -> AttributedString? {
			guard key.markdown.utf8.count <= cacheableUTF8Limit else { return nil }
			return cache.object(forKey: key)?.value
		}

		static func store(_ value: AttributedString, for key: Key) {
			guard key.markdown.utf8.count <= cacheableUTF8Limit else { return }
			cache.setObject(Box(value), forKey: key)
		}
	}

	/// The markdown read alone, by source text. A text with a link into the app is never remembered above (its
	/// look depends on the app's link lookup), so its body ran the parser again on every change; the parse
	/// itself does not depend on that lookup, so it is remembered here (Sentry MASKIN-IOS-21, 25).
	enum ParseCache {
		final class Box: @unchecked Sendable {
			let value: AttributedString?
			init(_ value: AttributedString?) { self.value = value }
		}

		nonisolated(unsafe) private static let cache: NSCache<NSString, Box> = {
			let cache = NSCache<NSString, Box>()
			cache.countLimit = 300
			return cache
		}()

		/// Whether the read of `markdown` is remembered (tests pin that a text with an app link is).
		static func remembers(_ markdown: String) -> Bool { cache.object(forKey: markdown as NSString) != nil }

		static func parsed(_ markdown: String) -> AttributedString? {
			let key = markdown as NSString
			let cacheable = markdown.utf8.count <= 20_000
			if cacheable, let hit = cache.object(forKey: key) { return hit.value }
			let value = try? AttributedString(
				markdown: markdown, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
			if cacheable { cache.setObject(Box(value), forKey: key) }
			return value
		}
	}

	private static func build(
		_ markdown: String, base: Font, onInverse: Bool, linkInfo: (URL) -> MarkdownLinkInfo?
	) -> AttributedString {
		let linkColor = onInverse ? MaskinSurface.onInverse : MaskinColor.ink
		guard var attr = ParseCache.parsed(markdown) else { return AttributedString(markdown) }
		// Internal links shown by name, or as a chip with dots: edits to make once the runs are read.
		var edits: [(range: Range<AttributedString.Index>, edit: Edit)] = []
		for run in attr.runs {
			let intent = run.inlinePresentationIntent ?? []
			if intent.contains(.code) {
				attr[run.range].font = MaskinTypeface.mono(MaskinFontSize.t14, relativeTo: .body)
				attr[run.range].backgroundColor = MaskinSurface.fill
			} else if intent.contains(.stronglyEmphasized) || intent.contains(.emphasized) {
				var font = base
				if intent.contains(.stronglyEmphasized) { font = font.bold() }
				if intent.contains(.emphasized) { font = font.italic() }
				attr[run.range].font = font
			}
			if intent.contains(.strikethrough) { attr[run.range].strikethroughStyle = .single }
			if run.link?.scheme == MarkdownMention.scheme {
				// An @mention: emphasised, never tappable.
				attr[run.range].link = nil
				attr[run.range].foregroundColor = onInverse ? MaskinPatina.mentionOnInverse : MaskinColor.sigInk
				attr[run.range].font = base.weight(.semibold)
			} else if let link = run.link, let info = linkInfo(link) {
				// A link into the app: a tinted chip, no underline, opened in the app.
				let visible = String(attr[run.range].characters).trimmingCharacters(in: .whitespaces)
				let isAddress = visible == link.absoluteString || visible.hasPrefix("http") || visible.hasPrefix("maskin:")
				if let chip = chip(
					for: link, info: info, visible: visible, isAddress: isAddress, base: base, onInverse: onInverse)
				{
					edits.append((run.range, .chip(chip)))
					continue
				}
				attr[run.range].foregroundColor = linkColor
				attr[run.range].backgroundColor = onInverse ? MaskinSurface.onInverse.opacity(0.16) : MaskinSurface.fill
				attr[run.range].font = base.weight(.semibold)
				attr[run.range].underlineStyle = nil
				// A link that leaves the app ends in a small arrow (a text glyph: a symbol cannot sit in a link).
				let arrow = info.leavesApp ? "\u{00A0}\u{2197}\u{FE0E}" : ""
				if isAddress {
					edits.append((run.range, .text((info.title ?? info.kindLabel) + arrow)))
				} else if !arrow.isEmpty {
					edits.append((run.range, .text(String(attr[run.range].characters) + arrow)))
				}
			} else if let link = run.link, link.scheme?.lowercased() == "tel" || MarkdownLinkPolicy.decision(for: link) == .reject {
				// An author's tel: link, sms:, facetime:, maskin:// ...: shown as plain text, never tappable.
				// (A phone number in the text is linked below, from what it says.)
				attr[run.range].link = nil
			} else if run.link != nil {
				attr[run.range].foregroundColor = linkColor
				attr[run.range].underlineStyle = .single
			}
		}
		// Back to front, so earlier ranges stay valid while text changes length.
		for (range, edit) in edits.reversed() {
			switch edit {
			case .text(let text): attr.characters.replaceSubrange(range, with: text)
			case .chip(let chip): attr.replaceSubrange(range, with: chip)
			}
		}
		linkPhoneNumbers(in: &attr, color: linkColor)
		return attr
	}

	/// A phone number in plain prose becomes a `tel:` link in the same style as any other link. Text that is
	/// already a link, and inline code, is left as it is.
	private static func linkPhoneNumbers(in attr: inout AttributedString, color: Color) {
		// Scan only prose: link text (bare URLs full of ids and digits) and inline code are masked with a
		// letter, one per character so the ranges still line up. The detector is the cost of a message row.
		// Most text has no run of digits long enough for a number: skip the walk below for it.
		guard PhoneNumberLink.hasPhoneSizedDigitRun(String(attr.characters)) else { return }
		var scan = ""
		for run in attr.runs {
			let skip = run.link != nil || (run.inlinePresentationIntent ?? []).contains(.code)
			let piece = String(attr[run.range].characters)
			scan += skip ? String(repeating: "x", count: piece.count) : piece
		}
		let text = scan
		let found = PhoneNumberLink.matches(in: text)
		guard !found.isEmpty else { return }
		// Back to front, so earlier ranges stay valid.
		for match in found.reversed() {
			guard let range = Range(match.range, in: text), let url = PhoneNumberLink.url(for: match.number) else { continue }
			let start = attr.characters.index(attr.characters.startIndex, offsetBy: text.distance(from: text.startIndex, to: range.lowerBound))
			let end = attr.characters.index(start, offsetBy: text.distance(from: range.lowerBound, to: range.upperBound))
			let taken = attr[start..<end].runs.contains { $0.link != nil || ($0.inlinePresentationIntent ?? []).contains(.code) }
			if taken { continue }
			attr[start..<end].link = url
			attr[start..<end].foregroundColor = color
			attr[start..<end].underlineStyle = .single
		}
	}

	private enum Edit {
		/// Swap the words, keep the run's look.
		case text(String)
		/// Swap the whole run for a finished chip.
		case chip(AttributedString)
	}

	/// An object link as a chip with a type glyph, its short name and a status ring, or as plain
	/// "Deleted object" text when it is gone. Nil for any other link, which keeps the plain tinted chip.
	/// Loading keeps the author's words behind a grey dot (a text run cannot pulse).
	private static func chip(
		for link: URL, info: MarkdownLinkInfo, visible: String, isAddress: Bool, base: Font, onInverse: Bool
	) -> AttributedString? {
		let onInk = MaskinSurface.onInverse.opacity(0.7)
		if info.phase == .deleted {
			var gone = AttributedString(MaskinWording.tr("Deleted {{kind}}", ["kind": info.kindLabel.lowercased()]))
			gone.font = base.italic()
			gone.foregroundColor = onInverse ? onInk : MaskinColor.ink4
			return gone
		}
		// A GitHub pull request or issue whose state is known: its short name, the arrow, then the state's status ring.
		if info.leavesApp, info.objectType == nil, info.phase == .ready,
			let stage = MarkdownChip.statusStage(for: info.status)
		{
			let name = isAddress || visible.isEmpty ? (info.title ?? info.kindLabel) : visible
			let ink = onInverse ? MaskinSurface.onInverse : MaskinColor.ink
			let tint = onInverse ? MaskinSurface.onInverse.opacity(0.16) : MaskinSurface.fill
			let ringFont = base.weight(.regular)
			func piece(_ text: String, color: Color, font: Font, raised: Bool = false) -> AttributedString {
				var run = AttributedString(text)
				run.link = link
				run.foregroundColor = color
				run.backgroundColor = tint
				run.font = font
				run.underlineStyle = nil
				if raised { run.baselineOffset = MaskinSpace.s1 }
				return run
			}
			var chip = piece(name + "\u{00A0}\u{2197}\u{FE0E} ", color: ink, font: base.weight(.semibold))
			// The ring as the one character of its stage, ink or muted like the ring, never a state tone.
			chip.append(piece(stage.chipGlyph, color: onInverse ? onInk : stage.color, font: ringFont))
			return chip
		}
		guard info.phase == .loading || info.objectType != nil else { return nil }

		let name: String
		if info.objectType != nil, let title = info.title {
			name = MarkdownChip.shortName(title)
		} else if isAddress || visible.isEmpty {
			name = info.title.map(MarkdownChip.shortName) ?? info.kindLabel
		} else {
			name = visible
		}
		let typeColor = onInverse ? onInk : info.objectType.map(MaskinObjectType.chipGlyphColor(for:)) ?? MaskinColor.ink5
		let statusStage = MarkdownChip.statusStage(for: info.status)
		let tint = onInverse ? MaskinSurface.onInverse.opacity(0.16) : MaskinSurface.fill
		let ink = onInverse ? MaskinSurface.onInverse : MaskinColor.ink
		let nameFont = base.weight(.semibold)
		let dotFont = MaskinTypeface.sans(MaskinFontSize.t10, relativeTo: .caption2)
		let ringFont = base.weight(.regular)

		func piece(_ text: String, color: Color, font: Font, raised: Bool = false) -> AttributedString {
			var run = AttributedString(text)
			run.link = link
			run.foregroundColor = color
			run.backgroundColor = tint
			run.font = font
			run.underlineStyle = nil
			if raised { run.baselineOffset = MaskinSpace.s1 }
			return run
		}

		// The type glyph first, in the type's colour, as the web chip's icon. A chip still loading has no type: the dot.
		var chip = piece(info.objectType.map(MaskinObjectType.chipGlyph(for:)) ?? "\u{25CF}", color: typeColor, font: dotFont, raised: true)
		chip.append(piece(" " + name, color: ink, font: nameFont))
		if info.objectType != nil, let statusStage {
			// The status ring, as the one character of its stage: a run of text cannot hold the
			// view the cards use. Ink or muted like the ring, never a status tone.
			chip.append(piece(" ", color: ink, font: nameFont))
			chip.append(piece(statusStage.chipGlyph, color: onInverse ? onInk : statusStage.color, font: ringFont))
		}
		return chip
	}
}

#Preview("Markdown — light") { MarkdownGallery().preferredColorScheme(.light) }
#Preview("Markdown — dark") { MarkdownGallery().preferredColorScheme(.dark) }

private struct MarkdownGallery: View {
	private static let sample = """
		# Weekly brief
		Three things changed: **pricing** moved, the `onboarding` flow was *simplified*, and [the report](https://maskin.io) is live.

		## Decisions
		- Approve the pricing change
		- Hold the launch
		  - until legal signs off
		1. First
		2. Second

		> Customers keep asking for export.

		```swift
		let x = 42
		```

		---
		"""
	var body: some View {
		ScrollView { MarkdownContent(Self.sample).padding(MaskinSpace.s9) }
			.background(MaskinSurface.grouped)
	}
}
