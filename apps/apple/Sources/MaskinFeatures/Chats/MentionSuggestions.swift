import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The `@` popover above the composer: up to five rows, each a 30pt avatar, the 15pt name and a
/// 13pt role on the right ("Human · Owner", "Agent"). 48pt rows, card radius 20, a soft shadow
/// (spec 7 §1). Tapping a row picks it.
struct MentionSuggestions: View {
	let people: [MentionPerson]
	let onPick: (MentionPerson) -> Void
	/// What follows the @, and who is already in the chat: the picker groups the rows by them while
	/// nothing is typed.
	var query = ""
	var inConversation: Set<String> = []

	init(
		people: [MentionPerson], query: String = "", inConversation: Set<String> = [],
		onPick: @escaping (MentionPerson) -> Void
	) {
		self.people = people
		self.query = query
		self.inConversation = inConversation
		self.onPick = onPick
	}

	/// Source-compatible with the first picker: people without roles. `inConversation` no longer
	/// draws a tag; the roster orders those people first instead.
	init(
		candidates: [ChatParticipant], inConversation: Set<String> = [],
		onPick: @escaping (ChatParticipant) -> Void
	) {
		self.people = candidates.map { MentionPerson(id: $0.id, name: $0.name, kind: $0.kind) }
		self.onPick = { onPick($0.participant) }
	}

	/// Rows are 44pt, the same as the other pickers.
	private static let row: CGFloat = MaskinSpace.touchMin
	private static let avatar: CGFloat = MaskinSpace.s13 + MaskinSpace.s1
	private var shape: RoundedRectangle {
		RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
	}

	var body: some View {
		let shown = Array(people.prefix(MentionRoster.maxRows))
		let sections = PickerSections.mentions(shown, inConversation: inConversation, query: query)
		let rowHeight = Self.row
		VStack(alignment: .leading, spacing: 0) {
			if people.isEmpty {
				Text(PickerSections.noMentionMatch(query: query))
					.font(MaskinTypeface.sans(MaskinFontSize.t15, relativeTo: .subheadline))
					.foregroundStyle(MaskinColor.ink4)
					.padding(.horizontal, MaskinSpace.s8)
					.frame(minHeight: rowHeight)
			} else {
				ForEach(Array(sections.enumerated()), id: \.offset) { _, section in
					if let title = section.title {
						Text(title)
							.font(MaskinTypeface.sans(MaskinFontSize.t12, weight: .semibold, relativeTo: .caption))
							.foregroundStyle(MaskinColor.ink4)
							.padding(.horizontal, MaskinSpace.s8)
							.padding(.top, MaskinSpace.s4)
							.padding(.bottom, MaskinSpace.s2)
					}
					ForEach(Array(section.people.enumerated()), id: \.element.id) { index, person in
						if index > 0 { Rectangle().fill(MaskinSurface.separator).frame(height: 1) }
						Button {
							MaskinHaptics.play(.selection)
							onPick(person)
						} label: {
							HStack(spacing: MaskinSpace.s6) {
								ActorAvatar(
									name: person.name, kind: person.kind == .agent ? .agent : .human, size: Self.avatar,
									seed: person.id)
								Text(person.name)
									.font(MaskinTypeface.sans(MaskinFontSize.t15, weight: .semibold, relativeTo: .subheadline))
									.foregroundStyle(MaskinColor.ink)
									.lineLimit(1)
								Spacer(minLength: MaskinSpace.s4)
								Text(person.roleLabel)
									.font(MaskinTypeface.sans(MaskinFontSize.t13, relativeTo: .footnote))
									.foregroundStyle(MaskinColor.ink5)
									.lineLimit(1)
							}
							.padding(.horizontal, MaskinSpace.s8)
							.frame(minHeight: rowHeight)
							.contentShape(Rectangle())
						}
						.buttonStyle(.maskinPressed)
						.accessibilityLabel("Mention \(person.name), \(person.roleLabel)")
					}
				}
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(MaskinSurface.card, in: shape)
		.overlay(shape.strokeBorder(MaskinSurface.line, lineWidth: 1))
		.shadow(color: MaskinColor.overlayDim.opacity(0.3), radius: MaskinSpace.s8, y: MaskinSpace.s4)
		.accessibilityElement(children: .contain)
	}
}
