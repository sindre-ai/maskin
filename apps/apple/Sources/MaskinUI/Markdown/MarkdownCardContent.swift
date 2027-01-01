import MaskinDesign
import SwiftUI

/// Markdown in the card look of a file's page, for the body of a card in chat: a 20pt bold title,
/// bold section titles, 13.5pt reading-grey paragraphs and a left aligned ruled table that scrolls
/// sideways. It is `MarkdownContent` with the same link rules (only http(s), mailto and tel survive,
/// an http(s) link in plain words asks first, a chip opens at once), drawn at a smaller scale than `.chat` and `.document`.
public struct MarkdownCardContent: View {
	private let blocks: [MarkdownBlock]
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

	public init(_ markdown: String) {
		blocks = MarkdownParseCache.blocks(for: markdown, hardBreaks: false)
	}

	public var body: some View {
		MarkdownCardBlocks(blocks: blocks)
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

/// The type scale of the card look, in points.
private enum CardType {
	static let body = MaskinTypeface.sans(13.5, relativeTo: .footnote)
	static let title = MaskinTypeface.sans(20, weight: .bold, relativeTo: .title3)
	static let section = MaskinTypeface.sans(15, weight: .bold, relativeTo: .headline)
	static let subsection = MaskinTypeface.sans(13.5, weight: .semibold, relativeTo: .subheadline)
	/// Line height 1.6 on a 13.5pt face: the face's own leading is about 1.2.
	static let bodyLineSpacing: CGFloat = 4.5
}

private struct MarkdownCardBlocks: View {
	let blocks: [MarkdownBlock]

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
				MarkdownCardBlock(block: block)
					.padding(.top, index == 0 ? 0 : Self.gap(after: blocks[index - 1], before: block))
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
	}

	/// A heading binds to what it introduces; a new section gets more room above it.
	static func gap(after previous: MarkdownBlock, before next: MarkdownBlock) -> CGFloat {
		switch (previous, next) {
		case (.heading, _): return 6
		case (_, .heading): return 18
		case (.paragraph, .bulletList), (.paragraph, .orderedList): return 6
		default: return 10
		}
	}
}

private struct MarkdownCardBlock: View {
	let block: MarkdownBlock
	@Environment(\.markdownInternalLinkInfo) private var linkInfo

	var body: some View {
		switch block {
		case .heading(let level, let text):
			heading(level, text)
		case .paragraph(let text):
			paragraph(text)
		case .bulletList(let items):
			VStack(alignment: .leading, spacing: 6) {
				ForEach(Array(items.enumerated()), id: \.offset) { _, item in
					listRow(marker: "\u{2022}", item: item, isBullet: true)
				}
			}
		case .orderedList(let start, let items):
			VStack(alignment: .leading, spacing: 6) {
				ForEach(Array(items.enumerated()), id: \.offset) { index, item in
					listRow(marker: "\(start + index).", item: item)
				}
			}
		case .blockquote(let inner):
			HStack(alignment: .top, spacing: 10) {
				RoundedRectangle(cornerRadius: 1.5, style: .continuous)
					.fill(MaskinColor.ruleStrong)
					.frame(width: 3)
				MarkdownCardBlocks(blocks: inner).foregroundStyle(MaskinColor.ink3)
			}
		case .table(let header, _, let rows):
			MarkdownCardTable(header: header, rows: rows)
		default:
			// Code, charts and rules look as they do on the page.
			MarkdownBlocksView(blocks: [block]).environment(\.markdownStyle, .document)
		}
	}

	private func inline(_ markdown: String, font: Font) -> Text {
		Text(
			MarkdownInline.attributed(
				markdown, base: font, linkInfo: linkInfo.map { info in { info($0) } }, onInverse: false))
	}

	private func heading(_ level: Int, _ text: String) -> some View {
		let font = level == 1 ? CardType.title : (level == 2 ? CardType.section : CardType.subsection)
		return inline(text, font: font)
			.font(font)
			.foregroundStyle(MaskinColor.ink)
			.tracking(level == 1 ? -0.3 : 0)
			.accessibilityAddTraits(.isHeader)
	}

	/// A paragraph that is only a link to something in the app reads as a chip: a card inside a card
	/// is a box in a box.
	private func paragraph(_ text: String) -> some View {
		let shown: String
		if let link = MarkdownStandaloneLink.match(text), linkInfo?(link.url) != nil {
			shown = MarkdownStandaloneLink.chipMarkdown(for: text, link: link)
		} else {
			shown = text
		}
		return inline(shown, font: CardType.body)
			.font(CardType.body)
			.foregroundStyle(MaskinColor.ink2)
			.lineSpacing(CardType.bodyLineSpacing)
	}

	private func listRow(marker: String, item: [MarkdownBlock], isBullet: Bool = false) -> some View {
		let task = isBullet ? MarkdownTask.split(item) : nil
		return HStack(alignment: .firstTextBaseline, spacing: 6) {
			if let task {
				Image(systemName: task.checked ? "checkmark.square.fill" : "square")
					.font(CardType.body)
					.foregroundStyle(task.checked ? MaskinColor.ink : MaskinColor.ink4)
					.frame(minWidth: 14, alignment: .trailing)
					.accessibilityLabel(task.checked ? "Done" : "Not done")
			} else {
				Text(marker)
					.font(CardType.body)
					.foregroundStyle(MaskinColor.ink4)
					.frame(minWidth: 14, alignment: .trailing)
			}
			MarkdownCardBlocks(blocks: task?.blocks ?? item)
		}
	}
}

/// A pipe table in the page's style: left aligned, a hairline under the header and a lighter one
/// between rows, no box around it. It is as wide as its columns need and scrolls sideways when that
/// is wider than the card.
private struct MarkdownCardTable: View {
	let header: [String]
	let rows: [[String]]

	private static let gutter: CGFloat = 16

	private struct Cell: Identifiable {
		let id: Int
		let text: String
		let row: Int
	}

	/// Every row is cut or padded to the header's width, so a short row cannot shift the columns.
	private var cells: [Cell] {
		var result: [Cell] = []
		for (r, row) in ([header] + rows).enumerated() {
			for column in header.indices {
				result.append(Cell(id: result.count, text: row.indices.contains(column) ? row[column] : "", row: r))
			}
		}
		return result
	}

	var body: some View {
		ScrollView(.horizontal, showsIndicators: false) {
			MarkdownCardTableLayout(columns: header.count) {
				ForEach(cells) { cell($0) }
			}
		}
		.scrollBounceBehavior(.basedOnSize, axes: .horizontal)
		.frame(maxWidth: .infinity, alignment: .leading)
		.accessibilityElement(children: .contain)
	}

	private func cell(_ cell: Cell) -> some View {
		let isHeader = cell.row == 0
		let font =
			isHeader
			? MaskinTypeface.sans(11.5, weight: .semibold, relativeTo: .caption)
			: MaskinTypeface.sans(12.5, relativeTo: .footnote)
		return Text(MarkdownInline.attributed(cell.text, base: font))
			.font(font)
			.foregroundStyle(isHeader ? MaskinColor.ink : MaskinColor.ink2)
			.multilineTextAlignment(.leading)
			.fixedSize(horizontal: false, vertical: true)
			.padding(.trailing, Self.gutter)
			.padding(.vertical, 8)
			.frame(maxWidth: .infinity, alignment: .topLeading)
			.overlay(alignment: .bottom) {
				if isHeader { Rectangle().fill(MaskinSurface.line).frame(height: 1) }
			}
			.overlay(alignment: .top) {
				if cell.row > 1 { Rectangle().fill(MaskinSurface.separator).frame(height: 1) }
			}
	}
}

/// Lays `columns` cells per row: a column is its widest cell's natural width (within bounds), a row
/// its tallest cell at that column width. Explicit, because `Grid` mis-measures wrapping cells.
private struct MarkdownCardTableLayout: Layout {
	let columns: Int
	let minColumnWidth: CGFloat = 72
	let maxColumnWidth: CGFloat = 276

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
