import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// One chat in the new list (chat list design spec v12 and its states addendum): three lines like
/// Apple Mail. Line 1 is the chat's subject, on a line of its own so a long one only cuts when the line
/// is full. Line 2 is the agent names with the time and the unread count at its right end, line 3 the
/// preview (one line). A direct message has no subject, so line 1 is the person or agent and it has two
/// lines, the time and count beside the preview. A chat with no real subject yet keeps the names on
/// line 1 and its title on line 2. The unread count is the badge at the right edge. The preview line
/// carries at most one marker,
/// in the order error, working; nothing animates.
struct ChatListRowV2: View {
	let conversation: ConversationSummary
	let currentActorID: String?
	/// "Now" for the time label; fixed in snapshot tests.
	var now = Date()
	/// Replies you have not read in this chat's threads; the row says so under the preview.
	var threadUnread = 0

	private var others: [ChatParticipant] { conversation.others(excluding: currentActorID) }

	private var names: String {
		let shown = others
		return shown.isEmpty ? conversation.title : shown.map(\.name).joined(separator: ", ")
	}

	/// The two text lines above the preview: subject then agents for a topical chat, the name alone
	/// for a direct message.
	private var lines: ChatListRowLines {
		ChatListRowLines.make(
			title: conversation.title, isDirect: conversation.isDirect, names: others.map(\.name), fallbackName: names)
	}

	private var workingNames: [String] {
		let ids = Set(conversation.workingAgentIDs)
		return conversation.participants.filter { ids.contains($0.id) }.map(\.name)
	}

	var body: some View {
		HStack(alignment: .top, spacing: MaskinSpace.s7) {
			ConversationAvatar(
				participants: others, size: ConversationRow.avatarSize, working: false)
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				// The first line is the name or subject alone, so a long one ("Personal Assistant to
				// Sebastian") only cuts when the line is truly full. The time sits on the second line.
				Text(lines.primary)
					.font(
						MaskinTypeface.sans(
							MaskinFontSize.t17, weight: conversation.isUnread ? .bold : .semibold, relativeTo: .body)
					)
					.foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
					.frame(maxWidth: .infinity, alignment: .leading)
				if let secondary = lines.secondary {
					HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
						Text(secondary)
							.font(MaskinTypeface.sans(MaskinFontSize.t15, weight: .medium, relativeTo: .subheadline))
							.foregroundStyle(lines.secondaryIsNames ? MaskinColor.ink2 : MaskinColor.ink)
							.lineLimit(1)
						Spacer(minLength: MaskinSpace.s3)
						trailing
					}
					previewLine.frame(maxWidth: .infinity, alignment: .leading)
				} else {
					// A direct message has no second text line: the preview takes it, the time beside it.
					HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
						previewLine.frame(maxWidth: .infinity, alignment: .leading)
						trailing
					}
				}
				if let line = ThreadUnreadLine.text(count: threadUnread) {
					Text(line)
						.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: .medium, relativeTo: .footnote))
						.foregroundStyle(MaskinColor.sigInk)
						.lineLimit(1)
				}
			}
			.frame(maxWidth: .infinity, alignment: .leading)
		}
		.contentShape(Rectangle())
		.accessibilityElement(children: .combine)
		.accessibilityLabel(accessibilityLabel)
	}

	/// The time, then the unread count at the right edge (brand blue). A pinned row says nothing of
	/// being pinned here: its section already does.
	@ViewBuilder private var trailing: some View {
		HStack(spacing: MaskinSpace.s3) {
			if let date = conversation.activityDate {
				Text(ChatListTime.label(for: date, now: now))
					.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption))
					.foregroundStyle(MaskinColor.inkPlaceholder)
					.lineLimit(1)
					.fixedSize()
			}
			if conversation.isUnread { UnreadBadge(count: conversation.unreadCount) }
		}
		.fixedSize()
	}

	// MARK: Pieces

	@ViewBuilder
	private var previewLine: some View {
		HStack(alignment: .top, spacing: MaskinSpace.s3) {
			switch conversation.previewMarker {
			case .error(let reason):
				Circle().fill(MaskinColor.danger).frame(width: Self.markerDot, height: Self.markerDot)
					.padding(.top, MaskinSpace.s3).accessibilityHidden(true)
				Text(reason.line)
					.font(MaskinTypeface.sans(MaskinFontSize.t15, weight: .medium, relativeTo: .subheadline))
					.foregroundStyle(MaskinColor.danger)
					.lineLimit(1)
			case .working:
				// One line of text, no ring.
				Text(workingText).font(MaskinTypeface.sans(MaskinFontSize.t15, relativeTo: .subheadline))
					.foregroundStyle(MaskinColor.ink4).lineLimit(1)
			case nil:
				previewText.foregroundStyle(MaskinColor.ink4).lineLimit(1)
			}
		}
		.multilineTextAlignment(.leading)
	}

	private var previewText: Text {
		let pieces = conversation.snippet.map(ChatPreviewText.linePieces) ?? []
		guard !pieces.isEmpty else { return Text(ConversationRowStatus.noMessages) }
		return ChatPreviewLine.text("", pieces: pieces).font(
			MaskinTypeface.sans(MaskinFontSize.t15, relativeTo: .subheadline))
	}

	/// "Forge is working…", "Forge, Sage are working…".
	private var workingText: String {
		let names = workingNames
		guard !names.isEmpty else { return "Working…" }
		return "\(names.joined(separator: ", ")) \(names.count == 1 ? "is" : "are") working…"
	}

	/// What a screen reader hears: the marker as words, never only a colour.
	private var accessibilityLabel: String {
		var parts = [lines.primary] + (lines.secondary.map { [$0] } ?? [])
		switch conversation.previewMarker {
		case .error(let reason): parts.append(reason.accessibilityLabel)
		case .working: parts.append(workingText)
		case nil: break
		}
		if let snippet = conversation.snippet, conversation.previewMarker == nil {
			parts.append(ChatPreviewText.plain(snippet))
		}
		if let line = ThreadUnreadLine.text(count: threadUnread) { parts.append(line) }
		if conversation.isUnread { parts.append("Unread") }
		if conversation.pinned { parts.append("Pinned") }
		return parts.joined(separator: ", ")
	}

	static let markerDot: CGFloat = 8
	static let ring: CGFloat = 11
}

/// The pills above the list: All, Direct, Unread, Working, Later. 32pt pills with a 44pt tap
/// area; the selected one is filled ink with inverted text; the others show their count when it is
/// above 0. They scroll sideways in one row.
struct ChatListPills: View {
	@Binding var filter: ChatListFilter
	let counts: [ChatListFilter: Int]

	var body: some View {
		ScrollView(.horizontal, showsIndicators: false) {
			HStack(spacing: MaskinSpace.s4 - 1) {
				ForEach(ChatListFilter.allCases) { pill in
					pillButton(pill)
				}
			}
			.padding(.horizontal, MaskinSpace.s9)
		}
		.scrollClipDisabled()
		.accessibilityElement(children: .contain)
		.accessibilityLabel("Filter chats")
	}

	@ViewBuilder
	private func pillButton(_ pill: ChatListFilter) -> some View {
		let on = pill == filter
		let count = pill == .all ? 0 : (counts[pill] ?? 0)
		Button {
			MaskinHaptics.play(.selection)
			filter = pill
		} label: {
			HStack(spacing: MaskinSpace.s4 - 1) {
				Text(pill.label)
					.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: .semibold, relativeTo: .subheadline))
				if !on, count > 0 {
					Text("\(count)")
						.font(MaskinTypeface.mono(MaskinFontSize.t11, weight: .semibold, relativeTo: .caption2))
						.foregroundStyle(MaskinColor.ink4)
				}
			}
			.foregroundStyle(on ? MaskinSurface.onInverse : MaskinColor.ink2)
			.padding(.horizontal, MaskinSpace.s8)
			.frame(height: Self.height)
			.background(on ? MaskinSurface.inverse : MaskinSurface.card, in: Capsule())
			// The pill is 32pt; the tap area is 44pt.
			.frame(minHeight: MaskinSpace.touchMin)
			.contentShape(Capsule())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityAddTraits(on ? [.isSelected] : [])
		.accessibilityLabel(count > 0 && !on ? "\(pill.label), \(count)" : pill.label)
		.id(pill)
	}

	static let height: CGFloat = 32
	/// The dot on the External pill, the same size as a row's unread dot.
	static let unreadDot: CGFloat = 7
}

/// A group heading: a plain label, no count.
struct ChatListGroupHeader: View {
	let label: String

	var body: some View {
		Text(label)
			.font(MaskinTypeface.sans(MaskinFontSize.t15, weight: .semibold, relativeTo: .subheadline))
			.foregroundStyle(MaskinColor.ink)
			.textCase(nil)
			.padding(.top, MaskinSpace.s12)
			.accessibilityAddTraits(.isHeader)
	}
}

/// Six rows of placeholders at the row height, shown while the first page loads. The pills draw at
/// once with no counts.
struct ChatListSkeleton: View {
	var body: some View {
		VStack(spacing: 0) {
			ForEach(0..<6, id: \.self) { _ in
				HStack(alignment: .top, spacing: MaskinSpace.s7) {
					RoundedRectangle(cornerRadius: ConversationRow.avatarSize * 0.3, style: .continuous)
						.fill(MaskinSurface.fill)
						.frame(width: ConversationRow.avatarSize, height: ConversationRow.avatarSize)
					VStack(alignment: .leading, spacing: MaskinSpace.s4) {
						SkeletonBlock(height: MaskinSpace.s8).containerRelativeFrame(.horizontal) { w, _ in w * 0.5 }
						SkeletonBlock(height: MaskinSpace.s7).containerRelativeFrame(.horizontal) { w, _ in w * 0.35 }
						SkeletonBlock(height: MaskinSpace.s7).frame(maxWidth: .infinity)
					}
				}
				.padding(.vertical, MaskinSpace.s7)
				.padding(.horizontal, MaskinSpace.s9)
			}
		}
		.accessibilityElement(children: .ignore)
		.accessibilityLabel("Loading chats")
	}
}

/// What a chat row says on its first two lines. A topical chat leads with its subject and puts the
/// agent names under it; a direct message, or a chat with no subject of its own, leads with the names.
struct ChatListRowLines: Equatable {
	var primary: String
	var secondary: String?
	/// The second line is the agent names (a topical chat), not the title.
	var secondaryIsNames = false

	static func make(title rawTitle: String, isDirect: Bool, names: [String], fallbackName: String) -> ChatListRowLines {
		let joined = names.joined(separator: ", ")
		if isDirect { return ChatListRowLines(primary: fallbackName, secondary: nil) }
		let title = ChatPreviewText.plain(rawTitle)
		let isSubject =
			!ConversationSummary.isPlaceholder(title) && !names.contains(title) && title != joined
			&& title != ThreadLayout.defaultTitle(for: names)
		if isSubject, !joined.isEmpty {
			return ChatListRowLines(primary: title, secondary: joined, secondaryIsNames: true)
		}
		// No subject yet: the names lead, and the title stays under them unless it only repeats them.
		let repeatsNames = names.contains(title) || title == joined || title.isEmpty
		return ChatListRowLines(primary: fallbackName, secondary: repeatsNames ? nil : title)
	}
}
