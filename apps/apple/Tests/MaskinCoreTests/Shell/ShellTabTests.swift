import Foundation
import Testing

@testable import MaskinCore

@Suite("ShellTab")
struct ShellTabTests {
	@Test func fourTabsThenTheNewChatButtonInOrder() {
		#expect(ShellTab.allCases == [.forYou, .chats, .loops, .objects, .search, .newChat])
		#expect(ShellTab.primary == [.forYou, .chats, .loops, .objects])
	}

	@Test func titlesUseTeamAndFlows() {
		#expect(ShellTab.allCases.map(\.title) == ["For you", "Chats", "Flows", "Items", "Search", "New chat"])
	}

	@Test func theNewTabKeepsTheLongAccessibilityLabel() {
		#expect(ShellTab.newChatAccessibilityLabel == "New chat with Chief of Staff")
	}

	@Test func barItemsPerTab() {
		#expect(ShellTab.forYou.barItems == [.live, .avatar])
		#expect(ShellTab.chats.barItems == [.agents, .search, .display, .avatar])
		#expect(ShellTab.loops.barItems == [.marketplace, .display])
		#expect(ShellTab.objects.barItems == [.search, .display, .avatar])
	}

	@Test func everyTabButFlowsHasTheAvatar() {
		for tab in ShellTab.allCases { #expect((tab.barItems.last == .avatar) == (tab != .loops)) }
	}

	@Test func onlyChatsHasAgents() {
		for tab in ShellTab.allCases { #expect(tab.barItems.contains(.agents) == (tab == .chats)) }
	}

	@Test func noBarHasNewAndOnlyForYouHasLive() {
		for tab in ShellTab.allCases {
			#expect(!tab.barItems.contains(.new))
			#expect(tab.barItems.contains(.live) == (tab == .forYou))
		}
	}

	@Test func displayAndAvatarStayOnScroll() {
		#expect(!ShellBarItem.display.collapsesOnScroll)
		#expect(!ShellBarItem.avatar.collapsesOnScroll)
		#expect(ShellBarItem.new.collapsesOnScroll)
	}
}

@Suite("ProfileMenu")
struct ProfileMenuTests {
	@Test func fourSectionsInOrder() {
		#expect(ProfileMenuGroup.allCases.map(\.title) == ["Account", "Workspace", "Agents and access", "Admin"])
		#expect(
			ProfileMenu.items(in: .account, hasWorkspace: true).map(\.title)
				== ["Settings", "Billing", "Notifications", "App lock", "Sign in on Apple TV"])
		#expect(
			ProfileMenu.items(in: .workspace, hasWorkspace: true).map(\.title)
				== ["Agents", "Members", "Integrations", "Triggers"])
		#expect(
			ProfileMenu.items(in: .access, hasWorkspace: true).map(\.title)
				== ["Skills", "Item types", "Keys and secrets", "Marketplace"])
		#expect(ProfileMenu.items(in: .admin, hasWorkspace: true).map(\.title) == ["Native surfaces", "Advanced"])
	}

	@Test func workspaceScopedRowsHideWithoutAWorkspace() {
		#expect(ProfileMenu.items(in: .account, hasWorkspace: false) == [.settings, .notifications, .appLock])
		#expect(ProfileMenu.items(in: .workspace, hasWorkspace: false).isEmpty)
		#expect(ProfileMenu.items(in: .admin, hasWorkspace: false) == [.nativeSurfaces, .advanced])
	}

	@Test func settingsIsTheFirstAccountRow() {
		#expect(ProfileMenu.items(in: .account, hasWorkspace: true).first == .settings)
		#expect(ProfileMenu.items(in: .account, hasWorkspace: false).first == .settings)
	}

	@Test func everyItemIsInExactlyOneSection() {
		let all = ProfileMenuGroup.allCases.flatMap { ProfileMenu.items(in: $0, hasWorkspace: true) }
		// Account is the one item with no row: the Profile card opens it.
		let listed = ProfileMenuItem.allCases.filter { $0 != .account }
		#expect(Set(all) == Set(listed))
		#expect(all.count == listed.count)
		#expect(ProfileMenuItem.account.isListed == false)
	}
}

@Suite("SettingsPageRow")
struct SettingsPageRowTests {
	@Test func theAccountSectionIsNotCalledAccountOverAnAccountRow() {
		#expect(SettingsPageRow.Section.account.title == "You")
	}

	@Test func fiveSectionsWithOneAdvancedRow() {
		#expect(SettingsPageRow.Section.allCases.count == 5)
		#expect(SettingsPageRow.rows(in: .account, hasWorkspace: true).map(\.title) == ["Account", "Billing"])
		#expect(
			SettingsPageRow.rows(in: .preferences, hasWorkspace: true).map(\.title)
				== ["Notifications", "Permissions", "App lock", "Sign in on Apple TV"])
		#expect(
			SettingsPageRow.rows(in: .workspace, hasWorkspace: true).map(\.title)
				== ["Members", "Integrations", "Triggers"])
		#expect(
			SettingsPageRow.rows(in: .access, hasWorkspace: true).map(\.title)
				== ["Skills", "Item types", "Keys and secrets"])
		#expect(SettingsPageRow.rows(in: .advanced, hasWorkspace: true) == [.advanced])
	}

	@Test func filesIsNotAPage() {
		// Files is the Files tab on Items, so neither Settings nor the account menu lists it.
		#expect(!SettingsPageRow.allCases.contains { $0.title == "Files" })
		#expect(!ProfileMenuItem.allCases.contains { $0.title == "Files" })
	}
}

@Suite("AppearancePreference")
struct AppearancePreferenceTests {
	@Test func cyclesFollowDeviceLightDarkAndBack() {
		#expect(AppearancePreference.system.next == .light)
		#expect(AppearancePreference.light.next == .dark)
		#expect(AppearancePreference.dark.next == .system)
	}

	@Test func unknownStoredValueMeansFollowDevice() throws {
		let defaults = try #require(UserDefaults(suiteName: "appearance-test-\(UUID().uuidString)"))
		#expect(AppearancePreference.stored(in: defaults) == .system)
		defaults.set("dark", forKey: AppearancePreference.storageKey)
		#expect(AppearancePreference.stored(in: defaults) == .dark)
		defaults.set("sepia", forKey: AppearancePreference.storageKey)
		#expect(AppearancePreference.stored(in: defaults) == .system)
	}
}
