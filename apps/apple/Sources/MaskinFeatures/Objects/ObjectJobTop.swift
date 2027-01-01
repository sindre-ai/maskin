import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The Now card under the open question: what happens next on the job, who does it and when. Same
/// words and order as the web item page (`next-step-block.tsx`). Without a step it shows only the
/// runs-today line, and without that nothing at all.
struct ObjectNextStepCard: View {
	let step: ObjectNextStep?
	/// "Ran 3 times today. Last stopped: …", from the task's or bet's continuation.
	var continuationLine: String?
	/// The step's owner, resolved to a name.
	var owner: ActorRef?
	/// What a blocked step waits on, resolved to a name (an item's title or a person).
	var waitingOn: String?
	var now = Date()

	var body: some View {
		if let step {
			card(step)
		} else if let continuationLine {
			Text(continuationLine)
				.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption))
				.foregroundStyle(MaskinColor.ink3)
				.frame(maxWidth: .infinity, alignment: .leading)
				.padding(.top, MaskinSpace.s3)
		}
	}

	private func card(_ step: ObjectNextStep) -> some View {
		let overdue = step.isOverdue(now: now)
		return VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			Text("NEXT STEP")
				.font(MaskinTypeface.sans(MaskinFontSize.t10, weight: .bold, relativeTo: .caption2))
				.tracking(0.8)
				.foregroundStyle(MaskinColor.ink3)
				.accessibilityHidden(true)
			Text(step.action)
				.font(MaskinTypeface.sans(MaskinFontSize.t14, relativeTo: .subheadline))
				.foregroundStyle(MaskinColor.ink)
				.fixedSize(horizontal: false, vertical: true)
				.frame(maxWidth: .infinity, alignment: .leading)
			HStack(spacing: MaskinSpace.s7) {
				if let owner {
					HStack(spacing: MaskinSpace.s3) {
						ActorAvatar(
							name: owner.name, kind: owner.isAgent ? .agent : .human, size: MaskinSpace.s9, seed: owner.id)
						Text(owner.name)
					}
				}
				if let due = ObjectJobCopy.dueText(step, now: now) {
					Text(due).fontWeight(overdue ? .semibold : .regular)
						.foregroundStyle(overdue ? MaskinColor.warning : MaskinColor.ink3)
				}
			}
			.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption))
			.foregroundStyle(MaskinColor.ink3)
			if let blocked = ObjectJobCopy.blockedLine(step, waitingOn: waitingOn) {
				HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s3) {
					Image(systemName: "exclamationmark.triangle.fill")
						.maskinSymbol(MaskinFontSize.t12, weight: .semibold)
						.foregroundStyle(MaskinColor.warning)
						.accessibilityHidden(true)
					Text(blocked)
				}
				.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption))
				.foregroundStyle(MaskinColor.ink3)
			}
			if let continuationLine {
				Text(continuationLine)
					.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption))
					.foregroundStyle(MaskinColor.ink3)
			}
		}
		.padding(.horizontal, MaskinSpace.s7)
		.padding(.vertical, MaskinSpace.s5)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(
			MaskinSurface.cardInset,
			in: RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
		)
		.overlay(
			RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
				.strokeBorder(MaskinSurface.separator, lineWidth: 1)
		)
		.accessibilityElement(children: .combine)
		.padding(.top, MaskinSpace.s3)
	}
}

/// The one row under the Now card: "Done when: 3 of 6 true" with a bar of one segment per line,
/// and the go-ahead with Take back. Nothing when the job has neither. Same words as web
/// (`done-when-row.tsx`, `go-ahead-line.tsx`).
struct ObjectDoneWhenRow: View {
	let doneWhen: ObjectDoneWhen?
	let goAhead: ObjectGoAhead?
	var onTakeBack: () -> Void = {}

	var body: some View {
		if doneWhen != nil || goAhead != nil {
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				if let doneWhen {
					HStack(spacing: MaskinSpace.s4) {
						Text(ObjectJobCopy.doneWhenTitle(doneWhen))
							.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: .medium, relativeTo: .footnote))
							.foregroundStyle(doneWhen.isApproved ? MaskinColor.ink : MaskinColor.warning)
						if doneWhen.isApproved { segments(doneWhen) }
					}
					.accessibilityElement(children: .combine)
				}
				if let goAhead { goAheadLine(goAhead) }
			}
			.frame(maxWidth: .infinity, alignment: .leading)
			.padding(.top, MaskinSpace.s3)
		}
	}

	/// One segment per line, filled for each line that is true. The count is in the text.
	private func segments(_ doneWhen: ObjectDoneWhen) -> some View {
		HStack(spacing: MaskinSpace.s1) {
			ForEach(Array(doneWhen.lineStates.enumerated()), id: \.offset) { _, isTrue in
				Capsule().fill(isTrue ? MaskinColor.success : MaskinSurface.line).frame(height: MaskinSpace.s2)
			}
		}
		.frame(width: MaskinSpace.s14 * 3)
		.accessibilityHidden(true)
	}

	private func goAheadLine(_ goAhead: ObjectGoAhead) -> some View {
		HStack(spacing: MaskinSpace.s3) {
			(Text("Go-ahead from ") + Text(goAhead.grantedByName).fontWeight(.medium).foregroundStyle(MaskinColor.ink)
				+ Text(goAhead.grantedAt.map { ", \($0.formatted(.dateTime.day().month(.abbreviated)))." } ?? "."))
				.lineLimit(2)
			Button("Take back", action: onTakeBack)
				.fontWeight(.semibold)
				.foregroundStyle(MaskinColor.sigInk)
				.buttonStyle(.plain)
				.frame(minHeight: MaskinSpace.touchMin)
		}
		.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption))
		.foregroundStyle(MaskinColor.ink3)
	}
}
