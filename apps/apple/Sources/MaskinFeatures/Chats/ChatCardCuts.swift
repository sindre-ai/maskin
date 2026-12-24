import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// A draft's text cut after about 12 lines, faded into the surface it sits on, with Show all and
/// Show less when there is more. A draft that fits shows in full with no
/// button. The full height is measured from the content itself, so no character count stands in for
/// the layout. The cut is a clip: the editor inside keeps all of its text.
struct DraftCut<Content: View>: View {
	/// Lines shown while cut. The same 12 as the web's draft card.
	static var lines: Int { 12 }

	let fade: Color
	/// Told whether some of the text is still hidden behind Show all (true) or all of it is shown
	/// (false), so a card can hold Approve until the whole text has been opened.
	var onUnread: (Bool) -> Void = { _ in }
	@ViewBuilder let content: Content
	@State private var expanded = false
	@State private var fullHeight: CGFloat = 0
	@ScaledMetric(relativeTo: .body) private var fontSize = MaskinFontSize.t15
	@Environment(\.accessibilityReduceMotion) private var reduceMotion

	/// One line of the 15pt draft text: its height and the editor's line spacing.
	private var lineHeight: CGFloat { fontSize * 1.2 + MaskinSpace.s2 }
	private var cutHeight: CGFloat { lineHeight * CGFloat(Self.lines) + MaskinSpace.s4 * 2 }
	/// Cut only when more than one extra line would be hidden, so a draft a hair over 12 lines is not cut.
	private var isCut: Bool { fullHeight > cutHeight + lineHeight }

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			content
				.fixedSize(horizontal: false, vertical: true)
				.onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { fullHeight = $0 }
				.frame(maxHeight: isCut && !expanded ? cutHeight : nil, alignment: .top)
				.clipped()
				.overlay(alignment: .bottom) {
					if isCut && !expanded {
						LinearGradient(colors: [fade.opacity(0), fade], startPoint: .top, endPoint: .bottom)
							.frame(height: MaskinSpace.s11)
							.allowsHitTesting(false)
					}
				}
			if isCut {
				CutToggle(expanded: expanded, reduceMotion: reduceMotion) { expanded.toggle() }
			}
		}
		.onChange(of: isCut && !expanded, initial: true) { _, unread in onUnread(unread) }
	}
}

/// "Show all" / "Show less" under cut text: a 44pt target with a chevron.
struct CutToggle: View {
	let expanded: Bool
	let reduceMotion: Bool
	let action: () -> Void

	var body: some View {
		Button {
			MaskinHaptics.play(.light)
			if reduceMotion { action() } else { withAnimation(MaskinMotion.standard) { action() } }
		} label: {
			HStack(spacing: MaskinSpace.s3) {
				Text(expanded ? L10n.tr("Show less") : L10n.tr("Show all"))
				Image(systemName: "chevron.down").maskinSymbol(MaskinFontSize.t12, weight: .semibold)
					.rotationEffect(.degrees(expanded ? 180 : 0))
			}
			.maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.ink3)
			.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityValue(expanded ? L10n.tr("Expanded") : L10n.tr("Collapsed"))
	}
}
