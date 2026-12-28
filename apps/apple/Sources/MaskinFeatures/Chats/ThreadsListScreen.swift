import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Every thread you started or replied in, across your chats: NEW (replies you have not read),
/// then EARLIER. A row names the chat the thread lives in, the newest line and the reply count.
struct ThreadsListScreen: View {
	let store: ConversationsStore
	let onOpen: (ThreadListItem) -> Void

	var body: some View {
		let sections = store.threadSections
		Group {
			if sections.isEmpty {
				EmptyState(
					symbol: "text.bubble", title: "No threads yet",
					message: "Reply in a thread from a message's menu. Threads you are in show up here.")
			} else {
				ScrollView {
					VStack(alignment: .leading, spacing: MaskinSpace.s9) {
						section("New", items: sections.new)
						section("Earlier", items: sections.earlier)
					}
					.padding(.horizontal, MaskinSpace.s9)
					.padding(.vertical, MaskinSpace.s5)
				}
			}
		}
		.background(MaskinSurface.grouped)
		.navigationTitle("Threads")
		#if os(iOS)
		.navigationBarTitleDisplayMode(.inline)
		#endif
		.task { await store.refreshThreads() }
		.refreshable { await store.refreshThreads() }
	}

	@ViewBuilder
	private func section(_ title: String, items: [ThreadListItem]) -> some View {
		if !items.isEmpty {
			VStack(alignment: .leading, spacing: MaskinSpace.s4) {
				TeamSectionHeader(label: title, count: nil).padding(.horizontal, MaskinSpace.s2)
				VStack(spacing: 0) {
					ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
						if index > 0 { Divider().overlay(MaskinSurface.separator) }
						Button {
							onOpen(item)
						} label: {
							// The same row the chat's own list uses.
							ThreadRedesignRow(item: item)
						}
						.buttonStyle(.maskinPressed)
					}
				}
				.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
				.overlay(
					RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous)
						.strokeBorder(MaskinSurface.line, lineWidth: 1))
			}
		}
	}
}

/// The Threads row at the top of Team when the filter chips (which carry their own Threads chip)
/// are off: an icon, "Threads", how many replies are unread, and a chevron.
struct ThreadsEntryRow: View {
	let unread: Int
	let onOpen: () -> Void

	var body: some View {
		Button {
			MaskinHaptics.play(.selection)
			onOpen()
		} label: {
			HStack(spacing: MaskinSpace.s7) {
				Image(systemName: "bubble.left.and.text.bubble.right")
					.maskinSymbol(MaskinFontSize.t15, weight: .medium)
					.foregroundStyle(MaskinColor.ink3)
					.frame(width: MaskinSpace.s14 + MaskinSpace.s1, height: MaskinSpace.s14 + MaskinSpace.s1)
					.background(MaskinSurface.fill, in: Circle())
					.accessibilityHidden(true)
				Text("Threads")
					.font(MaskinTypeface.sans(MaskinFontSize.t16, weight: .semibold, relativeTo: .body))
					.foregroundStyle(MaskinColor.ink)
				Spacer(minLength: MaskinSpace.s4)
				if unread > 0 { UnreadBadge(count: unread) }
				Image(systemName: "chevron.right")
					.maskinSymbol(MaskinFontSize.t13, weight: .semibold)
					.foregroundStyle(MaskinColor.inkPlaceholder)
			}
			.padding(.horizontal, MaskinSpace.s8 + 1)
			.frame(minHeight: MaskinSpace.touchMin + MaskinSpace.s4)
			.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadiusLarge.tile, style: .continuous))
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityLabel(unread > 0 ? "Threads, \(unread) new \(unread == 1 ? "reply" : "replies")" : "Threads")
	}
}

/// The Agents row under Threads at the top of the Chats list: the workspace-wide Agents screen, the same one
/// as the profile menu. It lives here and not inside each chat, because it has nothing to do with the chat
/// you are in.
struct AgentsEntryRow: View {
	let onOpen: () -> Void

	var body: some View {
		Button {
			MaskinHaptics.play(.selection)
			onOpen()
		} label: {
			HStack(spacing: MaskinSpace.s7) {
				Image(systemName: "sparkles")
					.maskinSymbol(MaskinFontSize.t15, weight: .medium)
					.foregroundStyle(MaskinColor.ink3)
					.frame(width: MaskinSpace.s14 + MaskinSpace.s1, height: MaskinSpace.s14 + MaskinSpace.s1)
					.background(MaskinSurface.fill, in: Circle())
					.accessibilityHidden(true)
				Text("Agents")
					.font(MaskinTypeface.sans(MaskinFontSize.t16, weight: .semibold, relativeTo: .body))
					.foregroundStyle(MaskinColor.ink)
				Spacer(minLength: MaskinSpace.s4)
				Image(systemName: "chevron.right")
					.maskinSymbol(MaskinFontSize.t13, weight: .semibold)
					.foregroundStyle(MaskinColor.inkPlaceholder)
			}
			.padding(.horizontal, MaskinSpace.s8 + 1)
			.frame(minHeight: MaskinSpace.touchMin + MaskinSpace.s4)
			.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadiusLarge.tile, style: .continuous))
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityLabel("Agents")
	}
}
