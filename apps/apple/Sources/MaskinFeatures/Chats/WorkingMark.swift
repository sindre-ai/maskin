import MaskinDesign
import SwiftUI

/// The one mark for "an agent is working": three bars and the word "Working", in the signal colour.
/// No capsule, no pill. The bars move; under Reduce Motion they stand still (`EqualiserBars`).
/// VoiceOver reads "Working" once and skips the bars. The web's `WorkingMark` is the same mark.
struct WorkingMark: View {
	var body: some View {
		HStack(spacing: MaskinSpace.s2) {
			EqualiserBars()
			Text("Working").lineLimit(1)
		}
		.maskinText(.caption).fontWeight(.semibold).foregroundStyle(MaskinColor.sigInk)
		.accessibilityElement(children: .ignore)
		.accessibilityLabel("Working")
	}
}
