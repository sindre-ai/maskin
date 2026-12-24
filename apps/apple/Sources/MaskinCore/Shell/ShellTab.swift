import Foundation

/// The top-level destinations, in tab-bar order: four tabs and the trailing system search tab.
/// There is no More tab and no Agents tab: Agents, Marketplace, Artefacts, Settings, Notifications and
/// Triggers open from the profile sheet (`ProfileMenu`).
public enum ShellTab: String, CaseIterable, Hashable, Identifiable, Sendable {
	case forYou, chats, loops, objects, search, newChat

	public var id: String { rawValue }

	/// The tabs that hold a screen of their own, in order. `newChat` is the detached trailing button
	/// (it starts a chat with the Chief of Staff and never stays selected); Search is a sheet opened
	/// from the profile sheet, and setting `selectedTab = .search` still opens it.
	public static let primary: [ShellTab] = allCases.filter { $0 != .search && $0 != .newChat }

	public var title: String {
		switch self {
		case .forYou: L10n.tr("For you")
		case .chats: L10n.tr("Chats")
		case .loops: L10n.tr("Flows")
		case .objects: L10n.tr("Items")
		case .search: L10n.tr("Search")
		case .newChat: L10n.tr("New chat")
		}
	}

	/// What VoiceOver says for the round "+" tab, whose visible title is only "New chat".
	public static let newChatAccessibilityLabel = "New chat with Chief of Staff"

	/// What the floating bar at the top of this tab's root screen holds, left to right. Search has
	/// none: it is the system search tab, and its field is the bar.
	public var barItems: [ShellBarItem] {
		switch self {
		case .forYou: [.live, .avatar]
		case .chats: [.search, .display, .avatar]
		case .loops: [.marketplace, .display]
		case .objects: [.search, .display, .avatar]
		case .search, .newChat: [.avatar]
		}
	}
}

/// One control in a root screen's top bar.
public enum ShellBarItem: String, CaseIterable, Hashable, Sendable {
	/// The dark waveform circle that opens the live daily briefing (For you only).
	case live
	/// The "+" that starts a new conversation (Team only).
	case new
	/// The filter / display menu. Stays while the screen is scrolled.
	case display
	/// The magnifier that opens search (Chats and Items; Flows has the system's own collapsing search).
	case search
	/// The shop icon that opens the marketplace (Flows only).
	case marketplace
	/// The profile avatar, which opens the profile sheet. Stays while the screen is scrolled.
	case avatar

	/// Secondary buttons fold away once the content has scrolled; the display menu and the avatar stay.
	public var collapsesOnScroll: Bool { self == .new }
}
