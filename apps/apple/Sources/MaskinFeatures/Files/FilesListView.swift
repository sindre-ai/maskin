import MaskinAPI
import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The workspace's files, newest first. Shown by the Files tab on Items, the only place files are
/// listed. No navigation chrome of its own (snapshot-friendly).
struct FilesListView: View {
	let store: FilesListStore
	var search = ""
	/// The row calls it; the Items screen presents the viewer.
	var onOpen: (String) -> Void

	var body: some View {
		switch store.phase {
		case .idle, .loading:
			LoadingSkeleton(rows: 6).padding(MaskinSpace.s9)
		case .failed(let message):
			EmptyState(
				symbol: store.isOffline ? "wifi.slash" : "exclamationmark.triangle",
				title: "Couldn't load files", message: message
			) {
				Button("Try again") { Task { await store.load() } }
					.buttonStyle(SecondaryActionButtonStyle())
			}
		case .loaded:
			if store.files.isEmpty {
				EmptyState(
					symbol: "doc.on.doc",
					title: emptyTitle, message: emptyMessage)
			} else {
				list
			}
		}
	}

	private var emptyTitle: String {
		if !search.isEmpty { return "No matching files" }
		return store.selectedTags.isEmpty ? "No files yet" : "No files have these tags"
	}

	private var emptyMessage: String? {
		if !search.isEmpty { return "Try a different name." }
		return store.selectedTags.isEmpty ? "Files your agents and teammates add show up here." : nil
	}

	private var list: some View {
		ScrollView {
			LazyVStack(spacing: 0) {
				ForEach(store.files) { file in
					row(file)
						.task { await store.loadMoreIfNeeded(current: file) }
					if file.id != store.files.last?.id {
						Divider().overlay(MaskinSurface.separator).padding(.leading, MaskinSpace.s14 + MaskinSpace.s13)
					}
				}
			}
			.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.hero, style: .continuous))
			.padding(MaskinSpace.s9)
			.frame(maxWidth: 760)
			.frame(maxWidth: .infinity)
		}
	}

	@ViewBuilder
	private func row(_ file: FileSummary) -> some View {
		let content = HStack(spacing: MaskinSpace.s8) {
			Image(systemName: FileKindIcon.symbol(for: file.kind))
				.maskinSymbol(MaskinSpace.s11, weight: .regular)
				.foregroundStyle(MaskinColor.ink2)
				.frame(width: MaskinSpace.s14 + MaskinSpace.s4, height: MaskinSpace.s14 + MaskinSpace.s4)
				.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.cardLg, style: .continuous))
				.accessibilityHidden(true)
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				Text(file.name).maskinText(.headline).foregroundStyle(MaskinColor.ink).lineLimit(1)
				HStack(spacing: MaskinSpace.s3) {
					Text(FileContentKind.label(forMime: file.mimeType))
					Text("·")
					Text(FileStore.sizeText(file.sizeBytes))
					if file.updatedAt != nil {
						Text("·")
						RelativeTime(file.updatedAt)
					}
				}
				.maskinText(.caption)
				.foregroundStyle(MaskinColor.ink4)
				.lineLimit(1)
			}
			Spacer(minLength: 0)
			Image(systemName: "chevron.right")
				.maskinSymbol(MaskinSpace.s7, weight: .semibold)
				.foregroundStyle(MaskinColor.ink5)
				.accessibilityHidden(true)
		}
		.padding(MaskinSpace.s9)
		.frame(minHeight: MaskinSpace.touchMin + MaskinSpace.s7)
		.contentShape(Rectangle())
		.accessibilityElement(children: .combine)
		.accessibilityAddTraits(.isButton)
		Button { onOpen(file.id) } label: { content }.buttonStyle(.maskinPressed)
	}
}

/// SF Symbol for each kind of file.
enum FileKindIcon {
	static func symbol(for kind: FileContentKind) -> String {
		switch kind {
		case .markdown: "doc.richtext"
		case .text: "doc.plaintext"
		case .source: "chevron.left.forwardslash.chevron.right"
		case .html: "globe"
		case .image: "photo"
		case .pdf: "doc.text"
		case .audio: "waveform"
		case .video: "play.rectangle"
		case .other: "doc"
		}
	}
}
