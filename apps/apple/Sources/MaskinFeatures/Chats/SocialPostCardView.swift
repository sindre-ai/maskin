import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

extension EnvironmentValues {
	/// The name of the person using the app. A post draft that names no author is drawn as them.
	@Entry var viewerName: String? = nil
}

/// A social post drawn the way its network shows it: the author line, the text, the pictures or
/// video (one image, or a swipeable carousel with a counter), and the reaction bar. One view, three
/// skins: LinkedIn and Facebook put the text above the media, Instagram puts the media first and
/// the caption under it. Same wording and behaviour as the web's post card.
///
/// The text is the caller's, so the editor a person types in and the cut they open stay the
/// draft card's own. There are no likes, counts or post time: none of them exist yet.
struct SocialPostCardView<Content: View>: View {
	let preview: ObjectPreview
	let network: ObjectPreview.PostNetwork
	@ViewBuilder let content: Content
	@Environment(\.viewerName) private var viewerName

	/// The name the draft gives, else the person looking at it. Never a provider id.
	private var authorName: String {
		let named = preview.author?.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
		if !named.isEmpty { return named }
		let viewer = viewerName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
		return viewer.isEmpty ? L10n.tr("You") : viewer
	}

	/// Only LinkedIn draws a line under the name.
	private var headline: String? {
		guard network == .linkedin else { return nil }
		let line = preview.author?.headline?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
		return line.isEmpty ? nil : line
	}

	private var media: [ObjectPreview.Media] { preview.media ?? [] }

	var body: some View {
		let shape = RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
		VStack(alignment: .leading, spacing: 0) {
			authorRow
			if network == .instagram {
				PostMediaView(media: media, network: network)
				PostReactionBar(network: network)
				textBlock
			} else {
				textBlock
				PostMediaView(media: media, network: network)
				PostReactionBar(network: network)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.clipShape(shape)
		.overlay(shape.strokeBorder(MaskinSurface.line, lineWidth: 1))
		.accessibilityElement(children: .contain)
		.accessibilityLabel("\(network.displayName) post preview")
	}

	private var authorRow: some View {
		HStack(spacing: MaskinSpace.s5) {
			Text(ActorIdentity.initials(for: authorName))
				.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: .semibold))
				.foregroundStyle(MaskinColor.ink2)
				.frame(width: 40, height: 40)
				.background(MaskinSurface.fill, in: Circle())
				.accessibilityHidden(true)
			VStack(alignment: .leading, spacing: 0) {
				Text(authorName)
					.font(MaskinTypeface.sans(MaskinFontSize.t15, weight: .semibold))
					.foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
				if let headline {
					Text(headline)
						.font(MaskinTypeface.sans(MaskinFontSize.t12))
						.foregroundStyle(MaskinColor.ink4)
						.lineLimit(1)
				}
			}
			Spacer(minLength: 0)
		}
		.padding(.horizontal, MaskinSpace.s6)
		.padding(.top, MaskinSpace.s6)
		.padding(.bottom, MaskinSpace.s3)
		.accessibilityElement(children: .combine)
	}

	private var textBlock: some View {
		content
			.frame(maxWidth: .infinity, alignment: .leading)
			.padding(.horizontal, MaskinSpace.s6)
			.padding(.vertical, MaskinSpace.s4)
	}
}

/// The reaction bar under a post, drawn for the look only: nothing here can be tapped.
private struct PostReactionBar: View {
	let network: ObjectPreview.PostNetwork

	private var items: [(symbol: String, label: String)] {
		switch network {
		case .linkedin:
			[
				("hand.thumbsup", L10n.tr("Like")), ("bubble.left", L10n.tr("Comment")),
				("arrow.2.squarepath", L10n.tr("Repost")), ("paperplane", L10n.tr("Send")),
			]
		case .facebook:
			[
				("hand.thumbsup", L10n.tr("Like")), ("bubble.left", L10n.tr("Comment")),
				("arrowshape.turn.up.right", L10n.tr("Share")),
			]
		case .instagram:
			[("heart", L10n.tr("Like")), ("bubble.right", L10n.tr("Comment")), ("paperplane", L10n.tr("Send"))]
		}
	}

	var body: some View {
		VStack(spacing: 0) {
			if network != .instagram { Rectangle().fill(MaskinSurface.separator).frame(height: 1) }
			HStack(spacing: MaskinSpace.s4) {
				ForEach(Array(items.enumerated()), id: \.element.label) { index, item in
					if network == .instagram {
						Image(systemName: item.symbol)
							.font(MaskinTypeface.sans(MaskinFontSize.t20))
					} else if network == .linkedin {
						// Four labels did not fit in an equal quarter each ("Comm…"). Each gets its natural width, space goes between them.
						if index > 0 { Spacer(minLength: MaskinSpace.s2) }
						Label(item.label, systemImage: item.symbol)
							.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: .semibold))
							.lineLimit(1)
							.fixedSize(horizontal: true, vertical: false)
					} else {
						Label(item.label, systemImage: item.symbol)
							.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: .semibold))
							.lineLimit(1)
							.minimumScaleFactor(0.7)
							.frame(maxWidth: .infinity)
					}
				}
				if network == .instagram {
					Spacer(minLength: 0)
					Image(systemName: "bookmark").font(MaskinTypeface.sans(MaskinFontSize.t20))
				}
			}
			.foregroundStyle(MaskinColor.ink4)
			.padding(.horizontal, MaskinSpace.s6)
			.padding(.vertical, MaskinSpace.s4)
		}
		.accessibilityHidden(true)
	}
}

/// The pictures and video of a post, whole and never cropped. One file draws as it is; several draw
/// as a page-by-page row you swipe, with a "2 / 7" counter on top. Instagram draws every slide in
/// the same 4:5 box so the card does not jump in height between slides.
struct PostMediaView: View {
	let media: [ObjectPreview.Media]
	let network: ObjectPreview.PostNetwork
	@State private var position: String?

	private var index: Int { media.firstIndex { $0.id == position } ?? 0 }

	var body: some View {
		switch media.count {
		case 0:
			EmptyView()
		case 1:
			PostSlide(item: media[0], framed: network == .instagram)
		default:
			ScrollView(.horizontal) {
				LazyHStack(spacing: 0) {
					ForEach(media) { item in
						PostSlide(item: item, framed: network == .instagram)
							.containerRelativeFrame(.horizontal)
							.id(item.id)
					}
				}
				.scrollTargetLayout()
			}
			.scrollTargetBehavior(.paging)
			.scrollPosition(id: $position)
			.scrollIndicators(.hidden)
			.overlay(alignment: .topTrailing) {
				Text("\(index + 1) / \(media.count)")
					.font(MaskinTypeface.sans(MaskinFontSize.t12, weight: .semibold))
					.monospacedDigit()
					.foregroundStyle(MaskinSurface.onInverse)
					.padding(.horizontal, MaskinSpace.s4)
					.padding(.vertical, MaskinSpace.s2)
					.background(MaskinSurface.inverse.opacity(0.7), in: Capsule())
					.padding(MaskinSpace.s4)
					.accessibilityHidden(true)
			}
			.accessibilityElement(children: .contain)
			.accessibilityLabel("\(media.count) slides, showing \(index + 1)")
		}
	}
}

/// One picture or video. A picture is fetched through the same loader the chat photos use; a video
/// shows as a tile that opens it in the viewer, where it plays.
private struct PostSlide: View {
	let item: ObjectPreview.Media
	let framed: Bool
	@Environment(\.attachmentImages) private var images
	@Environment(\.openAttachment) private var open
	@Environment(\.displayScale) private var displayScale
	@State private var loaded: DecodedImage?
	@State private var failed = false

	var body: some View {
		let image = loaded ?? images?.cached(item.fileId)
		Group {
			if let image {
				Image(decorative: image.cgImage, scale: displayScale)
					.resizable()
					.scaledToFit()
					.frame(maxWidth: .infinity)
					.accessibilityLabel(item.name)
					.accessibilityAddTraits(.isImage)
			} else if item.isVideo {
				videoTile
			} else if failed || images == nil {
				note(L10n.tr("Couldn\u{2019}t load {{name}}.", ["name": item.name]))
			} else {
				ProgressView().frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin * 3)
			}
		}
		.frame(maxWidth: .infinity)
		.frame(minHeight: framed ? nil : 0)
		.background(MaskinSurface.fill)
		.task(id: item.fileId) {
			guard item.isImage, loaded == nil, let images, images.cached(item.fileId) == nil else { return }
			failed = false
			loaded = await images.load(item.fileId)
			failed = loaded == nil
		}
	}

	private var videoTile: some View {
		Button { open?(item.fileId) } label: {
			VStack(spacing: MaskinSpace.s3) {
				Image(systemName: "play.circle.fill").font(MaskinTypeface.sans(MaskinFontSize.t28))
				Text(item.name)
					.font(MaskinTypeface.sans(MaskinFontSize.t13))
					.lineLimit(1)
			}
			.foregroundStyle(MaskinColor.ink3)
			.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin * 3)
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed(.shrink))
		.disabled(open == nil)
		.accessibilityLabel("Video \(item.name)")
		.accessibilityHint(open == nil ? "" : L10n.tr("Opens the video"))
	}

	private func note(_ text: String) -> some View {
		Text(text)
			.font(MaskinTypeface.sans(MaskinFontSize.t13))
			.foregroundStyle(MaskinColor.danger)
			.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin * 2)
	}
}
