import Foundation
import Testing

@testable import MaskinCore

@Suite("HomeScreenQuickAction", .serialized)
@MainActor
struct HomeScreenQuickActionTests {
	@Test func shortcutTypesMatchTheStaticItemsInProjectYml() {
		#expect(HomeScreenQuickAction(shortcutType: "io.maskin.app.quick-action.new-message") == .newMessage)
		#expect(HomeScreenQuickAction(shortcutType: "io.maskin.app.quick-action.for-you") == .forYou)
	}

	@Test func anUnknownTypeIsNotAnAction() {
		#expect(HomeScreenQuickAction(shortcutType: "io.maskin.app.quick-action.other") == nil)
		#expect(HomeScreenQuickAction(shortcutType: "") == nil)
	}

	@Test func aTapBeforeTheAppIsReadyWaitsAndIsReplayedOnce() {
		HomeScreenQuickActionRelay.reset()
		HomeScreenQuickActionRelay.perform(.newMessage)
		#expect(HomeScreenQuickActionRelay.pending == .newMessage)

		var received: [HomeScreenQuickAction] = []
		HomeScreenQuickActionRelay.attach { received.append($0) }
		#expect(received == [.newMessage])
		#expect(HomeScreenQuickActionRelay.pending == nil)
		HomeScreenQuickActionRelay.reset()
	}

	@Test func aTapWhileTheAppIsRunningGoesStraightThrough() {
		HomeScreenQuickActionRelay.reset()
		var received: [HomeScreenQuickAction] = []
		HomeScreenQuickActionRelay.attach { received.append($0) }
		HomeScreenQuickActionRelay.perform(.forYou)
		HomeScreenQuickActionRelay.perform(.newMessage)
		#expect(received == [.forYou, .newMessage])
		#expect(HomeScreenQuickActionRelay.pending == nil)
		HomeScreenQuickActionRelay.reset()
	}

	/// MK-26 in docs/must-keep-features.md. A UI test cannot press the app icon on the Home Screen, so the list
	/// the icon's menu is built from (`project.yml`) is guarded here: a quick action that is dropped, renamed or
	/// reordered there fails this test, and the person who does it has to change the row too.
	@Test func theHomeScreenMenuInProjectYmlIsNewMessageThenForYou() throws {
		let project = URL(fileURLWithPath: #filePath)
			.deletingLastPathComponent()  // DeepLinks
			.deletingLastPathComponent()  // MaskinCoreTests
			.deletingLastPathComponent()  // Tests
			.deletingLastPathComponent()  // apps/apple
			.appendingPathComponent("project.yml")
		let lines = try String(contentsOf: project, encoding: .utf8).split(separator: "\n").map {
			$0.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "- ", with: "", options: .anchored)
		}
		func values(of key: String) -> [String] {
			lines.compactMap { $0.hasPrefix("\(key): ") ? String($0.dropFirst(key.count + 2)) : nil }
		}
		#expect(values(of: "UIApplicationShortcutItemType") == HomeScreenQuickAction.allCases.map(\.rawValue))
		#expect(HomeScreenQuickAction.allCases == [.newMessage, .forYou])
		#expect(values(of: "UIApplicationShortcutItemTitle") == ["New message", "For you"])
	}
}
