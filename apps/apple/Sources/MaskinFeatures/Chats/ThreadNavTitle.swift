import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// What the nav bar says under the title (spec 7 §4): a live state in `sigInk`, or a quiet label in
/// `fg5`. Direct chats show nothing when quiet; flow chats show `{flow} flow`.
enum ThreadNavStatus: Equatable {
	case live(String)
	case quiet(String)

	var text: String {
		switch self {
		case .live(let s), .quiet(let s): s
		}
	}

	var isLive: Bool {
		if case .live = self { return true }
		return false
	}
}

/// Pure rules for the nav bar, so the variants can be checked without rendering.
enum ThreadNav {
	/// The chat's lead name (its agent, else the other person), or up to three members for a group.
	/// A flow channel is titled with the flow's name.
	static func title(
		participants: [ChatParticipant], currentActorID: String, fallback: String, flow: ChatFlowContext?
	) -> String {
		if let flow { return flow.name }
		let others = participants.filter { $0.id != currentActorID }
		let shown = others.isEmpty ? participants : others
		guard !shown.isEmpty else { return fallback }
		if shown.count == 1 { return shown[0].name }
		let names = shown.prefix(3).map(\.name).joined(separator: ", ")
		return shown.count > 3 ? "\(names) +\(shown.count - 3)" : names
	}

	/// The chat's own title when it has one: a custom topic in a one-to-one or in a group ("Daily
	/// Commitments"), not the person's name or a list made from names; nil otherwise, so the nav bar
	/// falls back to `title`. The people go on the line under it, and may truncate there.
	static func topic(
		chatTitle: String, participants: [ChatParticipant], currentActorID: String, flow: ChatFlowContext?
	) -> String? {
		guard flow == nil else { return nil }
		let others = participants.filter { $0.id != currentActorID }
		guard !others.isEmpty else { return nil }
		let names = others.map(\.name)
		let title = chatTitle.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !title.isEmpty, title != ThreadLayout.defaultTitle(for: names), !names.contains(title) else { return nil }
		guard !isNameList(title, among: participants.map(\.name)) else { return nil }
		return ChatPreviewText.plain(title)
	}

	/// "Magnus, Commitment Coach" or "Magnus, Sam +2": a title that is only a list of the chat's own
	/// people, which is the default and says nothing the people line does not.
	static func isNameList(_ title: String, among names: [String]) -> Bool {
		let parts = title.components(separatedBy: ", ").map { part -> String in
			// A trailing "+N" on the last name ("Sam +2") is the default's way of cutting a long list.
			guard let plus = part.range(of: #" \+\d+$"#, options: .regularExpression) else { return part }
			return String(part[..<plus.lowerBound])
		}
		return parts.count > 1 && parts.allSatisfy { names.contains($0) }
	}

	/// `typing…` / `replying…` / `working` while anyone is live; otherwise `{flow} flow` for a flow
	/// chat and nothing for a direct one. A flow channel with several live agents says `n working`
	/// and a single live agent `{name} working`.
	static func status(
		presences: [(agent: ChatParticipant, presence: ChatAgentPresence)], flow: ChatFlowContext?
	) -> ThreadNavStatus? {
		if presences.count > 1, flow != nil { return .live(L10n.tr("{{count}} working", ["count": String(presences.count)])) }
		// A flow channel is titled with the flow, so the line names who is working ("Developer working").
		if flow != nil, let only = presences.first, presences.count == 1 {
			return .live(L10n.tr("{{name}} working", ["name": only.agent.name]))
		}
		if !presences.isEmpty { return .live(L10n.tr("working")) }
		if let flow { return .quiet(L10n.tr("{{name}} flow", ["name": flow.name])) }
		return nil
	}

	/// What a tap on the name in the nav bar opens: a flow channel's flow, a direct agent chat's
	/// agent page, People in a group chat, and a rename in a one-to-one chat with a person.
	enum TitleTap: Equatable { case openFlow, openAgent, people, rename }

	static func titleTap(canOpenFlow: Bool, counterpart: ChatParticipant?, canOpenAgent: Bool) -> TitleTap {
		if canOpenFlow { return .openFlow }
		guard let counterpart else { return .people }
		return counterpart.kind == .agent && canOpenAgent ? .openAgent : .rename
	}

	/// The people button's text under the title: the others by name, two at
	/// most then "+N"; "You and Developer" in a chat of two, so it does not repeat the title.
	static func peopleLine(participants: [ChatParticipant], currentActorID: String) -> String {
		let others = participants.filter { $0.id != currentActorID }
		switch others.count {
		case 0: return L10n.tr("Just you")
		case 1: return L10n.tr("You and {{name}}", ["name": others[0].name])
		case 2: return others.map(\.name).joined(separator: ", ")
		default: return "\(others.prefix(2).map(\.name).joined(separator: ", ")) +\(others.count - 2)"
		}
	}
}

/// The centred nav-bar title: 16pt bold name with the 12pt status line under it.
struct ThreadNavTitle: View {
	let title: String
	var status: ThreadNavStatus?
	/// A pin after the title when the chat is pinned.
	var pinned = false
	var onTap: (() -> Void)?
	/// What a tap does, for VoiceOver; defaults to opening the flow.
	var hint: String?
	/// A tap target at least this tall, the text kept at the top of it. The nav bar is no taller than
	/// the target, so the people line is drawn over its lower part.
	var tapHeight: CGFloat?

	var body: some View {
		let content = VStack(spacing: 0) {
			HStack(spacing: MaskinSpace.s2) {
				Text(title)
					.font(MaskinTypeface.sans(MaskinFontSize.t16, weight: .bold, relativeTo: .headline))
					.foregroundStyle(MaskinColor.ink).lineLimit(1)
				if pinned {
					Image(systemName: "pin.fill")
						.maskinSymbol(MaskinFontSize.t11, weight: .semibold)
						.foregroundStyle(MaskinColor.ink4)
						.accessibilityLabel("Pinned")
				}
			}
			if let status {
				Text(status.text)
					.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption))
					.foregroundStyle(statusColor(status)).lineLimit(1)
					.transition(.opacity)
			}
		}
		.animation(MaskinMotion.quick, value: status)
		.accessibilityElement(children: .combine)
		.accessibilityAddTraits(.isHeader)
		if let onTap {
			Button(action: onTap) { content.frame(minHeight: tapHeight, alignment: .top).contentShape(Rectangle()) }
				.buttonStyle(.maskinPressed)
				.accessibilityHint(hint ?? L10n.tr("Opens the flow"))
		} else {
			content
		}
	}

	private func statusColor(_ status: ThreadNavStatus) -> Color {
		switch status {
		case .live: MaskinColor.sigInk
		case .quiet: MaskinColor.ink5
		}
	}
}

/// The line under the title in the redesigned header: a people button that
/// looks like one (an icon and the names), then who is working. Tapping the people opens People.
struct ThreadMetaLine: View {
	let people: String
	var status: ThreadNavStatus?
	let onPeople: () -> Void

	var body: some View {
		HStack(spacing: MaskinSpace.s3) {
			Button(action: onPeople) {
				HStack(spacing: MaskinSpace.s2) {
					Image(systemName: "person.2").maskinSymbol(MaskinFontSize.t11, weight: .semibold)
					Text(people).lineLimit(1)
				}
				.font(MaskinTypeface.sans(MaskinFontSize.t12, weight: .medium, relativeTo: .caption))
				.foregroundStyle(MaskinColor.ink3)
				.contentShape(Rectangle())
			}
			.buttonStyle(.maskinPressed)
			.accessibilityLabel("People: \(people)")
			.accessibilityHint("Opens People")
			if let status {
				Text("\u{00B7} \(status.text)")
					.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption))
					.foregroundStyle(status.isLive ? MaskinColor.sigInk : MaskinColor.ink5)
					.lineLimit(1)
					.fixedSize()
			}
		}
	}
}

/// Up to `limit` overlapping 32pt avatars. The lead (first) is filled ink in a flow channel.
struct ThreadNavAvatars: View {
	let participants: [ChatParticipant]
	var leadID: String?
	var limit = 4
	var size: CGFloat = MaskinSpace.s14
	@Environment(\.actorPictures) private var pictures

	var body: some View {
		let shown = Array(participants.prefix(limit))
		HStack(spacing: -size * 0.3) {
			ForEach(shown) { p in
				Group {
					if p.id == leadID {
						let initials = ActorIdentity.initials(for: p.name, chosen: pictures.initials(p.id))
						Text(initials)
							.font(MaskinTypeface.sans(size * (initials.count > 2 ? 0.3 : 0.38), weight: .semibold, relativeTo: .caption))
							.lineLimit(1)
							.foregroundStyle(MaskinSurface.onInverse)
							.frame(width: size, height: size)
							.background(MaskinSurface.inverse, in: RoundedRectangle(cornerRadius: size * 0.3, style: .continuous))
					} else {
						ActorAvatar(name: p.name, kind: p.kind == .agent ? .agent : .human, size: size, seed: p.id)
					}
				}
				.overlay(
					RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
						.strokeBorder(MaskinSurface.card, lineWidth: MaskinSpace.s1))
			}
		}
		.accessibilityElement(children: .ignore)
		.accessibilityLabel(Self.label(participants: participants, leadID: leadID))
	}

	static func label(participants: [ChatParticipant], leadID: String?) -> String {
		let names = participants.map(\.name)
		if let leadID, let lead = participants.first(where: { $0.id == leadID }) {
			let rest = participants.filter { $0.id != leadID }.map(\.name)
			return rest.isEmpty
				? L10n.tr("Led by {{lead}}", ["lead": lead.name])
				: L10n.tr("Led by {{lead}}, with {{rest}}", ["lead": lead.name, "rest": rest.joined(separator: ", ")])
		}
		return names.isEmpty ? L10n.tr("People") : L10n.tr("People: {{names}}", ["names": names.joined(separator: ", ")])
	}
}
