import MaskinDesign
import SwiftUI

/// The one section label: names a group of rows or cards in one to three words. Sentence case, sans, semibold,
/// the muted text colour, no tracking, no mono. It is never an eyebrow above a title: that job stays with `MonoLabel`.
/// Web name: the section label in apps/web (same rule). See the section label entry on the design system page.
public struct SectionLabel: View {
	private let title: String

	public init(_ title: String) { self.title = title }

	public var body: some View {
		Text(MaskinWording.tr(title))
			.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: .semibold, relativeTo: .footnote))
			.foregroundStyle(MaskinColor.ink4)
			.lineLimit(1)
			.accessibilityAddTraits(.isHeader)
	}
}

#Preview("Section label") {
	VStack(alignment: .leading, spacing: MaskinSpace.s7) {
		SectionLabel("Workspace")
		SectionLabel("What it produces")
	}
	.padding(MaskinSpace.s9)
	.background(MaskinSurface.grouped)
}
