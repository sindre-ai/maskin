import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// A question card once it has an outcome, in place of the card: a check,
/// the question (muted, two lines at most), the answer in a chip and the time. When the card had
/// options the whole row opens to the question text, every option with the chosen ones ticked and
/// the rest lighter, then who answered and when. Typed replies and dismissals have nothing to open.
struct AnsweredQuestionRow: View {
	let question: ChatQuestionItem
	let outcome: AnsweredOutcome
	let note: ChatQuestionState.Note?
	@State private var open = false
	@Environment(\.accessibilityReduceMotion) private var reduceMotion

	/// Only a pick keeps its options to show: a typed reply or a dismissal opens nothing.
	private var canOpen: Bool {
		if case .picked = outcome { return true }
		return false
	}

	private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: MaskinRadius.panel, style: .continuous) }
	private var lead: String { QuestionTextSplit(question.question).lead }

	private var time: String? { note?.date.map { AnsweredTime.text($0) } }

	/// "Answered by you at 14:03", "Answered by Sigrid at 14:03" or "Dismissed by you at 14:03".
	private var byline: String {
		let who =
			note?.byViewer == true
			? L10n.tr("you") : (note?.actorName.isEmpty == false ? (note?.actorName ?? "") : L10n.tr("someone"))
		if outcome == .dismissed {
			guard let time else { return L10n.tr("Dismissed by {{who}}", ["who": who]) }
			return L10n.tr("Dismissed by {{who}} at {{time}}", ["who": who, "time": time])
		}
		guard let time else { return L10n.tr("Answered by {{who}}", ["who": who]) }
		return L10n.tr("Answered by {{who}} at {{time}}", ["who": who, "time": time])
	}

	/// The time at the row's end: someone else's name goes before it.
	private var trailing: String? {
		guard let time else { return nil }
		if note?.byViewer == false, let name = note?.actorName, !name.isEmpty { return "\(name) · \(time)" }
		return time
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			if canOpen {
				Button {
					MaskinHaptics.play(.selection)
					if reduceMotion { open.toggle() } else { withAnimation(MaskinMotion.standard) { open.toggle() } }
				} label: { summary }
					.buttonStyle(.maskinPressed)
					.accessibilityLabel(accessibilityText)
					.accessibilityHint(open ? L10n.tr("Hides the options") : L10n.tr("Shows the options"))
					.accessibilityValue(open ? L10n.tr("Expanded") : L10n.tr("Collapsed"))
			} else {
				summary
					.accessibilityElement(children: .combine)
					.accessibilityLabel(accessibilityText)
			}
			if open { details.transition(.opacity) }
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(MaskinSurface.fill, in: shape)
		.overlay(shape.strokeBorder(MaskinSurface.line, lineWidth: 1))
		.padding(.top, MaskinSpace.s3)
		.accessibilityElement(children: .contain)
	}

	private var summary: some View {
		HStack(alignment: .top, spacing: MaskinSpace.s4) {
			Image(systemName: outcome == .dismissed ? "xmark" : "checkmark.circle.fill")
				.font(.caption).foregroundStyle(outcome == .dismissed ? MaskinColor.ink4 : MaskinColor.doneFg)
				.frame(width: MaskinSpace.s9).accessibilityHidden(true)
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				Text(lead).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					.lineLimit(2).multilineTextAlignment(.leading)
				HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
					answerChip
					Spacer(minLength: 0)
					if let trailing {
						Text(trailing).maskinText(.caption).foregroundStyle(MaskinColor.ink5).lineLimit(1)
					}
				}
			}
			if canOpen {
				Image(systemName: "chevron.down").font(.caption2).foregroundStyle(MaskinColor.ink5)
					.rotationEffect(.degrees(open ? 180 : 0)).padding(.top, MaskinSpace.s1)
					.accessibilityHidden(true)
			}
		}
		.padding(.horizontal, MaskinSpace.s6).padding(.vertical, MaskinSpace.s4)
		.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
		.contentShape(Rectangle())
	}

	@ViewBuilder private var answerChip: some View {
		switch outcome {
		case .picked(let labels):
			Text(labels.joined(separator: ", ")).maskinText(.subhead).fontWeight(.semibold)
				.foregroundStyle(MaskinColor.ink).lineLimit(2).multilineTextAlignment(.leading)
		case .typed(let text):
			Text("\u{201C}\(text)\u{201D}").maskinText(.subhead).italic().fontWeight(.semibold)
				.foregroundStyle(MaskinColor.ink).lineLimit(2).multilineTextAlignment(.leading)
		case .dismissed:
			Text("Dismissed").maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.ink4)
		}
	}

	/// The card text (three lines at most), then every option, the chosen ones ticked.
	private var details: some View {
		let chosen: Set<String> = { if case .picked(let labels) = outcome { Set(labels) } else { [] } }()
		return VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			Rectangle().fill(MaskinSurface.separator).frame(height: 1)
			Text(question.question).maskinText(.caption).foregroundStyle(MaskinColor.ink3)
				.lineLimit(3).multilineTextAlignment(.leading)
			ForEach(question.options, id: \.self) { option in
				let isChosen = chosen.contains(option.label)
				HStack(spacing: MaskinSpace.s4) {
					Image(systemName: isChosen ? "checkmark" : "circle").font(.caption2)
						.foregroundStyle(isChosen ? MaskinColor.ink : MaskinColor.ink5)
						.frame(width: MaskinSpace.s9).accessibilityHidden(true)
					Text(option.label).maskinText(.subhead).fontWeight(isChosen ? .semibold : .regular)
						.foregroundStyle(isChosen ? MaskinColor.ink : MaskinColor.ink4)
						.multilineTextAlignment(.leading)
				}
				.accessibilityElement(children: .combine)
				.accessibilityLabel(isChosen ? L10n.tr("{{label}}, chosen", ["label": option.label]) : option.label)
			}
			Text(byline).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
		}
		.padding(.horizontal, MaskinSpace.s6).padding(.bottom, MaskinSpace.s5)
	}

	/// "Answered: question, answer", and "Question dismissed: question".
	private var accessibilityText: String {
		switch outcome {
		case .picked(let labels):
			L10n.tr("Answered: {{question}}, {{answer}}", ["question": lead, "answer": labels.joined(separator: ", ")])
		case .typed(let text): L10n.tr("Answered: {{question}}, {{answer}}", ["question": lead, "answer": text])
		case .dismissed: L10n.tr("Question dismissed: {{question}}", ["question": lead])
		}
	}
}
