import MaskinCore
import SwiftUI

#if canImport(AppIntents)
	import AppIntents
#endif

/// Attaches the app entity (see `DecisionEntity`, `TaskEntity` in MaskinCore) to the view that
/// shows it. The system reads it as on-screen context; the content stays private to the app.
/// It goes through an NSUserActivity (`appEntityIdentifier`, iOS 18.2) and not the `appEntityIdentifier`
/// view modifier: that modifier is missing from the Xcode 26 SDK, which the swift test and must-keep
/// jobs build with, and only the Xcode 27 SDK has it. The activity API is in both.
/// iOS only: the macOS SDK that builds the Swift package does not expose the view modifier
/// (the Mac job failed on it), and the shipping app is iOS and iPadOS.
extension View {
	/// Tells Siri this view is showing one decision, so "this one" means it. `nil` says nothing.
	@ViewBuilder
	func onScreenDecision(id: String?) -> some View {
		#if os(iOS) && canImport(AppIntents)
			if #available(iOS 18.2, *), let id {
				self.userActivity("io.maskin.app.viewing-decision") { activity in
					activity.appEntityIdentifier = EntityIdentifier(for: DecisionEntity.self, identifier: id)
				}
			} else {
				self
			}
		#else
			self
		#endif
	}

	/// Tells Siri this view is showing one task. `nil` says nothing.
	@ViewBuilder
	func onScreenTask(id: String?) -> some View {
		#if os(iOS) && canImport(AppIntents)
			if #available(iOS 18.2, *), let id {
				self.userActivity("io.maskin.app.viewing-task") { activity in
					activity.appEntityIdentifier = EntityIdentifier(for: TaskEntity.self, identifier: id)
				}
			} else {
				self
			}
		#else
			self
		#endif
	}
}
