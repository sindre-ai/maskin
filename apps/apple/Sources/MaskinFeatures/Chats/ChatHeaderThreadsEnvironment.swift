import MaskinCore
import SwiftUI

extension EnvironmentValues {
	/// The flag chat-header-threads, read once by the chat and handed down, so the thread pill, the
	/// thread rows and the pickers share one switch. False in previews and tests: today's look.
	@Entry var chatHeaderThreads: Bool = false
}

extension AppRuntime {
	/// The flag chat-header-threads for the signed-in person. Off until the flags have loaded.
	var chatHeaderThreadsOn: Bool { featureFlags.isEnabled(FeatureFlagID.chatHeaderThreads) }
}
