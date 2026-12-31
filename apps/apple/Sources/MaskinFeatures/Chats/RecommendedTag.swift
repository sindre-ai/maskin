import MaskinDesign
import MaskinUI
import SwiftUI

/// The small "Recommended" pill after an option's label, on the open card and in the opened closed
/// row. Display only: the label sent to the server is never touched. It never wraps or truncates (a
/// long label wraps first), and it is hidden from VoiceOver because the option's own label already
/// says "recommended", built from the flag.
struct RecommendedTag: View {
	/// On a picked option (the inverse fill) the pill is translucent instead of tinted.
	var onFill = false

	var body: some View {
		Text("Recommended").maskinText(.caption).fontWeight(.semibold)
			.foregroundStyle(onFill ? MaskinSurface.onInverse : MaskinColor.accentDeep)
			.padding(.horizontal, MaskinSpace.s4).padding(.vertical, MaskinSpace.s1)
			.background(onFill ? MaskinSurface.onInverse.opacity(0.2) : MaskinColor.sigTint, in: Capsule())
			.lineLimit(1).fixedSize()
			.layoutPriority(1)
			.accessibilityHidden(true)
	}
}
