#if os(iOS)
	import MaskinCore
	import MaskinDesign
	import MaskinUI
	import SwiftUI

	/// Account menu > Native surfaces > Watch: whether the watch reads answers aloud. The watch has
	/// no Settings screen; it follows this choice (sent over the watch connection) and Silent Mode.
	/// iPhone only: web has no watch, so there is nothing to mirror.
	struct WatchSpokenAnswersSection: View {
		@State private var setting = SpokenAnswersSetting.stored()

		var body: some View {
			Section {
				Picker("Spoken answers", selection: $setting) {
					ForEach(SpokenAnswersSetting.allCases) { option in
						Text(option.title).tag(option)
					}
				}
				.frame(minHeight: MaskinSpace.touchMin)
				.onChange(of: setting) { _, next in next.store() }
			} header: {
				Text("Watch")
			} footer: {
				Text(
					"When I spoke: the watch reads an answer aloud only after a question you said out loud. Always: every answer. Off: text only. A muted watch never speaks."
				)
			}
		}
	}
#endif
