import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The External pill at the top of the Chats list, above the pills or the groups. Only drawn when
/// the person has a support chat (or while it is selected). An unread support chat puts a dot on
/// it, never a count, and never a push on our side. 32pt pill with a 44pt tap area, like the
/// filter pills, so it reads as the same family on the new list and the old one.
struct ExternalPill: View {
	let selected: Bool
	let hasUnread: Bool
	let action: () -> Void

	var body: some View {
		HStack {
			Button {
				MaskinHaptics.play(.selection)
				action()
			} label: {
				HStack(spacing: MaskinSpace.s4 - 1) {
					Text(L10n.tr(ExternalChatCopy.pill))
						.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: .semibold, relativeTo: .subheadline))
					if !selected, hasUnread {
						Circle()
							.fill(MaskinColor.sig)
							.frame(width: ChatListPills.unreadDot, height: ChatListPills.unreadDot)
							.accessibilityHidden(true)
					}
				}
				.foregroundStyle(selected ? MaskinSurface.onInverse : MaskinColor.ink2)
				.padding(.horizontal, MaskinSpace.s8)
				.frame(height: ChatListPills.height)
				.background(selected ? MaskinSurface.inverse : MaskinSurface.card, in: Capsule())
				.frame(minHeight: MaskinSpace.touchMin)
				.contentShape(Capsule())
			}
			.buttonStyle(.maskinPressed)
			.accessibilityAddTraits(selected ? [.isSelected] : [])
			.accessibilityLabel(Self.accessibilityLabel(selected: selected, hasUnread: hasUnread))
			Spacer(minLength: 0)
		}
		.padding(.horizontal, MaskinSpace.s9)
	}

	/// What VoiceOver says: the dot is spoken as "unread", since it is hidden itself.
	static func accessibilityLabel(selected: Bool, hasUnread: Bool) -> String {
		let pill = L10n.tr(ExternalChatCopy.pill)
		return !selected && hasUnread ? L10n.tr("{{pill}}, unread", ["pill": pill]) : pill
	}
}

/// The fixed line at the top of the customer's copy: who can read the chat. Nothing is shown in
/// any other chat, including our own copy.
struct ExternalNoticeLine: View {
	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
			Image(systemName: "info.circle").maskinSymbol(MaskinFontSize.t13, weight: .regular)
			Text(L10n.tr(ExternalChatCopy.notice))
				.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: .regular, relativeTo: .footnote))
				.fixedSize(horizontal: false, vertical: true)
		}
		.foregroundStyle(MaskinColor.ink3)
		.padding(.horizontal, MaskinSpace.s7)
		.padding(.vertical, MaskinSpace.s4)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.btn, style: .continuous))
		.accessibilityElement(children: .combine)
		.accessibilityIdentifier("external-notice")
	}
}
