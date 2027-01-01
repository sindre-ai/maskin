import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The markdown body of a card in chat, in the page's look and cut at about 12 lines (`lines`) with a fade.
/// Show all opens the rest and Show less closes it. A body that fits shows no link and no fade.
struct LinkedMarkdownBody: View {
	let text: String
	/// How many lines show before the cut: 12 for a card's page, 6 for a handoff row's request.
	var lines: CGFloat = 12
	@State private var expanded = false
	/// The height the whole body wants, measured before it is cut.
	@State private var natural: CGFloat = 0
	@ScaledMetric(relativeTo: .footnote) private var lineHeight: CGFloat = 21.6
	@Environment(\.accessibilityReduceMotion) private var reduceMotion

	private static let fadeHeight: CGFloat = 64

	private var limit: CGFloat { lineHeight * lines }
	/// A body only one line over is shown whole: a link to reveal a single line is worse than the line.
	private var overflows: Bool { natural > limit + lineHeight }
	private var clamped: Bool { overflows && !expanded }

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			MarkdownCardContent(text)
				.fixedSize(horizontal: false, vertical: true)
				.onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { natural = $0 }
				.frame(height: clamped ? limit : nil, alignment: .top)
				.clipped()
				.overlay(alignment: .bottom) {
					if clamped { fade }
				}
			if overflows { toggle }
		}
	}

	private var fade: some View {
		LinearGradient(
			colors: [MaskinSurface.card.opacity(0), MaskinSurface.card], startPoint: .top, endPoint: .bottom
		)
		.frame(height: Self.fadeHeight)
		.allowsHitTesting(false)
		.accessibilityHidden(true)
	}

	private var toggle: some View {
		Button {
			MaskinHaptics.play(.selection)
			if reduceMotion {
				expanded.toggle()
			} else {
				withAnimation(MaskinMotion.standard) { expanded.toggle() }
			}
		} label: {
			Text(expanded ? L10n.tr("Show less") : L10n.tr("Show all"))
				.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: MaskinFontWeight.w650, relativeTo: .footnote))
				.foregroundStyle(MaskinColor.sigInk)
				.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
				.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityHint(expanded ? L10n.tr("Shows fewer lines") : L10n.tr("Shows the whole text"))
	}
}
