import MaskinCore
import SwiftUI

#if canImport(AppIntents)
	import AppIntents
#endif

/// Attaches the app entity (see `DecisionEntity`, `TaskEntity` in MaskinCore) to the view that
/// shows it. The system reads it as on-screen context; the content stays private to the app.
extension View {
	/// Tells Siri this view is showing one decision, so "this one" means it. `nil` says nothing.
	@ViewBuilder
	func onScreenDecision(id: String?) -> some View {
		#if canImport(AppIntents)
			if #available(iOS 18.4, macOS 15.4, tvOS 18.4, watchOS 11.4, *), let id {
				self.appEntityIdentifier(EntityIdentifier(for: DecisionEntity.self, identifier: id))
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
		#if canImport(AppIntents)
			if #available(iOS 18.4, macOS 15.4, tvOS 18.4, watchOS 11.4, *), let id {
				self.appEntityIdentifier(EntityIdentifier(for: TaskEntity.self, identifier: id))
			} else {
				self
			}
		#else
			self
		#endif
	}
}
