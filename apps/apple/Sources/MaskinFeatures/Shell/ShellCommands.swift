import MaskinCore
import SwiftUI

/// Keyboard shortcuts and menu-bar commands for iPad (hold ⌘ for the shortcut sheet) and Mac.
/// The focused scene's `AppRuntime` is published by `MainShell` via `.focusedSceneValue`.
public struct ShellCommands: Commands {
	@FocusedValue(\.appRuntime) private var runtime

	/// Tabs reachable by ⌘1…⌘n, in order. Search has its own ⌘K.
	static let shortcutTabs: [ShellTab] = ShellTab.primary

	/// A menu item with its key equivalent. The Search item is built only through `item(_:action:)`, so the
	/// binding the test reads is the one the Go menu uses (MK-28, IN-08).
	struct Shortcut: Equatable {
		let title: String
		let key: KeyEquivalent
		let modifiers: EventModifiers
	}

	static let search = Shortcut(title: "Search", key: "k", modifiers: .command)

	private func item(_ shortcut: Shortcut, action: @escaping () -> Void) -> some View {
		Button(L10n.tr(shortcut.title), action: action)
			.keyboardShortcut(shortcut.key, modifiers: shortcut.modifiers)
			.disabled(runtime == nil)
	}

	public init() {}

	public var body: some Commands {
		CommandGroup(after: .newItem) {
			Button("New Conversation") { runtime?.requestNewConversation() }
				.keyboardShortcut("n", modifiers: .command)
				.disabled(runtime == nil)
		}
		CommandMenu("Go") {
			ForEach(Array(Self.shortcutTabs.enumerated()), id: \.element) {
				index, tab in
				Button(L10n.tr(tab.title)) { runtime?.selectedTab = tab }
					.keyboardShortcut(KeyEquivalent(Character("\(index + 1)")), modifiers: .command)
					.disabled(runtime == nil)
			}
			Divider()
			item(Self.search) { runtime?.focusSearch() }
			// Return itself is handled by the focused card (a bare-Return menu shortcut would swallow
			// Return in every text field), so this item has no key equivalent.
			Button("Accept recommended option") { runtime?.acceptRecommendedOnSelection() }
				.disabled(runtime?.canAcceptRecommended != true)
		}
	}
}

extension AppRuntime {
	/// Search is a sheet, not a tab: open it directly. Going through `selectedTab = .search` passed a value no tab
	/// has to the tab bar for a moment, and the iPhone Cmd K press did nothing on the Mac run (MK-28).
	func focusSearch() { presentation = .search }

	/// The card selected in For you's detail column, when it is a decision with a recommended option
	/// that can be taken back. An option that can't be undone keeps its on-card confirmation, so
	/// Return never takes it.
	private var recommendedOnSelection: (option: DecisionOption, entry: FeedEntry)? {
		guard selectedTab == .forYou, let id = forYouSelection,
			let entry = forYou.store.entries.first(where: { $0.id == id }), entry.record == nil,
			let option = entry.card.decision?.recommended, !option.destructive
		else { return nil }
		return (option, entry)
	}

	fileprivate var canAcceptRecommended: Bool { recommendedOnSelection != nil }

	fileprivate func acceptRecommendedOnSelection() {
		guard let pick = recommendedOnSelection else { return }
		forYou.store.choose(pick.option, on: pick.entry.card)
	}
}

private struct AppRuntimeKey: FocusedValueKey {
	typealias Value = AppRuntime
}

extension FocusedValues {
	var appRuntime: AppRuntime? {
		get { self[AppRuntimeKey.self] }
		set { self[AppRuntimeKey.self] = newValue }
	}
}
