import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The sub-agent sessions a message handed work to, between two messages: one card for the whole
/// message. With several runs it is one collapsed line, "Handed to 11 agents, 9 done, 2 failed", with
/// a chevron; failed is in the line, not behind the tap. Opened, it lists rows grouped by agent
/// ("Presentation Designer, 9 runs"); the first three agents show and "Show all" opens the rest. A
/// card with a run that waits on the person starts open, so the question is not behind a tap. A single
/// run is its own two-line row (who and how it stands, then what it was asked and how long it took).
/// Tapping a row opens the full task and, once it ended, the note it left. Everything is the
/// session's own data (`spawned_sessions` on the message); the server has no step list, so none is shown.
struct HandoffGroup: View {
	let entries: [HandoffEntry]
	/// Every row opens with its full request shown. Only the snapshot test sets it.
	var startOpen = false
	@State private var showAll = false
	@State private var openAgents: Set<String> = []
	/// The person's own tap on the summary line; until then the card is closed unless something waits on them.
	@State private var opened: Bool?

	private var waitsOnPerson: Bool { entries.contains { $0.session.shownPill == .waiting } }

	var body: some View {
		let shape = RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
		let summary = HandoffGrouping.summary(for: entries)
		let groups = HandoffGrouping.groups(entries)
		let shown = HandoffGrouping.visible(groups, showAll: showAll)
		let isOpen = summary == nil || (opened ?? (startOpen || waitsOnPerson))
		VStack(alignment: .leading, spacing: 0) {
			if let summary {
				summaryLine(summary, open: isOpen)
			}
			if isOpen {
				ForEach(Array(shown.groups.enumerated()), id: \.element.id) { index, group in
					if index > 0 || summary != nil {
						Rectangle().fill(MaskinSurface.line).frame(height: 1)
					}
					agentRows(group)
				}
				if shown.hidden > 0 || (showAll && groups.count > HandoffGrouping.collapsedLimit) {
					Rectangle().fill(MaskinSurface.line).frame(height: 1)
					Button {
						withAnimation(MaskinMotion.quick) { showAll.toggle() }
					} label: {
						Text(
							showAll
								? L10n.tr("Show fewer")
								: L10n.tr("Show all {{count}} agents", ["count": String(groups.count)]))
							.maskinText(.caption).fontWeight(.semibold).foregroundStyle(MaskinColor.ink2)
							.padding(.horizontal, MaskinSpace.s7)
							.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin, alignment: .leading)
							.contentShape(Rectangle())
					}
					.buttonStyle(.maskinPressed)
				}
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(MaskinSurface.cardInset, in: shape)
		.overlay(shape.strokeBorder(MaskinSurface.line, lineWidth: 1))
		.accessibilityElement(children: .contain)
	}

	/// The one collapsed line: how the agents stand, failed in the warning colour, and the chevron.
	private func summaryLine(_ summary: HandoffSummary, open: Bool) -> some View {
		Button {
			withAnimation(MaskinMotion.quick) { opened = !open }
		} label: {
			HStack(spacing: MaskinSpace.s3) {
				HStack(spacing: 0) {
					Text(summary.lead).maskinText(.caption).fontWeight(.semibold).foregroundStyle(MaskinColor.ink2)
					Text(summary.failedTail).maskinText(.caption).fontWeight(.semibold)
						.foregroundStyle(MaskinColor.warningStrong)
				}
				.lineLimit(1)
				Spacer(minLength: MaskinSpace.s3)
				Image(systemName: "chevron.down")
					.maskinSymbol(MaskinFontSize.t12, weight: .semibold)
					.foregroundStyle(MaskinColor.ink5)
					.rotationEffect(.degrees(open ? 180 : 0))
					.accessibilityHidden(true)
			}
			.padding(.horizontal, MaskinSpace.s7)
			.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin, alignment: .leading)
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityLabel(summary.text)
		.accessibilityHint(open ? L10n.tr("Hides the runs") : L10n.tr("Shows the runs"))
	}

	/// One agent: its single run as the plain row, or several runs as a summary that opens to them.
	/// Failed runs stay under the summary while it is closed.
	@ViewBuilder
	private func agentRows(_ group: HandoffAgentGroup) -> some View {
		if group.runs == 1, let only = group.entries.first {
			HandoffRow(session: only.session, behind: only.behind, startOpen: startOpen)
		} else {
			let open = openAgents.contains(group.id)
			Button {
				withAnimation(MaskinMotion.quick) {
					if open { openAgents.remove(group.id) } else { openAgents.insert(group.id) }
				}
			} label: {
				HStack(spacing: MaskinSpace.s3) {
					ActorAvatar(
						name: group.name, kind: .agent, size: MaskinSpace.s11,
						seed: group.entries.first?.session.actorID, working: false)
					Text(group.title).maskinText(.caption).fontWeight(.semibold)
						.foregroundStyle(MaskinColor.ink2).lineLimit(1)
					Spacer(minLength: MaskinSpace.s3)
					// Plain words, no capsules: the same as a single row's state.
					if group.failed > 0 {
						Text(L10n.tr("{{count}} failed", ["count": String(group.failed)])).maskinText(.caption).fontWeight(.semibold)
							.foregroundStyle(MaskinColor.warningStrong)
					}
					if group.working > 0 {
						Text(L10n.tr("{{count}} working", ["count": String(group.working)])).maskinText(.caption).fontWeight(.semibold)
							.foregroundStyle(MaskinColor.sigInk)
					}
					Image(systemName: "chevron.down")
						.maskinSymbol(MaskinFontSize.t12, weight: .semibold)
						.foregroundStyle(MaskinColor.ink5)
						.rotationEffect(.degrees(open ? 180 : 0))
						.accessibilityHidden(true)
				}
				.padding(.horizontal, MaskinSpace.s7).padding(.vertical, MaskinSpace.s2)
				.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin, alignment: .leading)
				.contentShape(Rectangle())
			}
			.buttonStyle(.maskinPressed)
			.accessibilityHint(open ? L10n.tr("Hides the runs") : L10n.tr("Shows the runs"))
			ForEach(open ? group.entries : group.entries.filter { $0.session.pill == .failed }, id: \.session.id) { entry in
				HandoffRow(session: entry.session, behind: entry.behind, startOpen: startOpen)
			}
		}
	}
}

/// One agent's row of a handoff card.
struct HandoffRow: View {
	let session: SpawnedSession
	/// Names of the sessions of the same message this one waits on.
	var behind: [String] = []
	@State private var requestShown: Bool
	/// The person's own tap; until then a row that waits on them is open, as on the web.
	@State private var toggled: Bool?
	private var expanded: Bool { toggled ?? (session.shownPill == .waiting) }

	/// `startOpen` shows the row opened with its full request, as after two taps; the snapshot test uses it.
	init(session: SpawnedSession, behind: [String] = [], startOpen: Bool = false) {
		self.session = session
		self.behind = behind
		_toggled = State(initialValue: startOpen ? true : nil)
		_requestShown = State(initialValue: startOpen)
	}

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			Button {
				withAnimation(MaskinMotion.quick) { toggled = !expanded }
			} label: {
				summary
			}
			.buttonStyle(.maskinPressed)
			.accessibilityLabel(accessibilityLabel)
			.accessibilityHint(expanded ? L10n.tr("Hide details") : L10n.tr("Show details"))
			if expanded { details.transition(.opacity) }
		}
		.padding(.horizontal, MaskinSpace.s7).padding(.vertical, MaskinSpace.s2)
		.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
	}

	/// "Relay: Draft the note, waiting": who, what, and the state word, as the web row reads.
	private var accessibilityLabel: String {
		[
			session.title.isEmpty ? session.actorName : "\(session.actorName): \(session.title)",
			session.shownPill?.label.lowercased(),
		].compactMap { $0 }.joined(separator: ", ")
	}

	private var summary: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s1) {
			HStack(spacing: MaskinSpace.s3) {
				ActorAvatar(
					name: session.actorName, kind: .agent, size: MaskinSpace.s11, seed: session.actorID,
					working: false)
				Text(session.actorName).maskinText(.caption).fontWeight(.semibold)
					.foregroundStyle(MaskinColor.ink2).lineLimit(1)
				Spacer(minLength: MaskinSpace.s3)
				statusLabel
				Image(systemName: "chevron.down").font(.caption2).foregroundStyle(MaskinColor.ink5)
					.rotationEffect(.degrees(expanded ? 180 : 0)).accessibilityHidden(true)
			}
			TimelineView(.periodic(from: .now, by: 30)) { context in
				Text(secondLine(now: context.date)).maskinText(.caption).foregroundStyle(MaskinColor.ink3)
					.lineLimit(expanded ? nil : 1).multilineTextAlignment(.leading)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.contentShape(Rectangle())
	}

	/// "Draft the importer rollout note · 3m": what it was asked, and how long it has run or took; while
	/// it works, what it is doing now instead of the task. Re-read every half minute so a running
	/// count-up moves without polling anything.
	private func secondLine(now: Date) -> String {
		[session.liveActivity ?? session.title, session.elapsedLabel(now: now)].compactMap { $0 }
			.joined(separator: " · ")
	}

	/// "behind Sentinel and Forge · Reading the brief": only what the data says.
	private var caption: String? {
		var parts: [String] = []
		if !behind.isEmpty, session.isLive { parts.append(L10n.tr("behind {{names}}", ["names": Self.names(behind)])) }
		return parts.isEmpty ? nil : parts.joined(separator: " · ")
	}

	static func names(_ names: [String]) -> String {
		switch names.count {
		case 0, 1: names.first ?? ""
		case 2: L10n.tr("{{first}} and {{second}}", ["first": names[0], "second": names[1]])
		default:
			L10n.tr(
				"{{list}}, and {{last}}",
				["list": names.dropLast().joined(separator: ", "), "last": names.last ?? ""])
		}
	}

	@ViewBuilder
	private var details: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			if let caption {
				Text(caption).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
			}
			if let outcome = session.outcomeText {
				Text(outcome).maskinText(.caption)
					.foregroundStyle(session.pill == .failed ? MaskinColor.warningStrong : MaskinColor.ink2)
					.multilineTextAlignment(.leading).textSelection(.enabled)
			}
			let request = session.requestBody
			if !request.isEmpty {
				Button {
					withAnimation(MaskinMotion.quick) { requestShown.toggle() }
				} label: {
					Text(requestShown ? L10n.tr("Hide full request") : L10n.tr("Show full request")).maskinText(.caption)
						.fontWeight(.semibold).foregroundStyle(MaskinColor.ink3)
						.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
						.contentShape(Rectangle())
				}
				.buttonStyle(.maskinPressed)
				.accessibilityHint(
					requestShown ? L10n.tr("Hides the request") : L10n.tr("Shows what the agent was asked"))
				if requestShown { LinkedMarkdownBody(text: request, lines: 6).transition(.opacity) }
			}
		}
	}

	/// The state as a word in sentence case, no capsule: Working in the signal colour with its bars,
	/// Waiting and Failed in warning (R4: the two states that need a person), Queued and Done quiet.
	@ViewBuilder
	private var statusLabel: some View {
		switch session.shownPill {
		case .queued?: word(HandoffPill.queued.label, color: MaskinColor.ink4)
		case .working?: WorkingMark()
		case .waiting?: word(HandoffPill.waiting.label, color: MaskinColor.warningStrong)
		case .failed?: word(HandoffPill.failed.label, color: MaskinColor.warningStrong)
		case .done?: word(HandoffPill.done.label, color: MaskinColor.ink4)
		case nil:
			EmptyView()
		}
	}

	private func word(_ text: String, color: Color) -> some View {
		Text(text).maskinText(.caption).fontWeight(.semibold).foregroundStyle(color)
	}
}
