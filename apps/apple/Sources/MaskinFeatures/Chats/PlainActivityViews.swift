import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

// The pieces of the one activity card: plain step rows, the Waiting for you card, the finished and
// failed line, and the stopped line. The working card is `LiveActivityView`.

/// One row of the Steps list: an icon, a plain sentence, then the tool's own name in mono, muted,
/// before the mark that says where it stands. The sentence shortens first, never the tool name.
/// The row still going is in full ink and bold, earlier ones muted. A row with something the tool was
/// given opens on tap (what it was given, in mono, six lines then Show all; never the results).
struct PlainStepRow: View {
	let step: ActivityStep
	var emphasized = false
	@State private var open = false

	/// Lines of what the tool was given shown before Show all.
	static let openLines = 6

	private var hasDetail: Bool { step.detail?.isEmpty == false }

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s2) {
			if hasDetail {
				Button(action: toggle) { row }
					.buttonStyle(.maskinPressed)
					.accessibilityValue(open ? L10n.tr("Expanded") : L10n.tr("Collapsed"))
					.accessibilityHint(
						open
							? L10n.tr("Hides what the tool was given") : L10n.tr("Shows what the tool was given"))
			} else {
				row
			}
			if open, let detail = step.detail, !detail.isEmpty {
				StepDetailText(text: detail).padding(.leading, MaskinSpace.s8 + MaskinSpace.s4)
			}
		}
	}

	private var row: some View {
		HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
			Image(systemName: PlainActivity.symbol(for: step)).font(.caption)
				.foregroundStyle(step.isFailure ? MaskinColor.warning : MaskinColor.ink5)
				.frame(width: MaskinSpace.s8).accessibilityHidden(true)
			Text(PlainActivity.rowSentence(for: step))
				.maskinText(.subhead).fontWeight(emphasized ? .semibold : .regular)
				.foregroundStyle(step.isFailure ? MaskinColor.warningStrong : (emphasized ? MaskinColor.ink : MaskinColor.ink4))
				.lineLimit(1)
			Spacer(minLength: 0)
			if let tool = step.tool {
				Text(PlainActivity.toolName(tool))
					.font(MaskinTypeface.mono(MaskinFontSize.t11, relativeTo: .caption))
					.foregroundStyle(MaskinColor.ink5)
					.lineLimit(1).fixedSize()
					.layoutPriority(1)
			}
			statusMark
		}
		.frame(minHeight: hasDetail ? MaskinSpace.touchMin - MaskinSpace.s8 : 0, alignment: .leading)
		.contentShape(Rectangle())
		.accessibilityElement(children: .combine)
		.accessibilityLabel(PlainActivity.rowSpoken(for: step, state: stateWord))
	}

	private func toggle() {
		MaskinHaptics.play(.selection)
		withAnimation(MaskinMotion.quick) { open.toggle() }
	}

	@ViewBuilder private var statusMark: some View {
		switch step.status {
		case .running:
			ProgressView().controlSize(.mini).accessibilityHidden(true)
		case .failed:
			Image(systemName: "xmark.circle.fill").font(.caption)
				.foregroundStyle(MaskinColor.warning).accessibilityHidden(true)
		case .completed:
			Image(systemName: "checkmark").font(.caption2.weight(.semibold))
				.foregroundStyle(MaskinColor.ink5).accessibilityHidden(true)
		}
	}

	private var stateWord: String {
		switch step.status {
		case .running: L10n.tr("in progress")
		case .failed: L10n.tr("failed")
		case .completed: L10n.tr("done")
		}
	}
}

/// What a tool was given, in mono, cut at six lines with Show all. The full text is measured by a
/// hidden copy, so text that fits shows in full with no button.
private struct StepDetailText: View {
	let text: String
	@State private var expanded = false
	@State private var fullHeight: CGFloat = 0
	@State private var cutHeight: CGFloat = 0
	@Environment(\.accessibilityReduceMotion) private var reduceMotion

	private var isCut: Bool { fullHeight > cutHeight + 1 }

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			Text(text).maskinText(.mono).foregroundStyle(MaskinColor.ink4)
				.lineLimit(expanded ? nil : PlainStepRow.openLines).truncationMode(.tail)
				.multilineTextAlignment(.leading)
				.frame(maxWidth: .infinity, alignment: .leading)
				.onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { if !expanded { cutHeight = $0 } }
				.background(alignment: .top) {
					Text(text).maskinText(.mono).fixedSize(horizontal: false, vertical: true)
						.frame(maxWidth: .infinity, alignment: .leading)
						.hidden()
						.onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { fullHeight = $0 }
				}
				.textSelection(.enabled)
			if isCut {
				CutToggle(expanded: expanded, reduceMotion: reduceMotion) { expanded.toggle() }
			}
		}
	}
}

/// An agent and the open question it is waiting on.
struct WaitingAsk: Identifiable {
	let agent: ChatParticipant
	let question: ChatMessage
	var id: String { agent.id }
}

/// An agent that asked a question and is waiting for the answer: the ring is still, no timer runs
/// and there is no Stop. The question and its options sit on the card, so the message above it
/// does not show them a second time.
struct WaitingForYouCard: View {
	let agent: ChatParticipant
	let question: ChatMessage
	/// A send in flight, a failed send or a refused tap on this card.
	var status: ChatQuestionCardStatus = .none
	let onAnswer: ([Int: [String]]) -> Void
	var onDismiss: (() -> Void)?

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			HStack(spacing: MaskinSpace.s4) {
				ActorAvatar(name: agent.name, kind: .agent, size: MaskinSpace.s12, seed: agent.id, working: false)
				Text(agent.name).maskinText(.subhead).foregroundStyle(MaskinColor.ink4).lineLimit(1)
				Text("Waiting for you").maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
				Spacer(minLength: 0)
			}
			.accessibilityElement(children: .combine)
			.accessibilityLabel("\(agent.name), waiting for you")
			QuestionOptionsView(
				questions: question.questions, answers: nil, status: status, onSubmit: onAnswer,
				onDismiss: onDismiss)
		}
		.padding(MaskinSpace.s7)
		.frame(maxWidth: .infinity, alignment: .leading)
		// A plain card: no warning-tinted fill or border (spec "Four fixes", item 4).
		.background(MaskinSurface.cardInset, in: RoundedRectangle(cornerRadius: MaskinRadius.cardXl, style: .continuous))
		.overlay(
			RoundedRectangle(cornerRadius: MaskinRadius.cardXl, style: .continuous)
				.strokeBorder(MaskinSurface.line, lineWidth: 1)
		)
		.accessibilityElement(children: .contain)
	}
}

/// A finished turn on the plain card: one quiet line, "Looked up 2 things · 41s", that opens the Steps list. A failed turn
/// says so in one short line with the reason under it, then a Steps toggle (closed) and Try again on
/// one row. A turn with no steps shows nothing.
struct FinishedWorkView: View {
	let turn: ActivityTurn
	let agentName: String
	/// Asks the agent to answer again. Nil leaves Try again off the failed card.
	var onTryAgain: (() -> Void)?
	@State private var expanded = false
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	@Environment(\.dynamicTypeSize) private var typeSize

	var body: some View {
		if turn.failed {
			failed
		} else if !turn.steps.isEmpty {
			finished
		}
	}

	private var failed: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s2) {
			VStack(alignment: .leading, spacing: MaskinSpace.s2) {
				HStack(spacing: MaskinSpace.s3) {
					Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(MaskinColor.danger)
						.accessibilityHidden(true)
					Text(PlainActivity.failedLine(agent: agentName)).maskinText(.caption).fontWeight(.semibold)
						.foregroundStyle(MaskinColor.dangerStrong)
					Spacer(minLength: 0)
				}
				Text(PlainActivity.failedReason(turn)).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					.lineLimit(2)
			}
			.accessibilityElement(children: .combine)
			HStack(spacing: MaskinSpace.s4) {
				if !turn.steps.isEmpty {
					stepsToggle(label: PlainActivity.stepsLabel(stepCount: turn.steps.count))
				}
				Spacer(minLength: 0)
				if let onTryAgain {
					Button(action: onTryAgain) {
						Label("Try again", systemImage: "arrow.counterclockwise").maskinText(.caption)
							.fontWeight(.semibold).foregroundStyle(MaskinColor.ink2)
							.frame(minHeight: MaskinSpace.touchMin - MaskinSpace.s8)
							.contentShape(Rectangle())
					}
					.buttonStyle(.maskinPressed)
					.accessibilityLabel(L10n.tr("Try {{name}} again", ["name": agentName]))
				}
			}
			stepsList
		}
		// The failed card keeps its box: it carries Try again (spec item 1c).
		.padding(.horizontal, MaskinSpace.s7).padding(.vertical, MaskinSpace.s5)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(MaskinSurface.cardInset, in: RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous))
		.overlay(
			RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
				.strokeBorder(MaskinSurface.line, lineWidth: 1)
		)
		.padding(.leading, FinishedTraceView.indent)
	}

	private var finished: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s2) {
			stepsToggle(
				label: PlainActivity.finishedLine(steps: turn.steps, duration: turn.duration),
				spoken: PlainActivity.finishedSpoken(steps: turn.steps, duration: turn.duration, expanded: expanded),
				symbol: PlainActivity.summarySymbol(for: turn.steps))
			stepsList
		}
		.padding(.leading, FinishedTraceView.indent)
	}

	/// The line that opens the steps: a small icon (finished turns only), the words, a chevron that
	/// turns 90 degrees when open (150ms, not at all with Reduce Motion).
	private func stepsToggle(label: String, spoken: String? = nil, symbol: String? = nil) -> some View {
		Button {
			withAnimation(reduceMotion ? nil : MaskinMotion.quick) { expanded.toggle() }
		} label: {
			HStack(spacing: MaskinSpace.s3) {
				if let symbol {
					Image(systemName: symbol).font(.caption2).foregroundStyle(MaskinColor.ink5)
						.accessibilityHidden(true)
				}
				Text(label).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					.lineLimit(symbol != nil && typeSize.isAccessibilitySize ? 2 : 1)
				// The failed card keeps the chevron it had (spec: failed does not change).
				Image(systemName: symbol == nil ? "chevron.down" : "chevron.right").font(.caption2)
					.rotationEffect(.degrees(symbol == nil ? (expanded ? 180 : 0) : (expanded ? 90 : 0)))
					.foregroundStyle(MaskinColor.ink5).accessibilityHidden(true)
			}
			// The finished line is a full 44pt tap target; the failed card's toggle is left as it was.
			.frame(minHeight: symbol == nil ? MaskinSpace.touchMin - MaskinSpace.s8 : MaskinSpace.touchMin, alignment: .leading)
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityLabel(spoken ?? label)
		.accessibilityHint(expanded ? L10n.tr("Hide steps") : L10n.tr("Show steps"))
		.accessibilityAddTraits(.isButton)
	}

	@ViewBuilder private var stepsList: some View {
		if expanded {
			ActivitySteps {
				ForEach(turn.steps) { PlainStepRow(step: $0) }
				if turn.stepsTruncated {
					Text("Earlier steps not shown").maskinText(.caption).foregroundStyle(MaskinColor.ink5)
				}
			}
			.transition(.opacity)
		}
	}
}

/// An agent the person stopped: one plain line and what to do next.
struct StoppedCard: View {
	let agent: ChatParticipant

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s1) {
			Text(PlainActivity.stoppedLine(agent: agent.name)).maskinText(.subhead).foregroundStyle(MaskinColor.ink3)
			Text(PlainActivity.sendAnother).maskinText(.caption).foregroundStyle(MaskinColor.ink5)
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.accessibilityElement(children: .combine)
	}
}

/// The foot of an answer that says where its numbers came from: "Sources: Tasks list, done in the
/// last 7 days · As of 5 Dec, 20:16". One muted line, in the same grey as the step line. On a narrow
/// phone the source names are cut and "· As of ..." stays in full. VoiceOver reads all of it. An
/// answer with no sources has no footer at all.
struct AnswerSourcesFooter: View {
	let sources: AnswerSources

	var body: some View {
		HStack(spacing: 0) {
			Text(sources.footerNames).lineLimit(1).truncationMode(.tail)
			Text(sources.footerTime()).lineLimit(1).fixedSize(horizontal: true, vertical: false)
		}
		.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
		.frame(maxWidth: .infinity, alignment: .leading)
		.accessibilityElement(children: .ignore)
		.accessibilityLabel(sources.footer())
	}
}
