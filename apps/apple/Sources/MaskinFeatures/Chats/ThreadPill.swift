import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The row under a message that has a thread: the people in it as overlapping avatars, then
/// "3 replies · last 14:52" or, when some are unread, a brand "2 new replies · 14:52" capsule. Tap
/// opens the thread.
struct ThreadPill: View {
	let summary: ThreadSummary
	/// The pill sits under a bubble on your side of the chat: lean right with it.
	var isOwn = false
	let onOpen: () -> Void

	private static let avatar = MaskinSpace.s12
	private static let overlap = MaskinSpace.s3

	var body: some View {
		Button(action: onOpen) {
			HStack(spacing: MaskinSpace.s4) {
				HStack(spacing: -Self.overlap) {
					ForEach(summary.participants) { person in
						ActorAvatar(
							name: person.name, kind: person.kind == .agent ? .agent : .human, size: Self.avatar,
							seed: person.id
						)
						.overlay(Circle().strokeBorder(MaskinSurface.grouped, lineWidth: 2))
						.accessibilityHidden(true)
					}
				}
				redesignedLabel
			}
			.frame(minHeight: MaskinSpace.touchMin)
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.frame(maxWidth: .infinity, alignment: isOwn ? .trailing : .leading)
		.accessibilityLabel("\(label). Open thread")
	}

	/// What the pill says: "2 new replies · 14:52", with the time of the last reply.
	private var label: String {
		ThreadStateText.pill(summary, clock: ThreadStateText.clock(summary.lastReplyAt))
	}

	/// Read: quiet text, "3 replies · last 14:52". Unread: a brand pill with a dot, "2 new replies · 14:52".
	/// The word "new" carries the state, not only the dot and the colour.
	private var redesignedLabel: some View {
		let unread = summary.unreadCount > 0
		return HStack(spacing: MaskinSpace.s3) {
			if unread {
				Circle().fill(MaskinColor.sigInk).frame(width: MaskinSpace.s3, height: MaskinSpace.s3)
					.accessibilityHidden(true)
			}
			Text(label)
			Image(systemName: "chevron.right").maskinSymbol(MaskinFontSize.t11, weight: .bold)
		}
		.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: unread ? .bold : .medium, relativeTo: .footnote))
		.foregroundStyle(unread ? MaskinColor.sigInk : MaskinColor.ink3)
		.padding(.horizontal, unread ? MaskinSpace.s5 : 0)
		.frame(minHeight: unread ? MaskinSpace.s14 + MaskinSpace.s1 : 0)
		.background(unread ? MaskinColor.sigTint : Color.clear, in: Capsule())
	}
}
