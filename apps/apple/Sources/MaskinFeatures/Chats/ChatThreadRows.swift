import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// A thread in the redesigned Threads list (flag chat-header-threads): who is in it as up to two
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

/// "Threads for this chat" (flag chat-header-threads): the threads of one chat, unread first, then
/// the rest, in one flat list. Opened from the Threads button in the chat's header.
struct ChatThreadsListScreen: View {
	let store: ConversationsStore
	let conversationID: String
	let chatTitle: String
	let onOpen: (ThreadListItem) -> Void

	var body: some View {
		let rows = ThreadStateText.inChat(store.threads, conversationID: conversationID)
		Group {
			if rows.isEmpty {
				if store.threadsFailed {
					EmptyState(symbol: "exclamationmark.bubble", title: "Couldn\u{2019}t load threads") {
						Button("Try again") { Task { await store.refreshThreads() } }
							.buttonStyle(.borderless)
					}
				} else {
					EmptyState(
						symbol: "text.bubble", title: "No threads in this chat yet.",
						message: "Reply in a thread from a message's menu.")
				}
			} else {
				ScrollView {
					LazyVStack(alignment: .leading, spacing: 0) {
						Text("In \(ChatPreviewText.plain(chatTitle))")
							.font(MaskinTypeface.sans(MaskinFontSize.t12, weight: .semibold, relativeTo: .caption))
							.foregroundStyle(MaskinColor.ink4)
							.padding(.horizontal, MaskinSpace.s8)
							.padding(.vertical, MaskinSpace.s4)
						ForEach(Array(rows.enumerated()), id: \.element.id) { index, item in
							if index > 0 { Divider().overlay(MaskinSurface.separator) }
							Button { onOpen(item) } label: { ThreadRedesignRow(item: item, showsChat: false) }
								.buttonStyle(.maskinPressed)
						}
					}
				}
			}
		}
		.background(MaskinSurface.grouped)
		.navigationTitle("Threads")
		#if os(iOS)
		.navigationBarTitleDisplayMode(.inline)
		#endif
		// On appear, not once: coming back from a thread reads the list again, so what you opened is no longer new.
		.onAppear { Task { await store.refreshThreads() } }
		.refreshable { await store.refreshThreads() }
	}
}
