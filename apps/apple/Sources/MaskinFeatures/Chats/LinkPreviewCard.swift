import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The card for a web address on a line of its own in a sent message. It reads the preview the server saved on
/// the message (`LinkCards.face`): Loading while the server reads the page, then the page's title, summary and a
/// small picture, or one quiet row when there is no preview. It never shows an error: the link always works.
/// It sits on the card colour, so inside your dark message plate it is a light card on the dark plate.
struct LinkPreviewCard: View {
	let address: String
	let entries: [LinkPreview]
	let sentAt: Date?
	/// Set on a message you sent: the card then has a Remove preview button. Nil hides it. The closure is told
	/// whether the preview is now removed (true) or put back by Undo (false), and answers whether it was saved. The
	/// card shows the change at once and takes it back when the answer is no.
	var onSetRemoved: (@MainActor (Bool) async -> Bool)?

	@Environment(\.openURL) private var openURL
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	@Environment(\.dynamicTypeSize) private var typeSize
	/// Present in the app; the saved picture is a path on the server, read against its address.
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@State private var now = Date()
	@State private var pendingOpen = false
	@State private var removed = false
	@State private var pulsing = false

	private var face: LinkCards.Face? { LinkCards.face(for: address, entries: entries, sentAt: sentAt, now: now) }
	private var url: URL? { URL(string: address) }
	private var domain: String { LinkCards.domain(of: address) }
	/// Tall enough that the thread does not jump when the answer arrives.
	private static let loadingHeight: CGFloat = 96
	private var thumbnail: CGFloat { MaskinSpace.s14 + MaskinSpace.s9 }

	var body: some View {
		Group {
			if removed || face == nil {
				removedRow
			} else if let face {
				card(face)
			}
		}
		.confirmationDialog("Open this link?", isPresented: $pendingOpen, titleVisibility: .visible) {
			Button("Open \(domain)") { if let url { openURL(url) } }
		} message: {
			Text(address)
		}
		// Loading ends six seconds after the message, whether or not the server answered.
		.task(id: sentAt) {
			guard let sentAt else { return }
			let wait = sentAt.addingTimeInterval(LinkCards.loadingSeconds).timeIntervalSinceNow
			guard wait > 0 else {
				now = Date()
				return
			}
			try? await Task.sleep(for: .seconds(wait + 0.05))
			now = Date()
		}
	}

	@ViewBuilder
	private func card(_ face: LinkCards.Face) -> some View {
		switch face {
		case .loading: loadingCard
		case .ready(let entry): readyCard(entry)
		case .noPreview: noPreviewCard
		}
	}

	// MARK: Loading

	/// The domain is real; the title, summary and picture are grey bars. 96pt tall at least, so the thread does not
	/// jump when the answer arrives.
	private var loadingCard: some View {
		LinkedCardChrome {
			VStack(alignment: .leading, spacing: MaskinSpace.s5) {
				eyebrow()
				bar(width: 0.8)
				bar(width: 0.5)
			}
			.padding(MaskinSpace.s7)
			.frame(minHeight: Self.loadingHeight, alignment: .topLeading)
		}
		.opacity(pulsing && !reduceMotion ? 0.55 : 1)
		.onAppear {
			guard !reduceMotion else { return }
			withAnimation(.easeInOut(duration: MaskinDuration.pulse).repeatForever(autoreverses: true)) { pulsing = true }
		}
		.accessibilityElement(children: .ignore)
		.accessibilityLabel("Loading link preview")
		.accessibilityAddTraits(.updatesFrequently)
	}

	private func bar(width: CGFloat) -> some View {
		GeometryReader { proxy in
			RoundedRectangle(cornerRadius: MaskinRadius.tag2, style: .continuous)
				.fill(MaskinSurface.fill)
				.frame(width: proxy.size.width * width)
		}
		.frame(height: MaskinSpace.s7)
	}

	// MARK: Ready

	private func readyCard(_ entry: LinkPreview) -> some View {
		LinkedCardChrome {
			ZStack(alignment: .topTrailing) {
				Button { pendingOpen = true } label: { readyContent(entry) }
					.buttonStyle(.maskinPressed(.shrink))
					.accessibilityElement(children: .ignore)
					.accessibilityLabel("Open \(entry.title ?? entry.summary ?? domain) on \(domain), opens in a new tab")
					.accessibilityAddTraits(.isLink)
				if let onSetRemoved {
					removeButton(onSetRemoved)
				}
			}
		}
		.accessibilityElement(children: .contain)
	}

	private func readyContent(_ entry: LinkPreview) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s5) {
			eyebrow(icon: entry.iconURL.flatMap { LinkCards.assetURL($0, base: runtime?.environment.baseURL) })
			HStack(alignment: .top, spacing: MaskinSpace.s6) {
				VStack(alignment: .leading, spacing: MaskinSpace.s3) {
					if let title = entry.title {
						Text(title)
							.maskinText(.subhead).fontWeight(.semibold)
							.foregroundStyle(MaskinColor.ink)
							.lineLimit(2).multilineTextAlignment(.leading)
					}
					if let summary = entry.summary {
						Text(summary)
							.font(MaskinTypeface.sans(MaskinFontSize.t13, relativeTo: .footnote))
							.foregroundStyle(MaskinColor.ink3)
							.lineLimit(2).multilineTextAlignment(.leading)
					}
				}
				.frame(maxWidth: .infinity, alignment: .leading)
				if let picture = entry.imageURL.flatMap({ LinkCards.assetURL($0, base: runtime?.environment.baseURL) }),
					!typeSize.isAccessibilitySize
				{
					AsyncImage(url: picture) { image in
						image.resizable().scaledToFill()
					} placeholder: {
						MaskinSurface.fill
					}
					.frame(width: thumbnail, height: thumbnail)
					.clipShape(RoundedRectangle(cornerRadius: MaskinRadius.btn, style: .continuous))
					.accessibilityHidden(true)
				}
			}
			Rectangle().fill(MaskinSurface.line).frame(height: 1)
			Text(LinkCards.shortAddress(address))
				.font(MaskinTypeface.mono(MaskinFontSize.t12, relativeTo: .caption))
				.foregroundStyle(MaskinColor.ink4)
				.lineLimit(1).truncationMode(.middle)
				// Room for the Remove button at the right end of the footer.
				.padding(.trailing, onSetRemoved == nil ? 0 : MaskinSpace.s14)
		}
		.padding(MaskinSpace.s7)
		.frame(maxWidth: .infinity, alignment: .leading)
		.contentShape(Rectangle())
	}

	/// The tile, the domain in the small mono label, and an arrow: the top row of every card. The tile is the
	/// page's own icon on a Ready card that has one, the globe otherwise.
	private func eyebrow(icon: URL? = nil) -> some View {
		HStack(spacing: MaskinSpace.s5) {
			tile(icon: icon)
			Text(domain.uppercased())
				.maskinText(.microLabel)
				.tracking(ChatType.mono11Tracking)
				.foregroundStyle(MaskinColor.ink4)
				.lineLimit(1)
			Spacer(minLength: 0)
			Image(systemName: "arrow.up.right")
				.maskinSymbol(MaskinFontSize.t11, weight: .semibold)
				.foregroundStyle(MaskinColor.ink5)
				.accessibilityHidden(true)
		}
	}

	/// The page's icon when it has loaded, the globe otherwise (no icon, still loading or failed), so the tile never
	/// shows a broken image or a gap.
	private func tile(icon: URL? = nil) -> some View {
		Group {
			if let icon {
				AsyncImage(url: icon) { phase in
					if let image = phase.image {
						image.resizable().scaledToFit().padding(MaskinSpace.s2)
					} else {
						globe
					}
				}
			} else {
				globe
			}
		}
		.frame(width: MaskinSpace.s12, height: MaskinSpace.s12)
		.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.btn, style: .continuous))
		.accessibilityHidden(true)
	}

	private var globe: some View {
		Image(systemName: "globe")
			.maskinSymbol(MaskinFontSize.t14, weight: .semibold)
			.foregroundStyle(MaskinColor.ink)
	}

	/// 32pt target on a phone, always visible (there is no hover).
	private func removeButton(_ onSetRemoved: @escaping @MainActor (Bool) async -> Bool) -> some View {
		Button {
			MaskinHaptics.play(.selection)
			removed = true
			Task { @MainActor in
				if await onSetRemoved(true) == false { removed = false }
			}
		} label: {
			Image(systemName: "xmark")
				.maskinSymbol(MaskinFontSize.t12, weight: .semibold)
				.foregroundStyle(MaskinColor.ink4)
				.frame(width: MaskinSpace.s14, height: MaskinSpace.s14)
				.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.frame(maxHeight: .infinity, alignment: .bottom)
		.padding(.trailing, MaskinSpace.s2)
		.accessibilityLabel("Remove preview")
	}

	// MARK: No preview

	/// The page had nothing usable, blocked us, timed out or needs a login: one row, the domain as the title and the
	/// address under it. Never an error.
	private var noPreviewCard: some View {
		LinkedCardChrome {
			Button { pendingOpen = true } label: {
				HStack(spacing: MaskinSpace.s6) {
					tile()
					VStack(alignment: .leading, spacing: MaskinSpace.s1) {
						Text(domain)
							.maskinText(.subhead).fontWeight(.semibold)
							.foregroundStyle(MaskinColor.ink).lineLimit(1)
						Text(LinkCards.shortAddress(address))
							.font(MaskinTypeface.mono(MaskinFontSize.t12, relativeTo: .caption))
							.foregroundStyle(MaskinColor.ink4).lineLimit(1).truncationMode(.middle)
					}
					Spacer(minLength: 0)
					Image(systemName: "arrow.up.right")
						.maskinSymbol(MaskinFontSize.t12, weight: .semibold)
						.foregroundStyle(MaskinColor.ink5)
						.accessibilityHidden(true)
				}
				.padding(.horizontal, MaskinSpace.s7)
				.frame(minHeight: MaskinSpace.touchMin + MaskinSpace.s4)
				.contentShape(Rectangle())
			}
			.buttonStyle(.maskinPressed(.shrink))
			.accessibilityElement(children: .ignore)
			.accessibilityLabel("Open \(address), opens in a new tab")
			.accessibilityAddTraits(.isLink)
		}
	}

	// MARK: Removed

	/// The address stays as a chip on its own line, with "Preview removed." and Undo.
	private var removedRow: some View {
		HStack(spacing: MaskinSpace.s5) {
			Button { pendingOpen = true } label: {
				HStack(spacing: MaskinSpace.s3) {
					Image(systemName: "globe").maskinSymbol(MaskinFontSize.t14, weight: .semibold).accessibilityHidden(true)
					Text(LinkCards.shortAddress(address))
						.maskinText(.subhead).fontWeight(.semibold).lineLimit(1).truncationMode(.middle)
					Image(systemName: "arrow.up.right")
						.maskinSymbol(MaskinFontSize.t11, weight: .semibold)
						.foregroundStyle(MaskinColor.ink4).accessibilityHidden(true)
				}
				.foregroundStyle(MaskinColor.ink)
				.padding(.horizontal, MaskinSpace.s5)
				.padding(.vertical, MaskinSpace.s3)
				.background(MaskinSurface.fill, in: Capsule())
				.frame(minHeight: MaskinSpace.touchMin)
				.contentShape(Rectangle())
			}
			.buttonStyle(.maskinPressed(.shrink))
			.accessibilityLabel("\(address), opens in a new tab")
			if removed {
				Text("Preview removed.").maskinText(.caption).foregroundStyle(MaskinColor.ink4)
				Button {
					MaskinHaptics.play(.selection)
					removed = false
					if let onSetRemoved {
						Task { @MainActor in
							if await onSetRemoved(false) == false { removed = true }
						}
					}
				} label: {
					Text("Undo").maskinText(.caption).fontWeight(.semibold).foregroundStyle(MaskinColor.sigInk)
						.frame(minWidth: MaskinSpace.touchMin, minHeight: MaskinSpace.touchMin)
						.contentShape(Rectangle())
				}
				.buttonStyle(.maskinPressed)
				.accessibilityLabel("Undo")
			}
			Spacer(minLength: 0)
		}
	}
}
