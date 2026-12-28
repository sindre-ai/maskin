import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Settings, presented by the shell as a sheet or destination. Owns its `NavigationStack` and a
/// Done button.
///
/// Five sections: Account (Account, Billing), Preferences (Notifications, Permissions, App lock, Sign in a
/// device), Workspace (Members, Integrations, Triggers, Files), Agents and access (Skills, Item
/// types, Keys and secrets) and one Advanced row. Advanced holds Native surfaces, the state
/// previews, About and the danger zone. A figure sits beside a row only when it is known.
public struct SettingsScreen: View {
	@Environment(\.dismiss) private var dismiss
	@Environment(\.isPushedInHostStack) private var pushed
	private let environment: AppEnvironment
	@State private var services: SettingsServices
	private var analytics: Analytics { .shared }
	@State private var path: [SettingsRoute]
	@State private var counts: SettingsCountsStore?
	/// Read here because Settings is opened with an environment only. Everything is off until it loads.
	@State private var flags: FeatureFlagStore
	/// Present inside the signed-in app; nil in previews, which hides the App lock row.
	@Environment(AppLockController.self) private var appLock: AppLockController?

	/// `initialRoute` opens straight onto one page, with Settings behind it.
	public init(environment: AppEnvironment) { self.init(environment: environment, initialRoute: nil) }

	/// Settings opened onto Sign in a device with a code from `maskin://connect?code=`.
	public init(environment: AppEnvironment, deviceCode: String) {
		self.init(environment: environment, initialRoute: .deviceCode(deviceCode))
	}

	init(environment: AppEnvironment, initialRoute: SettingsRoute?) {
		self.environment = environment
		_path = State(initialValue: initialRoute.map { [$0] } ?? [])
		_services = State(initialValue: SettingsServices(environment: environment))
		_flags = State(
			initialValue: FeatureFlagStore(api: APIFeatureFlagsSource(client: environment.client)))
	}

	public var body: some View {
		if pushed { hub } else { NavigationStack(path: $path) { hub } }
	}

	private var hasWorkspace: Bool { services.workspaceId != nil }

	/// The hub is drawn like Profile: the app card (1 pt line) on the ambient background, the shared section
	/// label above each group, the same icon tile, row height and chevron. Not the system grouped list.
	private var hub: some View {
		ScrollView {
			VStack(spacing: MaskinSpace.s7) {
				ForEach(SettingsPageRow.Section.allCases) { section in
					let rows = SettingsPageRow.rows(in: section, hasWorkspace: hasWorkspace)
						.filter { $0 != .appLock || showsAppLock }
					if !rows.isEmpty {
						VStack(alignment: .leading, spacing: MaskinSpace.s4) {
							if let title = section.title {
								SectionLabel(title)
									.padding(.horizontal, MaskinSpace.s4)
									.padding(.top, MaskinSpace.s7)
							}
							ProfileGroupCard(rows: cardRows(rows, in: section))
							// Only in builds that can send.
							if section == .preferences, analytics.isAvailable {
								Text(AnalyticsCopy.settingsFooter)
									.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
									.padding(.horizontal, MaskinSpace.s4)
							}
						}
					}
				}
			}
			.padding(.horizontal, MaskinSpace.s9)
			.padding(.bottom, MaskinSpace.s12)
		}
		.ambientBackground()
		.task { await loadCounts() }
		.task { await flags.load() }
		.navigationTitle("Settings")
		#if os(iOS)
			.navigationBarTitleDisplayMode(.inline)
		#endif
		.toolbar {
			if !pushed {
				ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
			}
		}
		.navigationDestination(for: SettingsRoute.self) {
			SettingsRouteView(route: $0, environment: environment).environment(\.isPushedInHostStack, pushed)
		}
	}

	/// The rows of one group as card rows. The analytics switch is off until the person agrees (the first-run
	/// question) and closes the Preferences card.
	private func cardRows(_ rows: [SettingsPageRow], in section: SettingsPageRow.Section) -> [AnyView] {
		var out: [AnyView] = rows.map { row in
			AnyView(
				NavigationLink(value: row.route) {
					ProfileRowLabel(title: row.title, symbol: row.symbol, value: detail(for: row))
				}
				.buttonStyle(.maskinPressed)
				.accessibilityElement(children: .combine))
		}
		// The one access page, while its flag is on.
		if section == .access, hasWorkspace, flags.isEnabled(FeatureFlagID.accessPage) {
			out.append(
				AnyView(
					NavigationLink(value: SettingsRoute.access) {
						ProfileRowLabel(title: "Access", symbol: "slider.horizontal.3", value: nil)
					}
					.buttonStyle(.maskinPressed)
					.accessibilityElement(children: .combine)))
		}
		if section == .preferences, analytics.isAvailable {
			out.append(
				AnyView(
					Toggle(
						isOn: Binding(
							get: { analytics.consent == .granted }, set: { analytics.setConsent($0) })
					) {
						HStack(spacing: MaskinSpace.s8) {
							ProfileTile(symbol: "chart.bar")
							Text(AnalyticsCopy.settingsTitle)
								.font(MaskinTypeface.sans(MaskinFontSize.t17, weight: .semibold, relativeTo: .body))
								.foregroundStyle(MaskinColor.ink)
						}
					}
					.padding(.horizontal, MaskinSpace.s9)
					.padding(.vertical, MaskinSpace.s5)
					.frame(minHeight: MaskinSpace.touchMin)))
		}
		return out
	}

	private var showsAppLock: Bool {
		SettingsRowRules.showsAppLock(availability: appLock?.availability, isEnabled: appLock?.isEnabled ?? false)
	}

	private func detail(for row: SettingsPageRow) -> String? {
		SettingsRowRules.hubDetail(
			for: row, accountName: environment.auth.session?.name, appLockEnabled: appLock?.isEnabled,
			counts: counts)
	}

	private func loadCounts() async {
		if counts == nil { counts = services.countsStore() }
		await counts?.load()
	}

	static func appLockFooter(_ availability: AppLockAvailability, delay: AppLockDelay = .default) -> String {
		SettingsRowRules.appLockFooter(availability, delay: delay)
	}

	static var versionString: String {
		let info = Bundle.main.infoDictionary
		let version = info?["CFBundleShortVersionString"] as? String ?? "dev"
		let build = info?["CFBundleVersion"] as? String
		return build.map { "\(version) (\($0))" } ?? version
	}
}

extension SettingsPageRow {
	var route: SettingsRoute {
		switch self {
		case .account: .profile
		case .billing: .billing
		case .notifications: .notifications
		case .permissions: .permissions
		case .appLock: .appLock
		case .deviceSignIn: .deviceSignIn
		case .members: .members
		case .integrations: .integrations
		case .triggers: .triggers
		case .skills: .skills
		case .objectTypes: .objectTypes
		case .keys: .keys
		case .advanced: .advanced
		}
	}

	var symbol: String {
		switch self {
		case .account: "person.crop.circle"
		case .billing: "creditcard"
		case .notifications: "bell"
		case .permissions: "hand.raised"
		case .appLock: "lock"
		case .deviceSignIn: "appletv"
		case .members: "person.2"
		case .integrations: "puzzlepiece.extension"
		case .triggers: "bolt"
		case .skills: "wand.and.stars"
		case .objectTypes: "square.stack.3d.up"
		case .keys: "key"
		case .advanced: "gearshape.2"
		}
	}
}
