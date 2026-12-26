import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The sub-agent sessions a message handed work to, between two messages: one card for the whole
/// message. Runs are grouped by agent ("Presentation Designer, 9 runs"); the first three agents show
/// and "Show all" opens the rest. A failed run stays visible without opening its agent. A single run
/// is its own two-line row (who and how it stands, then what it was asked and how long it took).
/// Tapping a row opens the full task and, once it ended, the note it left. Everything is the
/// session's own data (`spawned_sessions` on the message); the server has no step list, so none is shown.
struct HandoffGroup: View {
	let entries: [HandoffEntry]
	/// Every row opens with its full request shown. Only the snapshot test sets it.
	var startOpen = false
	@State private var showAll = false
	@State private var openAgents: Set<String> = []

	var body: some View {
		let shape = RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
		let header = HandoffGrouping.header(for: entries)
		let groups = HandoffGrouping.groups(entries)
		let shown = HandoffGrouping.visible(groups, showAll: showAll)
		VStack(alignment: .leading, spacing: 0) {
			if let header {
				SectionLabel(header)
					.padding(.horizontal, MaskinSpace.s7).padding(.top, MaskinSpace.s4)
					.padding(.bottom, MaskinSpace.s2)
			}
			ForEach(Array(shown.groups.enumerated()), id: \.element.id) { index, group in
				if index > 0 || header != nil {
					Rectangle().fill(MaskinSurface.line).frame(height: 1)
				}
				agentRows(group)
			}
			if shown.hidden > 0 || (showAll && groups.count > HandoffGrouping.collapsedLimit) {
				Rectangle().fill(MaskinSurface.line).frame(height: 1)
				Button {
					withAnimation(MaskinMotion.quick) { showAll.toggle() }
				} label: {
					Text(showAll ? "Show fewer" : "Show all \(groups.count) agents")
						.maskinText(.caption).fontWeight(.semibold).foregroundStyle(MaskinColor.ink2)
						.padding(.horizontal, MaskinSpace.s7)
						.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin, alignment: .leading)
						.contentShape(Rectangle())
				}
				.buttonStyle(.maskinPressed)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(MaskinSurface.cardInset, in: shape)
		.overlay(shape.strokeBorder(MaskinSurface.line, lineWidth: 1))
		.accessibilityElement(children: .contain)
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
					if group.failed > 0 {
						Text("\(group.failed) failed").maskinText(.caption).fontWeight(.semibold)
							.foregroundStyle(MaskinColor.warningStrong)
							.padding(.horizontal, MaskinSpace.s4).padding(.vertical, MaskinSpace.s1)
							.background(MaskinColor.warningTint, in: Capsule())
					}
					if group.working > 0 {
						Text("\(group.working) working").maskinText(.caption).fontWeight(.semibold)
							.foregroundStyle(MaskinColor.sigInk)
							.padding(.horizontal, MaskinSpace.s4).padding(.vertical, MaskinSpace.s1)
							.background(MaskinColor.sigTint, in: Capsule())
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
			.accessibilityHint(open ? "Hides the runs" : "Shows the runs")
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
			.accessibilityHint(expanded ? "Hide details" : "Show details")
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
			}
			TimelineView(.periodic(from: .now, by: 30)) { context in
				Text(secondLine(now: context.date)).maskinText(.caption).foregroundStyle(MaskinColor.ink3)
					.lineLimit(expanded ? nil : 1).multilineTextAlignment(.leading)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.contentShape(Rectangle())
	}

	/// "Draft the importer rollout note · 3m": what it was asked, and how long it has run or took.
	/// Re-read every half minute so a running count-up moves without polling anything.
	private func secondLine(now: Date) -> String {
		[session.title, session.elapsedLabel(now: now)].compactMap { $0 }.joined(separator: " · ")
	}

	/// "behind Sentinel and Forge · Reading the brief": only what the data says.
	private var caption: String? {
		var parts: [String] = []
		if !behind.isEmpty, session.isLive { parts.append("behind \(Self.names(behind))") }
		if let activity = session.liveActivity { parts.append(activity) }
		return parts.isEmpty ? nil : parts.joined(separator: " · ")
	}

	static func names(_ names: [String]) -> String {
		switch names.count {
		case 0, 1: names.first ?? ""
		case 2: "\(names[0]) and \(names[1])"
		default: names.dropLast().joined(separator: ", ") + ", and " + (names.last ?? "")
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
					Text(requestShown ? "Hide full request" : "Show full request").maskinText(.caption)
						.fontWeight(.semibold).foregroundStyle(MaskinColor.ink3)
						.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
						.contentShape(Rectangle())
				}
				.buttonStyle(.maskinPressed)
				.accessibilityHint(requestShown ? "Hides the request" : "Shows what the agent was asked")
				if requestShown { LinkedMarkdownBody(text: request, lines: 6).transition(.opacity) }
			}
		}
	}

	/// The status as a small pill, as in the design: Working in the signal tint, Done quiet, Waiting and
	/// Failed in warning (R4: the two states that need a person).
	@ViewBuilder
	private var statusLabel: some View {
		switch session.shownPill {
		case .queued?: pill(HandoffPill.queued.label, fg: MaskinColor.ink4, bg: MaskinSurface.fill)
		case .working?:
			HStack(spacing: MaskinSpace.s2) {
				Text(HandoffPill.working.label)
				EqualiserBars()
			}
			.maskinText(.caption).fontWeight(.semibold).foregroundStyle(MaskinColor.sigInk)
			.padding(.horizontal, MaskinSpace.s4).padding(.vertical, MaskinSpace.s1)
			.background(MaskinColor.sigTint, in: Capsule())
		case .waiting?:
			pill(HandoffPill.waiting.label, fg: MaskinColor.warningStrong, bg: MaskinColor.warningTint)
		case .failed?:
			pill(HandoffPill.failed.label, fg: MaskinColor.warningStrong, bg: MaskinColor.warningTint)
		case .done?:
			pill(HandoffPill.done.label, fg: MaskinColor.doneFg, bg: MaskinColor.doneBg)
		case nil:
			EmptyView()
		}
	}

	private func pill(_ text: String, fg: Color, bg: Color) -> some View {
		Text(text).maskinText(.caption).fontWeight(.semibold).foregroundStyle(fg)
			.padding(.horizontal, MaskinSpace.s4).padding(.vertical, MaskinSpace.s1)
			.background(bg, in: Capsule())
	}
}
