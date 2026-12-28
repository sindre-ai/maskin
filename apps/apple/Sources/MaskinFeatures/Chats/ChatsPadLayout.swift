import MaskinDesign
import MaskinUI
import SwiftUI

/// How the iPad Chats screen lays out its two columns, from the window's shape alone.
///
/// Landscape shows the list (400 pt) beside the thread. Portrait shows it too, 336 pt wide, with the
/// thread taking the rest: opening a chat leaves the list where it is, so the next chat is one tap
/// away. The panel button in the top bar hides and shows it. Only a narrow window (Slide Over, a
/// one-third split) collapses to one column.
enum ChatsPadLayout {
	static let landscapeListWidth: CGFloat = 400
	static let portraitListWidth: CGFloat = 336

	/// Portrait is a window taller than it is wide (this also covers a narrow split-screen window).
	static func isPortrait(_ size: CGSize) -> Bool { size.width < size.height }

	/// The list column's width: the most it takes, and what it asks for.
	static func listWidth(portrait: Bool) -> CGFloat {
		portrait ? portraitListWidth : landscapeListWidth
	}

	/// Which columns show when the window turns or a chat is opened or closed. At regular width the
	/// list shows unless the person hid it with the panel button; a narrow window keeps one column at
	/// a time, so an open chat takes it.
	static func visibility(
		portrait: Bool, hasSelection: Bool, regularWidth: Bool, listHidden: Bool = false
	) -> NavigationSplitViewVisibility {
		if regularWidth { return listHidden ? .detailOnly : .all }
		return portrait && hasSelection ? .detailOnly : .all
	}
}

/// The one row at the top of the iPad Chats list: a search field with Display inside it, and the
/// "+" that starts a conversation. There is no title (the pill names the screen) and no second row
/// of controls. The account avatar lives in the top bar.
struct ChatsListHeader: View {
	@Binding var search: String
	/// The Display options differ from the defaults: the button tints, as the toolbar's did.
	let displayActive: Bool
	let onDisplay: () -> Void
	let onNew: () -> Void
	/// The new-chat button says "New chat" beside its plus while the list is wide enough for it (landscape);
	/// the narrower portrait list keeps the plus alone.
	var labelledNew = false
	/// Opens the workspace's Agents screen; nil hides the button (previews and snapshots).
	var onAgents: (() -> Void)?

	var body: some View {
		HStack(spacing: MaskinSpace.s5) {
			HStack(spacing: MaskinSpace.s5) {
				Image(systemName: "magnifyingglass")
					.foregroundStyle(MaskinColor.ink4)
					.accessibilityHidden(true)
				TextField("Search chats", text: $search)
					.font(MaskinTypeface.sans(MaskinFontSize.t17, relativeTo: .body))
					.submitLabel(.search)
					.autocorrectionDisabled()
					#if os(iOS)
						.textInputAutocapitalization(.never)
					#endif
				if !search.isEmpty {
					Button {
						search = ""
					} label: {
						Image(systemName: "xmark.circle.fill").foregroundStyle(MaskinColor.ink5)
					}
					.buttonStyle(.plain)
					.accessibilityLabel("Clear")
				}
				Button(action: onDisplay) {
					Image(systemName: ShellActions.slidersSymbol)
						.maskinSymbol(MaskinFontSize.t16, weight: .semibold)
						.foregroundStyle(displayActive ? MaskinColor.sigInk : MaskinColor.ink)
						.frame(width: MaskinSpace.s14 + MaskinSpace.s2, height: MaskinSpace.s14 + MaskinSpace.s2)
						.background(Circle().fill(displayActive ? MaskinColor.sigTint : Color.clear))
						.contentShape(Circle())
				}
				.buttonStyle(.plain)
				.accessibilityLabel(displayActive ? "Display, options changed" : "Display")
			}
			.padding(.horizontal, MaskinSpace.s9)
			.frame(height: MaskinSpace.touchMin)
			.maskinGlassCapsule(interactive: true)
			if let onAgents {
				Button(action: onAgents) {
					ShellInkCircle(symbol: "sparkles", label: "Agents")
				}
				.buttonStyle(.plain)
			}
			Button(action: onNew) {
				if labelledNew {
					HStack(spacing: MaskinSpace.s3) {
						Image(systemName: "plus").maskinSymbol(MaskinFontSize.t16, weight: .semibold)
						Text("New chat")
							.font(MaskinTypeface.sans(MaskinFontSize.t15, weight: .semibold, relativeTo: .subheadline))
							.lineLimit(1)
					}
					.foregroundStyle(MaskinSurface.onInverse)
					.padding(.horizontal, MaskinSpace.s8)
					.frame(height: MaskinSpace.touchMin)
					.background(MaskinSurface.inverse, in: Capsule())
					.contentShape(Capsule())
					.accessibilityLabel("New chat")
				} else {
					ShellInkCircle(symbol: "plus", label: "New chat", filled: true)
				}
			}
			.buttonStyle(.plain)
		}
		.padding(.horizontal, MaskinSpace.s9)
		// 44 pt of field plus 8 above and below: the 60 pt row.
		.padding(.vertical, MaskinSpace.s4)
	}
}

/// The panel button at the top left of the iPad Chats screen: hides and shows the chat list.
struct ChatsListToggle: View {
	let isShown: Bool
	let action: () -> Void

	var body: some View {
		Button(action: action) {
			Image(systemName: "sidebar.left")
				.maskinSymbol(MaskinFontSize.t16, weight: .semibold)
				.foregroundStyle(MaskinColor.ink)
				.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
				.background(Circle().fill(isShown ? MaskinColor.sigTint : Color.clear))
				.contentShape(Circle())
		}
		.buttonStyle(.plain)
		.accessibilityLabel("Show or hide chat list")
		.accessibilityValue(isShown ? "on" : "off")
		.accessibilityAddTraits(.isToggle)
	}
}
