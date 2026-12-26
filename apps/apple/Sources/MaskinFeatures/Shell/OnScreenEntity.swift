import MaskinCore
import SwiftUI

#if canImport(AppIntents)
	import AppIntents
#endif

extension View {
	/// Tells Siri this view is showing one decision, so "this one" means it. `nil` says nothing.
	func onScreenDecision(id: String?) -> some View {
		modifier(OnScreenEntity(kind: .decision, id: id))
	}

	/// Tells Siri this view is showing one task. `nil` says nothing.
	func onScreenTask(id: String?) -> some View {
		modifier(OnScreenEntity(kind: .task, id: id))
	}
}

/// Attaches the app entity (see `DecisionEntity`, `TaskEntity` in MaskinCore) to the view that
/// shows it. The system reads it as on-screen context; the content stays private to the app.
private struct OnScreenEntity: ViewModifier {
	let kind: IntentItem.Kind
	let id: String?

	func body(content: Content) -> some View {
		#if canImport(AppIntents)
			if #available(iOS 18.4, macOS 15.4, tvOS 18.4, watchOS 11.4, *), let id {
				content.appEntityIdentifier(
					kind == .decision
						? EntityIdentifier(for: DecisionEntity.self, identifier: id)
						: EntityIdentifier(for: TaskEntity.self, identifier: id))
			} else {
				content
			}
		#else
			content
		#endif
	}
}
