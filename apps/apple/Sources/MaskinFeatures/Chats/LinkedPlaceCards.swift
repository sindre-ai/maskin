import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// What a card face shows for a kind that is not an object: an agent or a chat. The face is the same
/// as the object card's (tile, eyebrow, badge, title, summary, fold); only the words differ. Facts are
/// kept for the fuller agent card only: no small card face sets them.
struct LinkedPlaceFace {
	struct Badge {
		var text: String
		var colors: MaskinColorPair
		/// The Working mark (bars and the word) in place of the words in a capsule.
		var working = false
	}

	struct Fact {
		var label: String
		var text: String?
		var date: Date?
	}

	var target: LinkedTarget
	var symbol: String
	/// The type colour pair of the tile (a chat has one); nil keeps the neutral tile.
	var tilePair: MaskinColorPair?
	/// "Agent", "Chat": the kind in words.
	var kindLabel: String
	var badge: Badge?
	var title: String
	var summary: String?
	/// One short plain line under the summary ("2 waiting"); nil draws nothing.
	var note: String?
	var facts: [Fact] = []
	/// An agent's initials avatar in place of the symbol tile: its name and the seed of its colour.
	var avatarName: String?
	var avatarSeed: String?

	/// "{Kind}, {state}: {title}", or "{Kind}: {title}" when there is no state.
	var accessibilityName: String {
		badge.map { "\(kindLabel), \($0.text): \(title)" } ?? "\(kindLabel): \(title)"
	}
}

extension LinkedPlaceFace {
	init(agent: LinkedAgent) {
		let badge: Badge? = agent.isWorking.map {
			$0 ? Badge(text: L10n.tr("Working"), colors: MaskinStatus.patina, working: true)
				: Badge(text: L10n.tr("Idle"), colors: MaskinStatus.fallback)
		}
		self.init(
			target: agent.target, symbol: "cpu", kindLabel: "Agent", badge: badge, title: agent.displayName,
			summary: agent.summary, note: agent.waiting > 0 ? L10n.tr("{{count}} waiting", ["count": String(agent.waiting)]) : nil,
			avatarName: agent.displayName, avatarSeed: agent.target.uuid)
	}

	/// The fuller agent card, for when a person taps the small one: the same face with what it is doing
	/// now, when it was last active and its skills. Rows it has nothing for are left out.
	init(fullAgent agent: LinkedAgent) {
		self.init(agent: agent)
		if let item = agent.currentItem, !item.isEmpty { facts.append(Fact(label: L10n.tr("Doing now"), text: item)) }
		if let date = agent.lastActive { facts.append(Fact(label: L10n.tr("Last active"), text: nil, date: date)) }
		if !agent.skills.isEmpty { facts.append(Fact(label: L10n.tr("Skills"), text: Self.skillsLine(agent.skills))) }
	}

	/// The first few skill names, then how many more.
	static func skillsLine(_ names: [String]) -> String {
		let shown = names.prefix(3).joined(separator: ", ")
		return names.count > 3 ? "\(shown) +\(names.count - 3)" : shown
	}

	init(chat: LinkedChat) {
		// Only "Archived" is a state worth the face: pinning, people and the update time are not.
		let badge = chat.isArchived ? Badge(text: L10n.tr("Archived"), colors: MaskinStatus.fallback) : nil
		self.init(
			target: chat.target, symbol: "bubble.left", tilePair: MaskinObjectType.typePair(for: "conversation"), kindLabel: "Chat",
			badge: badge, title: chat.displayTitle, summary: chat.summary)
	}
}

/// The card for a linked agent. A tap on it opens the fuller card in a sheet, whose Open button goes
/// to the agent. Where the workspace is not known the tap opens the agent, as before.
struct LinkedAgentCard: View {
	let agent: LinkedAgent
	@Environment(\.linkedItems) private var store
	@State private var showsDetails = false

	private var webURL: URL? {
		store?.currentWorkspaceID.map { DeepLink.agent(workspaceId: $0, id: agent.target.uuid).universalURL() }
	}

	/// Opens the sheet; nil where the workspace is not known, so the tap opens the agent.
	private var showDetails: (() -> Void)? {
		guard webURL != nil else { return nil }
		return { showsDetails = true }
	}

	var body: some View {
		LinkedPlaceCard(
			face: LinkedPlaceFace(agent: agent), tapAction: showDetails,
			tapHint: webURL == nil ? L10n.tr("Opens in Maskin") : L10n.tr("Shows details")
		)
		.sheet(isPresented: $showsDetails) {
			if let webURL {
				LinkedChipSheet(
					target: agent.target, webURL: webURL,
					card: AnyView(LinkedPlaceCard(face: LinkedPlaceFace(fullAgent: agent), preview: true)))
			}
		}
	}
}

/// The card for a linked chat.
struct LinkedChatCard: View {
	let chat: LinkedChat

	var body: some View { LinkedPlaceCard(face: LinkedPlaceFace(chat: chat)) }
}

/// One card face for the kinds that are not objects. The body opens the thing; the chevron folds the
/// card to one row. Every card starts folded and the fold lives in the view only.
struct LinkedPlaceCard: View {
	let face: LinkedPlaceFace
	/// Drawn as the face of a sheet: always open, no fold button, and not a button itself.
	var preview = false
	/// What a tap on the open card does, in place of opening the target; nil opens the target.
	var tapAction: (() -> Void)?
	var tapHint = L10n.tr("Opens in Maskin")
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	@Environment(\.dynamicTypeSize) private var typeSize
	@State private var folded = true
	private let open = LinkedOpener()

	private var stacked: Bool { typeSize.isAccessibilitySize }

	var body: some View {
		LinkedCardChrome {
			if preview {
				content.accessibilityElement(children: .combine)
			} else if folded {
				foldedRow
			} else {
				openCard
			}
		}
		.accessibilityElement(children: .contain)
	}

	// MARK: Open

	private var openCard: some View {
		ZStack(alignment: .topTrailing) {
			Button { if let tapAction { tapAction() } else { open(face.target) } } label: { content }
				.buttonStyle(.maskinPressed(.shrink))
				.accessibilityElement(children: .ignore)
				.accessibilityLabel(face.accessibilityName)
				.accessibilityHint(tapHint)
				.accessibilityAddTraits(.isLink)
			foldButton
		}
	}

	private var content: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s5) {
			HStack(spacing: MaskinSpace.s5) {
				tile
				LinkedEyebrow(text: face.kindLabel)
				Spacer(minLength: 0)
				badge
				// Room for the fold button, which sits above this corner.
				Color.clear.frame(width: MaskinSpace.touchMin - MaskinSpace.s7, height: MaskinSpace.touchMin)
			}
			.frame(minHeight: MaskinSpace.touchMin)
			VStack(alignment: .leading, spacing: MaskinSpace.s3) {
				Text(face.title)
					.maskinText(.subhead).fontWeight(.semibold)
					.foregroundStyle(MaskinColor.ink)
					.lineLimit(2).multilineTextAlignment(.leading)
				if let summary = face.summary {
					Text(summary)
						.font(MaskinTypeface.sans(MaskinFontSize.t13, relativeTo: .footnote))
						.foregroundStyle(MaskinColor.ink3)
						.lineLimit(2).multilineTextAlignment(.leading)
				}
				if let note = face.note {
					Text(note).maskinText(.caption).foregroundStyle(MaskinColor.ink2).lineLimit(1)
				}
			}
			ForEach(Array(face.facts.enumerated()), id: \.offset) { _, fact in self.fact(fact) }
		}
		.padding(.leading, MaskinSpace.s7)
		.padding(.trailing, MaskinSpace.s7)
		.padding(.bottom, MaskinSpace.s7)
		.frame(maxWidth: .infinity, alignment: .leading)
		.contentShape(Rectangle())
	}

	@ViewBuilder
	private var tile: some View {
		if let name = face.avatarName {
			ObjectDriverAvatar(name: name, isAgent: true, seed: face.avatarSeed, size: MaskinSpace.s13)
				.accessibilityHidden(true)
		} else {
			Image(systemName: face.symbol)
				.maskinSymbol(MaskinFontSize.t14, weight: .semibold)
				.foregroundStyle(face.tilePair?.fg ?? MaskinColor.ink)
				.frame(width: MaskinSpace.s13, height: MaskinSpace.s13)
				.background(face.tilePair?.bg ?? MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.btn, style: .continuous))
				.accessibilityHidden(true)
		}
	}

	/// The state in words and a tone, never the tone alone. Working is the one Working mark.
	@ViewBuilder
	private var badge: some View {
		if let badge = face.badge {
			if badge.working {
				WorkingMark()
			} else {
				Text(badge.text)
					.maskinText(.caption).fontWeight(.semibold)
					.foregroundStyle(badge.colors.fg)
					.lineLimit(1)
					.padding(.horizontal, MaskinSpace.s4)
					.padding(.vertical, MaskinSpace.s1)
					.background(badge.colors.bg, in: Capsule())
			}
		}
	}

	@ViewBuilder
	private func fact(_ fact: LinkedPlaceFace.Fact) -> some View {
		let labelText = Text(fact.label).maskinText(.caption).foregroundStyle(MaskinColor.ink5)
		let value = factValue(fact)
		if stacked {
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				labelText
				value
			}
		} else {
			HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s0) {
				labelText.frame(width: Self.factLabelWidth, alignment: .leading)
				value
				Spacer(minLength: 0)
			}
		}
	}

	@ViewBuilder
	private func factValue(_ fact: LinkedPlaceFace.Fact) -> some View {
		Group {
			if let date = fact.date {
				RelativeTime(date, style: .compact)
			} else {
				Text(fact.text ?? "")
			}
		}
		.maskinText(.caption).foregroundStyle(MaskinColor.ink2).lineLimit(1)
	}

	/// The fixed column the facts' labels sit in.
	private static let factLabelWidth: CGFloat = 90

	private var foldButton: some View {
		Button(action: toggle) {
			LinkedChevron(expanded: true)
				.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
				.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityLabel("Fold card")
	}

	// MARK: Folded

	private var foldedRow: some View {
		Button(action: toggle) {
			HStack(spacing: MaskinSpace.s5) {
				tile
				Text(face.title)
					.maskinText(.subhead).fontWeight(.semibold)
					.foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
					.frame(maxWidth: .infinity, alignment: .leading)
				badge
				LinkedChevron(expanded: false)
					.frame(width: MaskinSpace.s12, height: MaskinSpace.s12)
			}
			.padding(.horizontal, MaskinSpace.s7)
			.frame(minHeight: MaskinSpace.touchMin)
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityElement(children: .ignore)
		.accessibilityLabel("Unfold card: \(face.title)")
	}

	private func toggle() {
		MaskinHaptics.play(.selection)
		if reduceMotion {
			folded.toggle()
		} else {
			withAnimation(MaskinMotion.standard) { folded.toggle() }
		}
	}
}
