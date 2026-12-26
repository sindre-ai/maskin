import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// A GitHub pull request or issue a message links to, as a card on the same face as every other linked thing:
/// what it is, where it stands, who opened it and when it last changed. The body asks "Open this link?" before it
/// leaves for GitHub; the chevron only folds the card to one row. Every card starts open and the fold lives in the
/// view only. The words come from the server, never from GitHub, and no picture is fetched.
struct LinkedGitHubCard: View {
	let link: GitHubLink
	let preview: GitHubPreview
	/// The card as the preview sheet shows it: no fold button, and the face does not open anything (the sheet has
	/// its own Open on GitHub).
	var inSheet = false

	@Environment(\.openURL) private var openURL
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	@Environment(\.dynamicTypeSize) private var typeSize
	@State private var folded = false
	@State private var confirming = false

	private var colors: MaskinColorPair { MaskinStatus.colors(for: preview.statusKey) }
	private var stacked: Bool { typeSize.isAccessibilitySize }

	var body: some View {
		LinkedCardChrome {
			if folded && !inSheet { foldedRow } else { openCard }
		}
		.accessibilityElement(children: .contain)
		.confirmationDialog("Open this link?", isPresented: $confirming, titleVisibility: .visible) {
			Button("Open github.com") { openURL(link.webURL) }
		} message: {
			Text(link.webURL.absoluteString)
		}
	}

	// MARK: Open

	@ViewBuilder
	private var openCard: some View {
		if inSheet {
			face
				.accessibilityElement(children: .ignore)
				.accessibilityLabel(preview.cardLabel)
		} else {
			ZStack(alignment: .topTrailing) {
				Button { confirming = true } label: { face }
					.buttonStyle(.maskinPressed(.shrink))
					.accessibilityElement(children: .ignore)
					.accessibilityLabel(preview.cardLabel)
					.accessibilityHint("Opens on GitHub")
					.accessibilityAddTraits(.isLink)
				foldButton
			}
		}
	}

	private var face: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s5) {
			topRow
			titleBlock
			VStack(alignment: .leading, spacing: MaskinSpace.s5) {
				fact(label: "Repo", value: preview.repo)
				if let branches = preview.branches { fact(label: "Branches", value: branches) }
				Rectangle().fill(MaskinSurface.line).frame(height: 1)
				footer
			}
		}
		.padding(.leading, MaskinSpace.s7)
		.padding(.trailing, MaskinSpace.s7)
		.padding(.bottom, MaskinSpace.s7)
		.frame(maxWidth: .infinity, alignment: .leading)
		.contentShape(Rectangle())
	}

	private var topRow: some View {
		HStack(spacing: MaskinSpace.s5) {
			tile
			Text(preview.kindLabel.uppercased())
				.maskinText(.microLabel)
				.tracking(ChatType.mono11Tracking)
				.foregroundStyle(MaskinColor.ink4)
				.lineLimit(1)
			Spacer(minLength: 0)
			badge
			// Room for the fold button, which sits above this corner.
			if !inSheet {
				Color.clear.frame(width: MaskinSpace.touchMin - MaskinSpace.s7, height: MaskinSpace.touchMin)
			}
		}
		.frame(minHeight: MaskinSpace.touchMin)
	}

	private var titleBlock: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			Text(preview.title)
				.maskinText(.subhead).fontWeight(.semibold)
				.foregroundStyle(MaskinColor.ink)
				.lineLimit(2).multilineTextAlignment(.leading)
			// A pull request says where it comes from and goes to, on one line; an issue has no summary.
			if let summary = preview.summary {
				Text(summary)
					.font(MaskinTypeface.sans(MaskinFontSize.t13, relativeTo: .footnote))
					.foregroundStyle(MaskinColor.ink3)
					.lineLimit(1).multilineTextAlignment(.leading)
			}
		}
	}

	private var tile: some View {
		Image(systemName: link.symbol)
			.maskinSymbol(MaskinFontSize.t14, weight: .semibold)
			.foregroundStyle(MaskinColor.ink)
			.frame(width: MaskinSpace.s13, height: MaskinSpace.s13)
			.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.btn, style: .continuous))
			.accessibilityHidden(true)
	}

	/// The state in words and a tone, never the tone alone.
	private var badge: some View {
		Text(preview.stateWord)
			.maskinText(.caption).fontWeight(.semibold)
			.foregroundStyle(colors.fg)
			.lineLimit(1)
			.padding(.horizontal, MaskinSpace.s4)
			.padding(.vertical, MaskinSpace.s1)
			.background(colors.bg, in: Capsule())
	}

	@ViewBuilder
	private func fact(label: String, value: String) -> some View {
		let labelText = Text(label).maskinText(.caption).foregroundStyle(MaskinColor.ink5)
		let valueText = Text(value).maskinText(.caption).foregroundStyle(MaskinColor.ink2).lineLimit(1)
		if stacked {
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				labelText
				valueText
			}
		} else {
			HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s0) {
				labelText.frame(width: Self.factLabelWidth, alignment: .leading)
				valueText
				Spacer(minLength: 0)
			}
		}
	}

	/// The fixed column the facts' labels sit in, as on every other card.
	private static let factLabelWidth: CGFloat = 90

	@ViewBuilder
	private var footer: some View {
		if stacked {
			VStack(alignment: .leading, spacing: MaskinSpace.s2) {
				author
				updated
			}
		} else {
			HStack(spacing: MaskinSpace.s4) {
				author
				Spacer(minLength: 0)
				updated
			}
		}
	}

	/// The GitHub login, with a neutral circle holding its first letter. No avatar is fetched.
	private var author: some View {
		HStack(spacing: MaskinSpace.s3) {
			Text(preview.authorInitial)
				.maskinText(.caption).fontWeight(.semibold)
				.foregroundStyle(MaskinColor.ink3)
				.frame(width: MaskinSpace.s10, height: MaskinSpace.s10)
				.background(MaskinSurface.fill, in: Circle())
				.accessibilityHidden(true)
			Text(preview.author)
				.maskinText(.caption).foregroundStyle(MaskinColor.ink3).lineLimit(1)
		}
	}

	@ViewBuilder
	private var updated: some View {
		if let date = preview.updatedAt {
			HStack(spacing: MaskinSpace.s1) {
				Text("Updated")
				RelativeTime(date, style: .compact)
			}
			.maskinText(.caption).foregroundStyle(MaskinColor.ink5).lineLimit(1)
		}
	}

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
				Text(preview.title)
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
		.accessibilityLabel("Unfold card: \(preview.title)")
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

/// What a tap on a GitHub chip shows once the server has answered: the card, Open on GitHub and Copy link, in a
/// sheet the height of its content. Open on GitHub closes the sheet, then asks "Open this link?" naming github.com.
struct LinkedGitHubSheet: View {
	let link: GitHubLink
	let preview: GitHubPreview

	@Environment(\.dismiss) private var dismiss
	@Environment(\.dynamicTypeSize) private var typeSize
	@Environment(\.openURL) private var openURL
	@Environment(\.markdownOpenOutside) private var openOutside
	@State private var copied = false
	/// The height of the content, which is the sheet's detent. A first guess until it is measured.
	@State private var contentHeight: CGFloat = 320
	@AccessibilityFocusState private var openFocused: Bool

	private static let buttonHeight: CGFloat = 48

	var body: some View {
		Group {
			if typeSize.isAccessibilitySize {
				ScrollView { content }
			} else {
				content
			}
		}
		.presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.height(contentHeight)])
		.presentationDragIndicator(.visible)
		.accessibilityElement(children: .contain)
		.accessibilityLabel("Object preview")
		.accessibilityAction(.escape) { dismiss() }
		.onAppear { openFocused = true }
	}

	private var content: some View {
		VStack(spacing: MaskinSpace.s7) {
			HStack {
				Spacer(minLength: 0)
				Button { dismiss() } label: {
					Image(systemName: "xmark")
						.maskinSymbol(MaskinFontSize.t14, weight: .semibold)
						.foregroundStyle(MaskinColor.ink3)
						.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
						.contentShape(Rectangle())
				}
				.buttonStyle(.maskinPressed)
				.accessibilityLabel("Close")
			}
			LinkedGitHubCard(link: link, preview: preview, inSheet: true)
			VStack(spacing: MaskinSpace.s5) {
				openButton
				copyButton
			}
		}
		.padding(.horizontal, MaskinSpace.s9)
		.padding(.bottom, MaskinSpace.s9)
		.onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { contentHeight = $0 }
	}

	private var openButton: some View {
		Button(action: openOnGitHub) {
			Text("Open on GitHub")
				.maskinText(.body).fontWeight(.semibold)
				.foregroundStyle(MaskinSurface.onInverse)
				.frame(maxWidth: .infinity, minHeight: Self.buttonHeight)
				.background(MaskinColor.ink, in: RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous))
				.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityFocused($openFocused)
	}

	private var copyButton: some View {
		Button(action: copyLink) {
			Label(copied ? "Copied" : "Copy link", systemImage: copied ? "checkmark" : "link")
				.maskinText(.body).fontWeight(.semibold)
				.foregroundStyle(MaskinColor.ink)
				.frame(maxWidth: .infinity, minHeight: Self.buttonHeight)
				.overlay(
					RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
						.strokeBorder(MaskinSurface.line, lineWidth: 1)
				)
				.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
	}

	/// Closes the sheet, waits for it to finish, then asks "Open this link?" (a dialog cannot come up under a sheet).
	private func openOnGitHub() {
		let url = link.webURL
		let ask = openOutside
		let open = openURL
		dismiss()
		Task { @MainActor in
			try? await Task.sleep(for: .milliseconds(450))
			if let ask { ask(url) } else { open(url) }
		}
	}

	private func copyLink() {
		MarkdownClipboard.copy(link.webURL.absoluteString)
		MaskinHaptics.play(.selection)
		copied = true
		Task {
			try? await Task.sleep(for: .seconds(1.6))
			copied = false
		}
	}
}
