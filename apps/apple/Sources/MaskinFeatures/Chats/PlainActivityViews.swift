import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

// The pieces of the one activity card that only show with the flag chat-activity-v2 on: plain
// step rows, the Waiting for you card, the finished and failed line, and the stopped line. The
// working card is `LiveActivityView(plain: true)`. With the flag off none of these is built.

/// One row of the Steps list: an icon, a plain sentence and where it stands. No tool name, not
/// tappable. The row still going is in full ink and bold, earlier ones muted.
struct PlainStepRow: View {
	let step: ActivityStep
	var emphasized = false

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
			Image(systemName: PlainActivity.symbol(for: step)).font(.caption)
				.foregroundStyle(step.isFailure ? MaskinColor.warning : MaskinColor.ink5)
				.frame(width: MaskinSpace.s8).accessibilityHidden(true)
			Text(PlainActivity.sentence(for: step))
				.maskinText(.subhead).fontWeight(emphasized ? .semibold : .regular)
				.foregroundStyle(step.isFailure ? MaskinColor.warningStrong : (emphasized ? MaskinColor.ink : MaskinColor.ink4))
				.lineLimit(1)
			Spacer(minLength: 0)
			statusMark
		}
		.accessibilityElement(children: .combine)
		.accessibilityLabel("\(PlainActivity.sentence(for: step)), \(stateWord)")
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
		case .running: "in progress"
		case .failed: "failed"
		case .completed: "done"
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
	let onAnswer: ([Int: [String]]) -> Void
	var onDismiss: (() -> Void)?

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			HStack(spacing: MaskinSpace.s4) {
				ActorAvatar(name: agent.name, kind: .agent, size: MaskinSpace.s12, seed: agent.id, working: false)
				Text(agent.name).maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
				Text("Waiting for you").maskinText(.subhead).foregroundStyle(MaskinColor.ink4).lineLimit(1)
				Spacer(minLength: 0)
			}
			.accessibilityElement(children: .combine)
			.accessibilityLabel("\(agent.name), waiting for you")
			QuestionOptionsView(
				questions: question.questions, answers: nil, onSubmit: onAnswer, onDismiss: onDismiss)
		}
		.padding(MaskinSpace.s7)
		.frame(maxWidth: .infinity, alignment: .leading)
		// The ask surface. There is no ask token on the phone yet: the warning tint is within a shade
		// of the web's ask surface in both appearances, and the border is the warning ink, faint.
		.background(MaskinColor.warningTint, in: RoundedRectangle(cornerRadius: MaskinRadius.cardXl, style: .continuous))
		.overlay(
			RoundedRectangle(cornerRadius: MaskinRadius.cardXl, style: .continuous)
				.strokeBorder(MaskinColor.warning.opacity(0.3), lineWidth: 1)
		)
		.accessibilityElement(children: .contain)
	}
}

/// A finished turn on the plain card: "Worked · 6 steps" that opens the Steps list. A failed turn
/// says so in one short line with the reason under it, then a Steps toggle (closed) and Try again on
/// one row. A turn with no steps shows nothing.
struct FinishedWorkView: View {
	let turn: ActivityTurn
	let agentName: String
	/// Asks the agent to answer again. Nil leaves Try again off the failed card.
	var onTryAgain: (() -> Void)?
	@State private var expanded = false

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
					.accessibilityLabel("Try \(agentName) again")
				}
			}
			stepsList
		}
		.padding(.leading, FinishedTraceView.indent)
	}

	private var finished: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s2) {
			stepsToggle(label: PlainActivity.finishedLine(stepCount: turn.steps.count))
			stepsList
		}
		.padding(.leading, FinishedTraceView.indent)
	}

	private func stepsToggle(label: String) -> some View {
		Button {
			withAnimation(MaskinMotion.quick) { expanded.toggle() }
		} label: {
			HStack(spacing: MaskinSpace.s3) {
				Text(label).maskinText(.caption).foregroundStyle(MaskinColor.ink4).lineLimit(1)
				Image(systemName: "chevron.down").font(.caption2)
					.rotationEffect(.degrees(expanded ? 180 : 0))
					.foregroundStyle(MaskinColor.ink5).accessibilityHidden(true)
			}
			.frame(minHeight: MaskinSpace.touchMin - MaskinSpace.s8, alignment: .leading)
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityLabel(label)
		.accessibilityHint(expanded ? "Hide steps" : "Show steps")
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
