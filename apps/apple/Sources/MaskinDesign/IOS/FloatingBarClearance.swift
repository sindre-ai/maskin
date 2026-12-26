import SwiftUI

public extension View {
	/// Space at the end of a scroll so the last row clears the floating composer and the tab bar. Hand-written
	/// beside the generated tokens; the bars float over the content, so the safe area alone does not always cover them.
	func clearsFloatingBars() -> some View {
		contentMargins(.bottom, MaskinSpace.touchMin * 2 + MaskinSpace.s9, for: .scrollContent)
	}
}
