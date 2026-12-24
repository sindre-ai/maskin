import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// One card for a run that failed: who could not finish, why, the provider's own text behind Details,
/// and a single Try again. It stands in for the plain "Maskin could not run this" line.
struct FailedRunCard: View {
	let message: ChatMessage
	let onTryAgain: (() -> Void)?
	@State private var trying = false
	@State private var detailsOpen = false

	private var palette: MaskinColorPair? { MaskinStatusPalette.all["failed"] }

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			Label("\(message.actorName) couldn't finish", systemImage: "exclamationmark.triangle")
				.maskinText(.headline)
			Text(message.failureCause + (message.failureCreatedNothing ? " " + L10n.tr("Nothing was created.") : ""))
				.maskinText(.body)
			if let detail = message.errorDetail {
				DisclosureGroup("Details", isExpanded: $detailsOpen) {
					Text(detail)
						.font(.system(.footnote, design: .monospaced))
						.foregroundStyle(MaskinColor.ink)
						.textSelection(.enabled)
						.frame(maxWidth: .infinity, alignment: .leading)
						.padding(MaskinSpace.s3)
						.background(MaskinSurface.card.opacity(0.6), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
				}
			}
			if let onTryAgain {
				HStack {
					Spacer(minLength: 0)
					Button {
						trying = true
						onTryAgain()
					} label: {
						Label(trying ? L10n.tr("Trying again") : L10n.tr("Try again"), systemImage: trying ? "hourglass" : "arrow.clockwise")
					}
					.buttonStyle(SecondaryActionButtonStyle())
					.fixedSize(horizontal: true, vertical: false)
					.disabled(trying)
				}
			}
		}
		.foregroundStyle(palette?.fg ?? MaskinColor.danger)
		.padding(MaskinSpace.s5)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(palette?.bg ?? MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.cardXl, style: .continuous))
		.accessibilityElement(children: .contain)
	}
}
