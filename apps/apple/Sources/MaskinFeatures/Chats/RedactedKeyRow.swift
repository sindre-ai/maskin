import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Where a message that held a key sits: one calm row from the app, not the raw marker. It says the
/// key was saved to the Keychain and hidden from the transcript, with a link to the key. If the key
/// has since been removed from the Keychain, the row says that and drops the link. The row reads
/// the Keychain once; if that read fails it keeps the default words.
struct RedactedKeyRow: View {
	let message: ChatMessage
	/// The Keychain name inside the marker, to look the key up by.
	let keyName: String

	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@State private var removed = false

	/// The words are part of one shared copy with the web: do not reword here alone.
	static let savedText = "You said a key here. It was saved to your Keychain and hidden from this transcript."
	static let removedText = "The key was removed from your Keychain."

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
			Image(systemName: "lock.fill").foregroundStyle(MaskinColor.ink4).accessibilityHidden(true)
			VStack(alignment: .leading, spacing: MaskinSpace.s2) {
				Text(removed ? L10n.tr(Self.removedText) : L10n.tr(Self.savedText))
					.maskinText(.caption).foregroundStyle(MaskinColor.ink3)
					.fixedSize(horizontal: false, vertical: true)
				if !removed, let runtime {
					Button("View key") { open(runtime) }
						.maskinText(.caption).fontWeight(.semibold)
						.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
				}
			}
			.frame(maxWidth: .infinity, alignment: .leading)
			if let time = message.createdAt {
				RelativeTime(time, style: .clock)
					.font(MaskinTypeface.sans(MaskinFontSize.t11, relativeTo: .caption2))
					.foregroundStyle(MaskinColor.inkPlaceholder)
			}
		}
		.padding(.vertical, MaskinSpace.s4)
		.accessibilityElement(children: .contain)
		.task(id: keyName) { await checkRemoved() }
	}

	private func open(_ runtime: AppRuntime) {
		guard let workspaceID = runtime.environment.workspaceId else { return }
		runtime.present(.settings(workspaceId: workspaceID, page: .keys))
	}

	private func checkRemoved() async {
		guard let runtime else { return }
		let store = SettingsServices(environment: runtime.environment).keychainStore()
		await store.load()
		guard store.phase == .loaded else { return }
		removed = !store.credentials.contains { $0.name == keyName && $0.isActive }
	}
}
