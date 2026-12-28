import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

#if os(iOS)
	import UIKit
#endif

/// The iPad is the one device with a single navigation: a rail of destinations down the left and no
/// sidebar or top tab bar. iPhone and Mac keep their layouts. Gated on the device, not the width, so
/// Slide Over does not change what is where.
enum ShellIdiom {
	static var isPad: Bool {
		#if os(iOS)
			UIDevice.current.userInterfaceIdiom == .pad
		#else
			false
		#endif
	}

	/// The iPhone: where the top bars carry fewer buttons than on the iPad and Mac.
	static var isPhone: Bool {
		#if os(iOS)
			UIDevice.current.userInterfaceIdiom == .phone
		#else
			false
		#endif
	}

	/// The iPad on iOS 18 and later: the system tab pill is the only navigation (no sidebar, no rail),
	/// and each screen's top bar carries the avatar. (The name is from when it held a rail.)
	static var hasRail: Bool {
		#if os(iOS)
			if #available(iOS 18, *) { return isPad }
		#endif
		return false
	}

}

/// What a screen puts in the floating pill at the top right, besides its title and the profile
/// avatar (which every root screen gets).
///
///     .shellToolbar(
///         environment: environment, title: "Items",
///         actions: ShellActions(
///             display: ShellDisplayMenu {
///                 Picker("Sort", selection: $sort) { ... }
///                 Toggle("Show done", isOn: $showDone)
///             }))
///
/// Order in the pill is Search, Marketplace, Display, the avatar, then New at the very right, inside ONE glass capsule (a single
/// `ToolbarItemGroup`). Live is the primary button: a black disc of its own at the very right, after
/// that capsule. The per-tab sets are `ShellTab.barItems`. While the content is scrolled New folds away (Live, Display and the
/// avatar stay).
public struct ShellActions {
	/// Three horizontal lines: For you and Flows.
	public static let filterSymbol = "line.3.horizontal.decrease"
	/// Sliders: Team and Objects.
	public static let slidersSymbol = "slider.horizontal.3"
	/// The "+" button (Team: New conversation). Nil hides it.
	public var new: (() -> Void)?
	/// The "+" button's accessibility label.
	public var newLabel: String
	/// Draws the "+" as the primary button: the same filled inverse disc as Live.
	public var newIsPrimary: Bool
	/// The black primary Live button, at the very right of the bar, that opens the live daily
	/// briefing (For you only).
	public var live: Bool
	/// The magnifier that opens search (Chats, Items). Nil hides it.
	public var search: (() -> Void)?
	/// The sparkles button that opens the workspace's Agents screen (Chats). Nil hides it.
	public var agents: (() -> Void)?
	/// The shop icon that opens the marketplace (Flows). Nil hides it.
	public var marketplace: (() -> Void)?
	/// The filter-icon menu. Nil hides it.
	public var display: ShellDisplayMenu?
	/// Makes the filter button a plain toggle instead of a menu (For you: it shows or hides the
	/// filter pills). Ignored when `display` is set.
	public var displayToggle: (() -> Void)?
	/// The Display menu's glyph: three lines (filter / sort) or sliders (display options).
	public var displaySymbol: String
	/// The display options are off their defaults: the Display button tints Patina (specs 7 §6, 8).
	public var displayActive: Bool
	/// Hides the profile avatar on this screen (Team, Objects) on iPhone and Mac. An iPad with no rail
	/// (iOS 17) shows it on every screen: it has no sidebar to hold the profile row.
	public var hidesAvatar: Bool
	/// Keeps the "+" button in the bar while the content scrolls (Team).
	public var newAlwaysVisible: Bool

	public init(
		new: (() -> Void)? = nil, newLabel: String = "New", live: Bool = false,
		display: ShellDisplayMenu? = nil, displaySymbol: String = ShellActions.filterSymbol,
		displayActive: Bool = false, displayToggle: (() -> Void)? = nil,
		hidesAvatar: Bool = false, newAlwaysVisible: Bool = false, newIsPrimary: Bool = false,
		search: (() -> Void)? = nil, marketplace: (() -> Void)? = nil, agents: (() -> Void)? = nil
	) {
		self.agents = agents
		self.search = search
		self.marketplace = marketplace
		self.newIsPrimary = newIsPrimary
		self.hidesAvatar = hidesAvatar
		self.newAlwaysVisible = newAlwaysVisible
		self.displayToggle = displayToggle
		self.displaySymbol = displaySymbol
		self.new = new
		self.newLabel = newLabel
		self.live = live
		self.display = display
		self.displayActive = displayActive
	}
}

/// The content of a screen's Display menu: pickers, toggles, sub-menus and buttons, exactly as in
/// any SwiftUI `Menu`. Type-erased so a screen can hand it to the shell.
public struct ShellDisplayMenu {
	let content: AnyView

	public init<Content: View>(@ViewBuilder _ content: () -> Content) {
		self.content = AnyView(content())
	}
}

extension View {
	/// Gives the screen its large, collapsing title, its pill of actions and the profile avatar.
	/// Account, workspace, settings and sign-out live in the profile sheet the avatar opens. Apply to
	/// a screen's root content, inside its `NavigationStack`, and don't also set `.navigationTitle`
	/// on it.
	public func shellToolbar(
		environment: AppEnvironment, title: String? = nil, actions: ShellActions = ShellActions()
	) -> some View {
		modifier(ShellToolbarModifier(environment: environment, title: title, actions: actions))
	}
}

private struct ShellToolbarModifier: ViewModifier {
	var environment: AppEnvironment
	var title: String?
	var actions: ShellActions
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@Environment(\.liveMeeting) private var liveMeeting
	@Environment(\.shellShowsAvatar) private var avatarAllowed
	/// True once the content has scrolled away from the top: New folds away.
	@State private var scrolled = false

	/// The avatar opens the profile sheet. Not shown inside a sheet (it would open one over it), and
	/// not where the iPad's sidebar or rail holds it.
	private var showsAvatar: Bool {
		runtime != nil && avatarAllowed && environment.auth.session != nil
			&& (!actions.hidesAvatar || ShellIdiom.isPad)
	}

	func body(content: Content) -> some View {
		content
			.shellTitle(title)
			// Every push from a root screen gets the arrow-only back button (user decision).
			.backChevronOnly()
			.trackScrolled($scrolled)
			.toolbar {
				// One item, one glass capsule: the tools and the avatar share it (separate items or a
				// ToolbarSpacer would split them into separate capsules). The buttons sit in a
				// zero-spacing stack because a ToolbarItemGroup puts system spacing between its
				// items, which left a wide gap between Live and the avatar; v6 packs 44 pt slots
				// edge to edge.
				ToolbarItemGroup(placement: .primaryAction) {
					Group {
					// Display, then the avatar; Live is its own primary button after this capsule.
					if let agents = actions.agents {
						Button(action: agents) {
							ShellInkCircle(symbol: "sparkles", label: "Agents")
						}
						.buttonStyle(.plain)
					}
					if let search = actions.search {
						Button(action: search) {
							ShellInkCircle(symbol: "magnifyingglass", label: "Search")
						}
						.buttonStyle(.plain)
					}
					if let marketplace = actions.marketplace {
						Button(action: marketplace) {
							ShellInkCircle(symbol: "storefront", label: "Marketplace")
						}
						.buttonStyle(.plain)
					}
					if let display = actions.display {
						Menu {
							display.content
						} label: {
							Label("Display", systemImage: actions.displaySymbol)
								.foregroundStyle(actions.displayActive ? MaskinColor.sigInk : MaskinColor.ink)
								.frame(width: MaskinSpace.s14 + MaskinSpace.s2, height: MaskinSpace.s14 + MaskinSpace.s2)
								.background(
									Circle().fill(actions.displayActive ? MaskinColor.sigTint : Color.clear))
								.accessibilityLabel(actions.displayActive ? "Display, options changed" : "Display")
						}
					}
					if actions.display == nil, let toggle = actions.displayToggle {
						Button(action: toggle) {
							Label("Display", systemImage: actions.displaySymbol)
								.foregroundStyle(actions.displayActive ? MaskinColor.sigInk : MaskinColor.ink)
								.frame(width: MaskinSpace.s14 + MaskinSpace.s2, height: MaskinSpace.s14 + MaskinSpace.s2)
								.background(
									Circle().fill(actions.displayActive ? MaskinColor.sigTint : Color.clear))
						}
						.accessibilityLabel(actions.displayActive ? "Display, options changed" : "Display")
					}
					if showsAvatar {
						if ShellIdiom.isPad, let runtime {
							ShellAccountMenu(
								name: environment.auth.session?.name ?? "", actorID: environment.auth.session?.actorId,
								workspaceName: environment.workspaces.selected?.name,
								switchWorkspace: { runtime.showWorkspaceSwitcher = true },
								profile: { runtime.showProfile = true })
						} else {
							ShellAccountButton(
								name: environment.auth.session?.name ?? "", actorID: environment.auth.session?.actorId
							) { runtime?.showProfile = true }
						}
					}
					if let new = actions.new, !scrolled || actions.newAlwaysVisible {
						Button(action: new) {
							ShellInkCircle(symbol: "plus", label: actions.newLabel, filled: actions.newIsPrimary)
						}
						.buttonStyle(.plain)
					}

					}
				}
				// Live: the primary button, a black disc at the very right (44 pt target, adaptive tokens).
				if actions.live {
					ToolbarItem(placement: .primaryAction) {
						Button {
							liveMeeting.present(.dailyBriefing)
						} label: {
							ShellInkCircle(
								symbol: "waveform", label: LiveMeetingRequest.dailyBriefing.buttonLabel, filled: true)
						}
						.buttonStyle(.plain)
					}
				}
			}
	}
}

/// A plain ink glyph: the actions of a bar (Live, New). v15 draws them without a disc; the filled
/// accent disc is the profile avatar. It sits inside the bar's glass capsule rather than being a
/// glass button of its own.
struct ShellInkCircle: View {
	let symbol: String
	let label: String
	/// The primary look, shared by Live and a primary "+": the inverse disc (black in light mode,
	/// light in dark) with an on-inverse glyph. The avatar keeps the blue nav-ink disc.
	var filled = false

	var body: some View {
		Image(systemName: symbol)
			.maskinSymbol(16, weight: .semibold)
			.foregroundStyle(filled ? MaskinSurface.onInverse : MaskinColor.ink)
			.frame(width: MaskinSpace.s14 + MaskinSpace.s2, height: MaskinSpace.s14 + MaskinSpace.s2)
			.background(Circle().fill(filled ? MaskinSurface.inverse : Color.clear))
			.frame(minWidth: MaskinSpace.touchMin, minHeight: MaskinSpace.touchMin)
			.contentShape(Circle())
			.accessibilityLabel(label)
	}
}

/// The round account button: the avatar as a 44 pt target that opens the profile sheet. In a screen's
/// glass capsule, and left of "+" in the iPad Chats list header.
struct ShellAccountButton: View {
	let name: String
	var actorID: String? = nil
	let open: () -> Void

	var body: some View {
		Button(action: open) {
			ShellNavAvatar(name: name, actorID: actorID)
				.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
				.contentShape(Circle())
		}
		.buttonStyle(.plain)
		.accessibilityLabel("Account")
	}
}

/// The iPad's avatar: a menu with the workspace and the profile, as the rail's account row had.
struct ShellAccountMenu: View {
	let name: String
	var actorID: String? = nil
	var workspaceName: String?
	let switchWorkspace: () -> Void
	let profile: () -> Void

	var body: some View {
		Menu {
			Button(action: switchWorkspace) { Label("Switch workspace", systemImage: "arrow.left.arrow.right") }
			Button(action: profile) { Label("Profile", systemImage: "person.crop.circle") }
			if let workspaceName {
				Text("Workspace: \(workspaceName)")
			}
		} label: {
			ShellNavAvatar(name: name, actorID: actorID)
				.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
				.contentShape(Circle())
		}
		.accessibilityLabel("Account, workspace and profile")
	}
}

/// The profile button in the bar: a filled accent disc (v15) with the person's one initial.
struct ShellNavAvatar: View {
	let name: String
	/// The person's actor id, to show their picture over the initial once it has loaded.
	var actorID: String? = nil
	@Environment(\.actorPictures) private var pictures

	private var initial: String {
		name.trimmingCharacters(in: .whitespaces).first.map { String($0).uppercased() } ?? "?"
	}

	var body: some View {
		Text(initial)
			.maskinSymbol(17, weight: .bold)
			.foregroundStyle(MaskinSurface.onNavInk)
			.frame(width: MaskinSpace.s14 + MaskinSpace.s2, height: MaskinSpace.s14 + MaskinSpace.s2)
			.background(Circle().fill(MaskinSurface.navInk))
			.overlay {
				if let actorID, let url = pictures.url(actorID) {
					AsyncImage(url: url) { phase in
						if let image = phase.image { image.resizable().scaledToFill() }
					}
					.clipShape(Circle())
				}
			}
			.accessibilityHidden(true)
	}
}

private struct ShellShowsAvatarKey: EnvironmentKey {
	static let defaultValue = true
}

private struct ShellIsPortraitKey: EnvironmentKey {
	static let defaultValue = false
}

extension EnvironmentValues {
	/// True while the app's window is taller than it is wide. Set once by the shell.
	var shellIsPortrait: Bool {
		get { self[ShellIsPortraitKey.self] }
		set { self[ShellIsPortraitKey.self] = newValue }
	}

	/// False inside a sheet, where a root screen's avatar would open a profile sheet over it.
	var shellShowsAvatar: Bool {
		get { self[ShellShowsAvatarKey.self] }
		set { self[ShellShowsAvatarKey.self] = newValue }
	}
}

extension View {
	/// The screen title as the system's large title: on its own row below the bar's glass capsule,
	/// collapsing into the bar as the person scrolls (Apple's pattern for a tab's root screen). macOS keeps the
	/// system title.
	fileprivate func shellTitle(_ title: String?) -> some View {
		#if os(iOS)
			return self
				.navigationTitle(title ?? "")
				.toolbarTitleDisplayMode(title == nil ? .inline : .large)
		#else
			return navigationTitle(title ?? "")
		#endif
	}

	/// iOS 26: search collapses to a toolbar icon that expands into the field when tapped.
	/// A regular search field elsewhere.
	func searchMinimized() -> some View {
		#if os(iOS)
			if #available(iOS 26, *) {
				// The collapsed magnifier sits at the very left of the top bar.
				return AnyView(
					searchToolbarBehavior(.minimize)
						.toolbar { DefaultToolbarItem(kind: .search, placement: .topBarLeading) })
			}
		#endif
		return AnyView(self)
	}
}

extension ToolbarItemPlacement {
	static var shellLeading: ToolbarItemPlacement {
		#if os(iOS)
			.topBarLeading
		#else
			.navigation
		#endif
	}
}

extension View {
	/// Reports whether the screen's scroll view has moved away from its top.
	fileprivate func trackScrolled(_ scrolled: Binding<Bool>) -> some View {
		if #available(iOS 18, macOS 15, *) {
			return AnyView(
				onScrollGeometryChange(for: Bool.self) { geometry in
					geometry.contentOffset.y + geometry.contentInsets.top > MaskinSpace.s14
				} action: { _, isScrolled in
					withAnimation(MaskinMotion.quick) { scrolled.wrappedValue = isScrolled }
				})
		}
		return AnyView(self)
	}
}
