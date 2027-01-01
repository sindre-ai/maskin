import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

private extension View {
	func outcomeCard() -> some View {
		frame(maxWidth: .infinity, alignment: .leading)
			.background(
				MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous)
			)
			.clipShape(RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
			.contentShape(Rectangle())
	}
}

enum OutcomeLabels {
	static func kind(_ kind: FileContentKind) -> String {
		switch kind {
		case .html: L10n.tr("Page")
		case .pdf: "PDF"
		case .markdown: L10n.tr("Document")
		case .image: L10n.tr("Image")
		case .text: L10n.tr("Text")
		case .audio: L10n.tr("Audio")
		case .video: "Video"
		case .source, .other: L10n.tr("File")
		}
	}
}

/// What the card's preview area shows while and after its file loads.
enum OutcomePreviewState: Equatable {
	case loading
	case ready(html: String)
	case unavailable

	static var unavailableLine: String { L10n.tr("Preview not available") }
	static var openLabel: String { L10n.tr("Open") }
	/// A preview still loading after this many seconds shows the file card instead.
	static let loadingTimeout: Double = 10

	/// A file that cannot be fetched, or has no readable text, is unavailable. Never a blank box.
	static func resolve(fetchedText: String?, fetchFailed: Bool) -> OutcomePreviewState {
		if let fetchedText { return .ready(html: fetchedText) }
		return fetchFailed ? .unavailable : .loading
	}
}

/// The loop's latest page, shown rendered. When the page cannot load, the card says so and
/// shows an Open cue; tapping the card (it sits inside a Button) opens the file.
struct OutcomeFeatureCard: View {
	let environment: AppEnvironment
	let output: LoopOutput
	let height: CGFloat

	var body: some View {
		VStack(alignment: .leading, spacing: 0) {
			OutcomeLivePreview(environment: environment, fileID: output.id, name: output.name)
				.frame(height: height)
				.background(MaskinSurface.cardInset2)
				.overlay(alignment: .bottom) { Rectangle().fill(MaskinSurface.line).frame(height: 1) }
			OutcomeCaption(output: output)
				.padding(MaskinSpace.s8)
		}
		.outcomeCard()
	}
}

struct OutcomeRow: View {
	let output: LoopOutput
	/// Inside a shared card: no surface of its own.
	var grouped = false

	/// "HTML", "PDF", or the file's own extension, for the chip.
	private var ext: String {
		let fileExt = (output.name as NSString).pathExtension
		if !fileExt.isEmpty { return String(fileExt.prefix(4)).uppercased() }
		return output.isHTML ? "HTML" : OutcomeLabels.kind(output.kind).uppercased()
	}

	var body: some View {
		HStack(spacing: MaskinSpace.s7) {
			Text(ext)
				.maskinText(.microLabel)
				.foregroundStyle(MaskinColor.ink3)
				.frame(width: MaskinSpace.s14 + MaskinSpace.s4, height: MaskinSpace.s13 + MaskinSpace.s1)
				.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.btn, style: .continuous))
				.accessibilityHidden(true)
			OutcomeCaption(output: output)
			Spacer(minLength: 0)
			Image(systemName: "chevron.right")
				.font(.footnote.weight(.semibold))
				.foregroundStyle(MaskinColor.ink5)
				.accessibilityHidden(true)
		}
		.padding(.vertical, MaskinSpace.s7)
		.padding(.horizontal, MaskinSpace.s8)
		.modifier(RowSurface(grouped: grouped))
	}
}

private struct RowSurface: ViewModifier {
	let grouped: Bool

	func body(content: Content) -> some View {
		if grouped {
			content.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
		} else {
			content.outcomeCard()
		}
	}
}

private struct OutcomeCaption: View {
	let output: LoopOutput

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s1) {
			Text(output.name)
				.font(MaskinTypeface.sans(MaskinFontSize.t16, weight: MaskinFontWeight.w650, relativeTo: .headline))
				.foregroundStyle(MaskinColor.ink).lineLimit(2)
			HStack(spacing: MaskinSpace.s3) {
				Text(output.sourceTitle ?? OutcomeLabels.kind(output.kind)).lineLimit(1)
				if output.updatedAt != nil {
					Text("·")
					RelativeTime(output.updatedAt)
				}
			}
			.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
		}
	}
}

/// A non-interactive rendering of a page: laid out at three times the card's width, then scaled
/// down, so it reads as a thumbnail of the whole page rather than a cropped corner of it.
private struct OutcomeLivePreview: View {
	let environment: AppEnvironment
	let fileID: String
	let name: String
	@State private var state = OutcomePreviewState.loading

	private static let zoomOut: CGFloat = 3

	var body: some View {
		GeometryReader { geo in
			switch state {
			case .ready(let html):
				PresentedHTMLView(html: html, isInteractive: false)
					.frame(width: geo.size.width * Self.zoomOut, height: geo.size.height * Self.zoomOut)
					.scaleEffect(1 / Self.zoomOut, anchor: .topLeading)
					.frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
					// A page is drawn on fixed light paper in both modes; the states below keep the card's own colours.
					.background(MaskinSurface.paper)
					.accessibilityLabel("Preview of \(name)")
			case .unavailable:
				// A file card: icon, file name, Open.
				VStack(spacing: MaskinSpace.s5) {
					Image(systemName: "doc.text")
						.font(.title)
						.foregroundStyle(MaskinColor.ink4)
						.accessibilityHidden(true)
					Text(name)
						.maskinText(.subhead).foregroundStyle(MaskinColor.ink3)
						.lineLimit(2).multilineTextAlignment(.center)
						.padding(.horizontal, MaskinSpace.s9)
					// Looks like a button; the card around it is the Button, so a tap anywhere opens the file.
					Text(OutcomePreviewState.openLabel)
						.maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.ink)
						.padding(.horizontal, MaskinSpace.s8)
						.frame(minHeight: MaskinSpace.touchMin)
						.background(MaskinSurface.card, in: Capsule())
						.overlay(Capsule().strokeBorder(MaskinSurface.line, lineWidth: 1))
				}
				.frame(maxWidth: .infinity, maxHeight: .infinity)
				.accessibilityElement(children: .combine)
				.accessibilityLabel("\(name). \(OutcomePreviewState.unavailableLine). \(OutcomePreviewState.openLabel)")
			case .loading:
				// A skeleton block with the file name under it, never a blank box.
				VStack(alignment: .leading, spacing: MaskinSpace.s5) {
					SkeletonBlock(height: geo.size.height * 0.6, cornerRadius: MaskinRadius.btn)
					Text(name)
						.maskinText(.subhead).foregroundStyle(MaskinColor.ink3)
						.lineLimit(1)
				}
				.padding(MaskinSpace.s9)
				.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
				.accessibilityElement(children: .ignore)
				.accessibilityLabel("Loading preview of \(name)")
			}
		}
		.clipped()
		.task(id: fileID) {
			// Not loaded after the timeout: show the file card. A late answer still replaces it.
			try? await Task.sleep(for: .seconds(OutcomePreviewState.loadingTimeout))
			if state == .loading { state = .unavailable }
		}
		.task(id: fileID) {
			let remote = APIFilesRemote(
				client: environment.client, credentials: environment.auth.credentialsProvider)
			let text = try? await remote.file(id: fileID).text
			state = .resolve(fetchedText: text, fetchFailed: text == nil)
		}
	}
}
