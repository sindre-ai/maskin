import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// What a tap on a chip or a card shows: the card, an Open button and a Copy link button, in a sheet
/// the height of its content. Open closes the sheet, then opens the target.
struct LinkedChipSheet: View {
	/// Whether a chip tap shows this sheet. Off: a tap opens the object straight away. The sheet is
	/// meant to come from a long-press, but a chip is a link run inside one `Text`, which takes no
	/// per-link gesture, so for now nothing shows it.
	static let tapShowsSheet = false

	let target: LinkedTarget
	/// The web address Copy link puts on the pasteboard.
	let webURL: URL
	/// The card, drawn as the sheet's face.
	let card: AnyView

	@Environment(\.dismiss) private var dismiss
	@Environment(\.dynamicTypeSize) private var typeSize
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@State private var copied: Bool
	/// The height of the content, which is the sheet's detent. A first guess until it is measured.
	@State private var contentHeight: CGFloat = 320
	@AccessibilityFocusState private var openFocused: Bool

	init(target: LinkedTarget, webURL: URL, card: AnyView, copied: Bool = false) {
		self.target = target
		self.webURL = webURL
		self.card = card
		_copied = State(initialValue: copied)
	}

	/// An object's card.
	init(object: LinkedObject, webURL: URL, copied: Bool = false) {
		self.init(
			target: object.target, webURL: webURL, card: AnyView(LinkedObjectCard(object: object, preview: true)),
			copied: copied)
	}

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
		.accessibilityLabel("Item preview")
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
			card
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
		Button {
			LinkedOpener.openAfterClosing(target, close: { dismiss() }, runtime: runtime)
		} label: {
			Text("Open")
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
			Label(copied ? L10n.tr("Copied") : L10n.tr("Copy link"), systemImage: copied ? "checkmark" : "link")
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

	private func copyLink() {
		MarkdownClipboard.copy(webURL.absoluteString)
		MaskinHaptics.play(.selection)
		copied = true
		Task {
			try? await Task.sleep(for: .seconds(1.6))
			copied = false
		}
	}
}

extension LinkedItemStores {
	/// The sheet a chip tap shows, for an object the store has already read. Nil for anything else
	/// (an address that is not an object, one still loading, a draft), so the tap opens it as before.
	static func chipPreview(for url: URL, environment: AppEnvironment) -> AnyView? {
		// A GitHub link shows its sheet once the server has answered; until then the tap asks "Open this link?".
		if let github = GitHubLink(url: url) { return GitHubPreviewStores.chipPreview(for: github, environment: environment) }
		// An agent's chip shows the fuller card once the store has read the agent (the object chip's sheet is off).
		if let link = DeepLink(url: url), case .agent = link, let target = LinkedTarget.parse(href: url.absoluteString),
			let store = store(for: environment), case .agent(let agent)? = store.item(for: target)
		{
			let card = AnyView(LinkedPlaceCard(face: LinkedPlaceFace(fullAgent: agent), preview: true))
			return AnyView(
				LinkedChipSheet(target: target, webURL: link.universalURL(), card: card).environment(\.linkedItems, store))
		}
		guard LinkedChipSheet.tapShowsSheet, let link = DeepLink(url: url), case .object = link,
			let target = LinkedTarget.parse(href: url.absoluteString), let store = store(for: environment),
			case .object(let object)? = store.item(for: target)
		else { return nil }
		return AnyView(LinkedChipSheet(object: object, webURL: link.universalURL()).environment(\.linkedItems, store))
	}
}
