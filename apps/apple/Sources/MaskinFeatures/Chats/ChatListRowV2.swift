import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// One chat in the list (spec N, dense title list), by the web rule (chatRowLines): a topical chat leads with its
/// subject on a line of its own, full width, and the agent names under it; a direct chat is one line with the
/// names. There is no message preview on the row (Sebastian, 28 Dec 2026, as web). One trailing slot holds one
/// state: a spinner while an agent works in the chat, else the unread count, else a small count of unread thread replies, else nothing.
/// The date is not in the row: it is in the section header (Today, Yesterday, 18 Dec) and a pinned row has none.
/// A time shows only where the list is grouped some other way, and never on a pinned row. A stopped chat puts
/// its reason on the second line in place of the names; nothing else animates but the spinner.
struct ChatListRowV2: View {
	let conversation: ConversationSummary
	let currentActorID: String?
	/// "Now" for the time label; fixed in snapshot tests.
	var now = Date()
	/// Replies you have not read in this chat's threads; a small count at the trailing slot says so.
	var threadUnread = 0
	/// The time sits in the trailing slot. Off while the list is grouped by date: the header says it.
	var showsTime = false

	private var others: [ChatParticipant] { conversation.others(excluding: currentActorID) }

	private var names: String {
		let shown = others
		return shown.isEmpty ? conversation.title : shown.map(\.name).joined(separator: ", ")
	}

	/// The title line and the line under it: the subject then the agent names for a topical chat, the name alone
	/// for a direct message.
	private var lines: ChatListRowLines {
		ChatListRowLines.make(
			title: conversation.title, isDirect: conversation.isDirect, names: others.map(\.name), fallbackName: names)
	}

	private var workingNames: [String] {
		let ids = Set(conversation.workingAgentIDs)
		return conversation.participants.filter { ids.contains($0.id) }.map(\.name)
	}

	private var isWorking: Bool { conversation.previewMarker == .working }

	var body: some View {
		HStack(alignment: .center, spacing: MaskinSpace.s7) {
			ConversationAvatar(
				participants: others, size: ConversationRow.avatarSize, working: false)
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				// The title is a line of its own, so a long one ("Personal Assistant to Sebastian") only cuts
				// when the line is truly full. Nothing sits beside it.
				Text(lines.primary)
					.font(
						MaskinTypeface.sans(
							MaskinFontSize.t17, weight: conversation.isUnread ? .bold : .semibold, relativeTo: .body)
					)
					.foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
					.frame(maxWidth: .infinity, alignment: .leading)
				secondLine
			}
			.frame(maxWidth: .infinity, alignment: .leading)
			trailing
		}
		.contentShape(Rectangle())
		.accessibilityElement(children: .combine)
		.accessibilityLabel(accessibilityLabel)
	}

	/// The trailing slot: one state. A spinner while an agent works here, else the unread count at the right
	/// edge (brand blue), else the count of unread thread replies, else nothing. The time, where the list
	/// shows one, sits before it.
	@ViewBuilder private var trailing: some View {
		HStack(spacing: MaskinSpace.s3) {
			if showsTime, !conversation.pinned, let date = conversation.activityDate {
				Text(ChatListTime.label(for: date, now: now))
					.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption))
					.foregroundStyle(MaskinColor.inkPlaceholder)
					.lineLimit(1)
					.fixedSize()
			}
			if isWorking {
				ProgressView().controlSize(.small).accessibilityHidden(true)
			} else if conversation.isUnread {
				UnreadBadge(count: conversation.unreadCount)
			} else if threadUnread > 0 {
				HStack(spacing: MaskinSpace.s1) {
					Image(systemName: "bubble.left.and.text.bubble.right")
						.maskinSymbol(MaskinFontSize.t11, weight: .medium)
						.accessibilityHidden(true)
					Text("\(threadUnread)").font(MaskinTypeface.sans(MaskinFontSize.t12, weight: .semibold, relativeTo: .caption))
				}
				.foregroundStyle(MaskinColor.sigInk)
				.fixedSize()
			}
		}
		.fixedSize()
	}

	// MARK: Pieces

	/// The line under the title: the reason when the chat stopped, else the agent names (or the title kept under
	/// the names while the chat has no subject). A direct message has none.
	@ViewBuilder
	private var secondLine: some View {
		if case .error(let reason) = conversation.previewMarker {
			HStack(alignment: .top, spacing: MaskinSpace.s3) {
				Circle().fill(MaskinColor.danger).frame(width: Self.markerDot, height: Self.markerDot)
					.padding(.top, MaskinSpace.s3).accessibilityHidden(true)
				Text(reason.line)
					.font(MaskinTypeface.sans(MaskinFontSize.t15, weight: .medium, relativeTo: .subheadline))
					.foregroundStyle(MaskinColor.danger)
					.lineLimit(1)
			}
			.frame(maxWidth: .infinity, alignment: .leading)
		} else if let secondary = lines.secondary {
			Text(secondary)
				.font(MaskinTypeface.sans(MaskinFontSize.t15, relativeTo: .subheadline))
				.foregroundStyle(MaskinColor.ink4)
				.lineLimit(1)
				.frame(maxWidth: .infinity, alignment: .leading)
		}
	}

	/// "Forge is working…", "Forge, Sage are working…".
	private var workingText: String {
		let names = workingNames
		guard !names.isEmpty else { return L10n.tr("Working…") }
		let joined = names.joined(separator: ", ")
		if names.count == 1 { return L10n.tr("{{names}} is working…", ["names": joined]) }
		return L10n.tr("{{names}} are working…", ["names": joined])
	}

	/// What a screen reader hears: the marker as words, never only a colour.
	private var accessibilityLabel: String {
		var parts = [lines.primary] + (lines.secondary.map { [$0] } ?? [])
		switch conversation.previewMarker {
		case .error(let reason): parts.append(reason.accessibilityLabel)
		case .working: parts.append(workingText)
		case nil: break
		}
		if let line = ThreadUnreadLine.text(count: threadUnread) { parts.append(line) }
		if conversation.isUnread { parts.append(L10n.tr("Unread")) }
		if conversation.pinned { parts.append(L10n.tr("Pinned")) }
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

/// A group heading: a plain label, no count. Pinned and Today carry a chevron that folds the section.
struct ChatListGroupHeader: View {
	let label: String
	var folds = false
	var folded = false
	var toggle: () -> Void = {}

	var body: some View {
		if folds {
			Button(action: toggle) {
				HStack(spacing: MaskinSpace.s3) {
					title
					Image(systemName: "chevron.down")
						.maskinSymbol(MaskinFontSize.t12, weight: .semibold)
						.foregroundStyle(MaskinColor.ink5)
						.rotationEffect(.degrees(folded ? -90 : 0))
						.accessibilityHidden(true)
					Spacer(minLength: 0)
				}
				.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.accessibilityLabel(label)
			.accessibilityHint(folded ? L10n.tr("Shows the chats") : L10n.tr("Hides the chats"))
		} else {
			title
		}
	}

	private var title: some View {
		Text(label)
			.font(MaskinTypeface.sans(MaskinFontSize.t15, weight: .semibold, relativeTo: .subheadline))
			.foregroundStyle(MaskinColor.ink)
			.textCase(nil)
			.padding(.top, folds ? 0 : MaskinSpace.s12)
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
