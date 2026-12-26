import MaskinDesign
import SwiftUI

/// The greeting that heads For you: 34 pt bold, tight leading, always one line ("Good evening,
/// Sebastian"). A long name shrinks the text instead of wrapping, so the first decision stays high on
/// the screen. Nothing sits under it: no summary and no caption.
struct ForYouGreetingView: View {
	let text: String

	var body: some View {
		Text(text)
			.font(MaskinTypeface.sans(MaskinFontSize.t34, weight: .bold, relativeTo: .largeTitle))
			.tracking(-0.04 * MaskinFontSize.t34)
			.lineSpacing(-MaskinSpace.s1)
			.lineLimit(1)
			.minimumScaleFactor(0.5)
			.foregroundStyle(MaskinColor.ink)
			.frame(maxWidth: .infinity, alignment: .leading)
			.padding(.top, MaskinSpace.s12)
			.accessibilityAddTraits(.isHeader)
	}
}
