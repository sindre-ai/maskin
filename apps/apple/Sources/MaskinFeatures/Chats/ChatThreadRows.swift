import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// A thread in the redesigned Threads list: who is in it as up to two
/// avatars (a dot on them when there is news), the thread starter as the title, then
/// "2 new replies · 14:52" or "3 replies · last from Code Reviewer". Same wording as the web row.
struct ThreadRedesignRow: View {
	let item: ThreadListItem
	/// The chat's name above the title. Left out inside one chat's own list.
	var showsChat = true

	private static let avatar = MaskinSpace.s14 + MaskinSpace.s2
	private static let shownPeople = 2

	var body: some View {
		let unread = item.isUnread
		let state = ThreadStateText.row(item, clock: ThreadStateText.clock(item.summary.lastReplyAt ?? item.root.createdAt))
		HStack(alignment: .top, spacing: MaskinSpace.s6) {
			people(unread: unread)
			VStack(alignment: .leading, spacing: MaskinSpace.s2) {
				if showsChat {
					Text(ChatPreviewText.plain(item.conversationTitle))
						.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption))
						.foregroundStyle(MaskinColor.ink4)
						.lineLimit(1)
				}
				Text("\(item.root.actorName): \(ChatPreviewText.plain(item.root.content))")
					.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: unread ? .semibold : .medium, relativeTo: .subheadline))
					.foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
				Text(state)
					.font(MaskinTypeface.sans(MaskinFontSize.t12, weight: unread ? .bold : .regular, relativeTo: .caption))
					.foregroundStyle(unread ? MaskinColor.sigInk : MaskinColor.ink4)
					.lineLimit(1)
			}
			Spacer(minLength: 0)
		}
		.padding(.horizontal, MaskinSpace.s8)
		.padding(.vertical, MaskinSpace.s6)
		.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin, alignment: .leading)
		.contentShape(Rectangle())
		.accessibilityElement(children: .combine)
		.accessibilityLabel("\(item.conversationTitle). \(item.root.actorName): \(ChatPreviewText.plain(item.root.content)). \(state)")
	}

	/// Two avatars at most, then +N; the news dot sits on the first.
	private func people(unread: Bool) -> some View {
		let all = item.summary.participants.isEmpty
			? [ChatParticipant(id: item.root.actorID, name: item.root.actorName, kind: item.root.author)]
			: item.summary.participants
		let shown = Array(all.prefix(Self.shownPeople))
		let extra = all.count - shown.count
		return HStack(spacing: -MaskinSpace.s3) {
			ForEach(shown) { person in
				ActorAvatar(
					name: person.name, kind: person.kind == .agent ? .agent : .human, size: Self.avatar, seed: person.id
				)
				.overlay(Circle().strokeBorder(MaskinSurface.card, lineWidth: 2))
			}
			if extra > 0 {
				Text("+\(extra)")
					.font(MaskinTypeface.sans(MaskinFontSize.t11, weight: .bold, relativeTo: .caption2))
					.foregroundStyle(MaskinColor.ink2)
					.frame(width: Self.avatar, height: Self.avatar)
					.background(MaskinSurface.fill, in: Circle())
					.overlay(Circle().strokeBorder(MaskinSurface.card, lineWidth: 2))
			}
		}
		.overlay(alignment: .topLeading) {
			if unread {
				Circle().fill(MaskinColor.sigInk).frame(width: MaskinSpace.s4, height: MaskinSpace.s4)
					.overlay(Circle().strokeBorder(MaskinSurface.card, lineWidth: 2))
					.offset(x: -MaskinSpace.s1, y: -MaskinSpace.s1)
			}
		}
		.accessibilityHidden(true)
	}
}
