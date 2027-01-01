import Foundation

/// The section headers of the account menu, in order. The menu is one scrolling list; Appearance
/// and Sign out follow the last section and are not rows of this model. Settings is the first row of
/// Account: it is the only way into the Settings page (Permissions, the analytics switch).
public enum ProfileMenuGroup: String, CaseIterable, Hashable, Identifiable, Sendable {
	case account, workspace, access, admin

	public var id: String { rawValue }

	public var title: String {
		switch self {
		case .account: L10n.tr("Account")
		case .workspace: L10n.tr("Workspace")
		case .access: L10n.tr("Agents and access")
		case .admin: L10n.tr("Admin")
		}
	}
}

public enum ProfileMenuItem: String, CaseIterable, Hashable, Identifiable, Sendable {
	case settings, account, billing, notifications, appLock, deviceSignIn
	case agents, members, integrations, triggers
	case skills, objectTypes, keys, marketplace
	case nativeSurfaces, advanced

	public var id: String { rawValue }

	public var title: String {
		switch self {
		case .settings: L10n.tr("Settings")
		case .account: L10n.tr("Account")
		case .billing: L10n.tr("Billing")
		case .notifications: L10n.tr("Notifications")
		case .appLock: L10n.tr("App lock")
		case .deviceSignIn: L10n.tr("Sign in on Apple TV")
		case .agents: L10n.tr("Agents")
		case .members: L10n.tr("Members")
		case .integrations: L10n.tr("Integrations")
		case .triggers: L10n.tr("Triggers")
		case .skills: L10n.tr("Skills")
		case .objectTypes: L10n.tr("Item types")
		case .keys: L10n.tr("Keys and secrets")
		case .marketplace: L10n.tr("Marketplace")
		case .nativeSurfaces: L10n.tr("Native surfaces")
		case .advanced: L10n.tr("Advanced")
		}
	}

	public var group: ProfileMenuGroup {
		switch self {
		case .settings, .account, .billing, .notifications, .appLock, .deviceSignIn: .account
		case .agents, .members, .integrations, .triggers: .workspace
		case .skills, .objectTypes, .keys, .marketplace: .access
		case .nativeSurfaces, .advanced: .admin
		}
	}

	/// Account is not a row of the list: the Profile card at the top opens it, so a row would be a second way in.
	var isListed: Bool { self != .account }

	/// These belong to a workspace; without one there is nothing to open.
	var needsWorkspace: Bool {
		switch self {
		case .billing, .deviceSignIn, .agents, .members, .integrations, .triggers, .skills, .objectTypes, .keys,
			.marketplace:
			true
		case .settings, .account, .notifications, .appLock, .nativeSurfaces, .advanced: false
		}
	}
}

public enum ProfileMenu {
	/// The rows of one section, in order.
	public static func items(in group: ProfileMenuGroup, hasWorkspace: Bool) -> [ProfileMenuItem] {
		ProfileMenuItem.allCases.filter { $0.group == group && $0.isListed && (hasWorkspace || !$0.needsWorkspace) }
	}
}

/// What the Settings page lists, in five sections. Marketplace, Agents and Native surfaces live in
/// the account menu only. Files is not a page: it is the Files tab on Items.
public enum SettingsPageRow: String, CaseIterable, Hashable, Sendable {
	case account, billing
	case notifications, permissions, appLock, deviceSignIn
	case members, integrations, triggers
	case skills, objectTypes, keys
	case advanced

	public enum Section: String, CaseIterable, Hashable, Identifiable, Sendable {
		case account, preferences, workspace, access, advanced

		public var id: String { rawValue }

		/// The advanced section is one row with no header.
		public var title: String? {
			switch self {
			// Not "Account": the first row of this section is also called Account.
			case .account: L10n.tr("You")
			case .preferences: L10n.tr("Preferences")
			case .workspace: L10n.tr("Workspace")
			case .access: L10n.tr("Agents and access")
			case .advanced: nil
			}
		}
	}

	public var section: Section {
		switch self {
		case .account, .billing: .account
		case .notifications, .permissions, .appLock, .deviceSignIn: .preferences
		case .members, .integrations, .triggers: .workspace
		case .skills, .objectTypes, .keys: .access
		case .advanced: .advanced
		}
	}

	public var title: String {
		switch self {
		case .account: L10n.tr("Account")
		case .billing: L10n.tr("Billing")
		case .notifications: L10n.tr("Notifications")
		case .permissions: L10n.tr("Permissions")
		case .appLock: L10n.tr("App lock")
		case .deviceSignIn: L10n.tr("Sign in on Apple TV")
		case .members: L10n.tr("Members")
		case .integrations: L10n.tr("Integrations")
		case .triggers: L10n.tr("Triggers")
		case .skills: L10n.tr("Skills")
		case .objectTypes: L10n.tr("Item types")
		case .keys: L10n.tr("Keys and secrets")
		case .advanced: L10n.tr("Advanced")
		}
	}

	var needsWorkspace: Bool {
		switch self {
		case .account, .notifications, .permissions, .appLock, .advanced: false
		default: true
		}
	}

	public static func rows(in section: Section, hasWorkspace: Bool) -> [SettingsPageRow] {
		allCases.filter { $0.section == section && (hasWorkspace || !$0.needsWorkspace) }
	}
}
