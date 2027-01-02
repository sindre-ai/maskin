import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// One hit of the Chats list search: the chat's people as the avatar, the title with the typed
/// words highlighted, and the line that matched. A chat the default list leaves out carries a
/// quiet Archived chip and a dimmed avatar.
struct ChatSearchRow: View {
	let hit: ChatSearchHit
	let query: String
	/// The people in the chat when the list has loaded it. A hit it never loaded shows the chat glyph,
	/// never initials made from the title.
	let participants: [ChatParticipant]
	let isArchived: Bool


	var body: some View {
		HStack(alignment: .top, spacing: MaskinSpace.s7) {
			Group {
				if participants.isEmpty {
					Image(systemName: "bubble.left.and.bubble.right")
						.foregroundStyle(MaskinColor.ink4)
						.frame(width: MaskinSpace.s14 + MaskinSpace.s4, height: MaskinSpace.s14 + MaskinSpace.s4)
						.background(
							MaskinSurface.fill,
							in: RoundedRectangle(cornerRadius: (MaskinSpace.s14 + MaskinSpace.s4) * 0.3, style: .continuous))
				} else {
					ConversationAvatar(participants: participants, size: MaskinSpace.s14 + MaskinSpace.s4)
				}
			}
			.opacity(isArchived ? 0.5 : 1)
			.accessibilityHidden(true)
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				HStack(spacing: MaskinSpace.s3) {
					HighlightedText(text: hit.title, query: query)
						.font(MaskinTypeface.sans(MaskinFontSize.t16, weight: .semibold, relativeTo: .body))
						.foregroundStyle(isArchived ? MaskinColor.ink4 : MaskinColor.ink)
						.lineLimit(1)
					if isArchived {
						Text("Archived")
							.font(MaskinTypeface.sans(MaskinFontSize.t12, weight: .medium, relativeTo: .caption))
							.foregroundStyle(MaskinColor.ink4)
							.padding(.horizontal, MaskinSpace.s3)
							.padding(.vertical, MaskinSpace.s1)
							.background(MaskinSurface.fill, in: Capsule())
					}
					Spacer(minLength: MaskinSpace.s2)
					if let updatedAt = hit.updatedAt {
						// The clock form, as the web Chats hits: a time, a weekday, then a date.
						RelativeTime(updatedAt, style: .clock)
							.maskinText(.caption)
							.foregroundStyle(MaskinColor.ink5)
					}
				}
				if let line = ChatSearchRules.line(for: hit, query: query) {
					HighlightedText(text: SearchHighlight.snippet(of: SearchHighlight.plain(line), around: query), query: query)
						.maskinText(.subhead)
						.foregroundStyle(MaskinColor.ink4)
						.lineLimit(2)
				}
			}
		}
		.padding(.vertical, MaskinSpace.s2)
		.contentShape(Rectangle())
		.accessibilityElement(children: .combine)
		.accessibilityLabel(isArchived ? "\(hit.title), archived" : hit.title)
	}
}

/// Above an archived chat that was opened from search: "Archived. Unarchive". Opening a chat
/// never unarchives it; the button does.
struct ArchivedChatBar: View {
	let onUnarchive: () -> Void

	var body: some View {
		HStack(spacing: MaskinSpace.s5) {
			Image(systemName: "archivebox")
				.maskinSymbol(MaskinFontSize.t13, weight: .medium)
				.foregroundStyle(MaskinColor.ink4)
				.accessibilityHidden(true)
			Text("Archived.")
				.maskinText(.subhead)
				.foregroundStyle(MaskinColor.ink4)
			Spacer(minLength: MaskinSpace.s4)
			Button("Unarchive") {
				MaskinHaptics.play(.selection)
				onUnarchive()
			}
			.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: .semibold, relativeTo: .subheadline))
			.foregroundStyle(MaskinColor.ink2)
			.buttonStyle(.maskinPressed)
			.accessibilityLabel("Unarchive this chat")
		}
		.padding(.horizontal, MaskinSpace.s9)
		.padding(.vertical, MaskinSpace.s4)
		.frame(maxWidth: .infinity)
		.background(MaskinSurface.fill)
		.accessibilityElement(children: .contain)
	}
}
