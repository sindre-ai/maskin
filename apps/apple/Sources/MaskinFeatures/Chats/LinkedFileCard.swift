import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// A page, document, picture or text an agent made, as a card in the conversation. A picture shows
/// inline; markdown and text fold open to their first lines; an HTML page (and anything heavy) opens
/// in the file viewer, which is where it can be read, pinned and commented on.
struct LinkedFileCard: View {
	let file: FileReference
	@Environment(\.linkedItems) private var store
	@State private var expanded: Bool
	private let open = LinkedOpener()

	init(file: FileReference, defaultExpanded: Bool = false) {
		self.file = file
		_expanded = State(initialValue: defaultExpanded)
	}

	private var kind: FileContentKind { .classify(mimeType: file.mimeType, name: file.name) }
	private var target: LinkedTarget { LinkedTarget(kind: .file, uuid: file.id) }
	private var foldsOpen: Bool { kind == .markdown || kind == .text || kind == .audio || kind == .video }
	/// An opened card that folds (not a picture or a page) says who made the file, what it is attached
	/// to and its age, above the title.
	private var showsProperties: Bool { foldsOpen && expanded }

	/// A page or document with nothing to read inline is one row: tile, name, kind. Pictures stay
	/// inline, and text, audio and video still fold open.
	private var isOneRow: Bool { kind != .image && !foldsOpen }

	/// "HTML page" has no size; any other file says what it is.
	private var kindLine: String {
		kind == .html ? "HTML page" : FileContentKind.label(forMime: file.mimeType)
	}

	var body: some View {
		if isOneRow {
			LinkedPlainRow(
				target: target, title: file.name, kindLabel: kindLine, tilePair: MaskinObjectType.typePair(for: "file"))
		} else {
			card
		}
	}

	private var card: some View {
		LinkedCardChrome {
			VStack(alignment: .leading, spacing: 0) {
				head
				if kind == .image {
					AttachmentThumbnail(
						file: ChatAttachmentRef(
							fileID: file.id, name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes),
						style: .large
					)
					.environment(\.openAttachment, { _ in open(target) })
					.padding(.horizontal, MaskinSpace.s6)
					.padding(.bottom, MaskinSpace.s6)
				}
				if foldsOpen, expanded {
					if kind == .audio || kind == .video { mediaPreview } else { preview }
				}
			}
		}
		.accessibilityElement(children: .contain)
		.task(id: showsProperties) {
			if showsProperties { await store?.loadProperties(of: file) }
		}
	}

	private var headLabel: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			HStack(spacing: MaskinSpace.s4) {
				LinkedKindChip(text: FileContentKind.label(forMime: file.mimeType))
				Text(FileStore.sizeText(file.sizeBytes)).maskinText(.microLabel).foregroundStyle(MaskinColor.ink5)
				Spacer(minLength: 0)
				if foldsOpen { LinkedChevron(expanded: expanded) }
			}
			if showsProperties {
				let properties = store?.fileProperties[file.id]
				LinkedFilePropertiesLine(properties: properties, creator: store?.owner(for: properties?.creatorID))
			}
			Text(file.name)
				.maskinText(.subhead).fontWeight(.semibold)
				.foregroundStyle(MaskinColor.ink)
				.lineLimit(expanded ? nil : 1).truncationMode(.middle)
				.multilineTextAlignment(.leading)
				.frame(maxWidth: .infinity, alignment: .leading)
		}
		.padding(.vertical, MaskinSpace.s5)
		.contentShape(Rectangle())
	}

	private var head: some View {
		HStack(alignment: .top, spacing: MaskinSpace.s3) {
			Button {
				if foldsOpen {
					withAnimation(MaskinMotion.standard) { expanded.toggle() }
				} else {
					open(target)
				}
			} label: { headLabel }
				.buttonStyle(.maskinPressed)
				.accessibilityLabel("\(FileContentKind.label(forMime: file.mimeType)), \(file.name)")
				.accessibilityHint(foldsOpen ? (expanded ? "Contracts the preview" : "Expands the preview") : "Opens the file")
			LinkedOpenButton(target: target).padding(.top, MaskinSpace.s1)
		}
		.padding(.leading, MaskinSpace.s6)
		.padding(.trailing, MaskinSpace.s3)
	}

	/// A sound or video plays in place; the bytes are read once the card opens.
	private var mediaPreview: some View {
		VStack(spacing: 0) {
			Rectangle().fill(MaskinSurface.separator).frame(height: 1)
			LinkedMediaBody(file: file, store: store)
				.padding(.horizontal, MaskinSpace.s6)
				.padding(.vertical, MaskinSpace.s5)
		}
	}

	@ViewBuilder
	private var preview: some View {
		Rectangle().fill(MaskinSurface.separator).frame(height: 1)
		Group {
			switch store?.fileTexts[file.id] {
			case .ready(let text, let isTruncated):
				VStack(alignment: .leading, spacing: MaskinSpace.s3) {
					Group {
						if kind == .markdown {
							// Markdown reads like the file's page.
							LinkedMarkdownBody(text: text)
						} else {
							Text(text).font(MaskinTypeface.mono(MaskinFontSize.t13, relativeTo: .footnote))
								.foregroundStyle(MaskinColor.ink).frame(maxWidth: .infinity, alignment: .leading)
						}
					}
					if isTruncated {
						Text("Showing the start of the file. Open it to read the rest.")
							.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					}
				}
			case .failed:
				Text("This file is too big or isn't text. Open it to read it.")
					.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					.frame(maxWidth: .infinity, alignment: .leading)
			case .error:
				HStack(spacing: MaskinSpace.s4) {
					Text("Couldn't load this file.").maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					Spacer(minLength: 0)
					Button("Retry") { Task { await store?.retryText(of: file) } }
						.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: MaskinFontWeight.w650))
						.foregroundStyle(MaskinColor.ink3)
						.frame(minHeight: MaskinSpace.touchMin)
						.buttonStyle(.maskinPressed)
				}
			case .loading, nil:
				ProgressView().controlSize(.small).frame(maxWidth: .infinity, alignment: .leading)
			}
		}
		.padding(.horizontal, MaskinSpace.s6)
		.padding(.vertical, MaskinSpace.s5)
		.task(id: expanded) { await store?.loadText(of: file) }
	}
}

/// Reads an audio or video file's bytes and hands them to the player.
private struct LinkedMediaBody: View {
	let file: FileReference
	let store: LinkedItemStore?
	@State private var phase: Phase = .loading

	private enum Phase {
		case loading
		case ready(FileDetail)
		case error
	}

	var body: some View {
		Group {
			switch phase {
			case .ready(let detail):
				if detail.contentOmitted {
					FileTooLargeView(file: detail)
				} else if detail.kind == .video {
					FileVideoView(data: detail.data, name: detail.name, mimeType: detail.mimeType)
				} else {
					FileAudioView(data: detail.data, name: detail.name, mimeType: detail.mimeType)
				}
			case .error:
				HStack(spacing: MaskinSpace.s4) {
					Text("Couldn't load this file.").maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					Spacer(minLength: 0)
					Button("Try again") { Task { await load() } }
						.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: MaskinFontWeight.w650))
						.foregroundStyle(MaskinColor.ink3)
						.frame(minHeight: MaskinSpace.touchMin)
						.buttonStyle(.maskinPressed)
				}
			case .loading:
				ProgressView().controlSize(.small).frame(maxWidth: .infinity, alignment: .leading)
			}
		}
		.task { await load() }
	}

	private func load() async {
		phase = .loading
		do {
			guard let store else { throw FileError("No file store.") }
			phase = .ready(try await store.loadFile(id: file.id))
		} catch {
			phase = .error
		}
	}
}
