import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Everything the conversation links to, newest first: the place to work through the drafts an
/// agent has written (read, approve), look at its pages and open the objects it mentions. Each
/// item says who linked it and when, with a way back to that message.
struct LinkedSheet: View {
	let entries: [LinkedEntry]
	let onJump: (LinkedEntry) -> Void
	/// A draft was approved from here: the entry it came from, its title and the approved text.
	let onApproved: (LinkedEntry, _ title: String?, _ body: String) -> Void

	@Environment(\.linkedItems) private var store
	@Environment(\.dismiss) private var dismiss
	@Environment(AppRuntime.self) private var runtime: AppRuntime?

	var body: some View {
		NavigationStack {
			LinkedItemsContent(entries: entries, onJump: onJump, onApproved: onApproved)
				.background(MaskinSurface.grouped)
				.navigationTitle("Linked")
				#if os(iOS)
				.navigationBarTitleDisplayMode(.inline)
				#endif
				.toolbar {
					ToolbarItem(placement: .confirmationAction) {
						Button("Done") { dismiss() }
					}
				}
		}
		.presentationDetents([.medium, .large])
		.presentationDragIndicator(.visible)
		// The shell presents an object or a file from above everything, and cannot while this sheet
		// is up: close it first.
		.environment(\.linkedOpen, { target in openAfterClosing(target) })
	}

	private func openAfterClosing(_ target: LinkedTarget) {
		// A link into another workspace goes through the app's link handler, as a push tap does.
		LinkedOpener.openAfterClosing(
			target, close: { dismiss() }, runtime: runtime, elsewhere: store?.otherWorkspaceURL(for: target))
	}
}

/// The linked entries as a list, or the empty state: the body of the Linked sheet and of the
/// Overview sheet's Items tab.
struct LinkedItemsContent: View {
	let entries: [LinkedEntry]
	/// What the chat's runs made that no message links to, after the linked ones. Empty on the Linked sheet.
	var produced: [ChatProducedItem] = []
	var isLoadingProduced = false
	let onJump: (LinkedEntry) -> Void
	let onApproved: (LinkedEntry, _ title: String?, _ body: String) -> Void

	@Environment(\.linkedItems) private var store
	@Environment(\.dismiss) private var dismiss

	var body: some View {
		Group {
			if entries.isEmpty && produced.isEmpty {
				if isLoadingProduced {
					ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
				} else {
					EmptyState(
						symbol: "link", title: L10n.tr("Nothing here yet"),
						message:
							L10n.tr(
								"Drafts, pages and objects that messages link to, or that agents make in this chat, will appear here."
							))
				}
			} else {
				ScrollView {
					LazyVStack(alignment: .leading, spacing: MaskinSpace.s9) {
						ForEach(entries) { entry in
							row(entry)
						}
						producedGroup(L10n.tr("Items"), produced.filter { !$0.isFile })
						producedGroup(L10n.tr("Files"), produced.filter(\.isFile))
					}
					.padding(.horizontal, MaskinSpace.s9)
					.padding(.vertical, MaskinSpace.s6)
				}
			}
		}
	}

	@ViewBuilder
	private func producedGroup(_ title: String, _ items: [ChatProducedItem]) -> some View {
		if !items.isEmpty {
			VStack(alignment: .leading, spacing: MaskinSpace.s3) {
				Text("\(title) · \(items.count)".uppercased())
					.maskinText(.microLabel).foregroundStyle(MaskinColor.ink4)
					.accessibilityAddTraits(.isHeader)
				ForEach(items) { ProducedItemRow(item: $0) }
			}
		}
	}

	private func row(_ entry: LinkedEntry) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s2) {
			HStack(spacing: MaskinSpace.s4) {
				Group {
					Text("from \(entry.actorName)")
					if let date = entry.date { Text("·"); RelativeTime(date) }
				}
				.maskinText(.caption).foregroundStyle(MaskinColor.ink5).lineLimit(1)
				Spacer(minLength: 0)
				Button("Jump to message") {
					dismiss()
					onJump(entry)
				}
				.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: MaskinFontWeight.w650, relativeTo: .footnote))
				.foregroundStyle(MaskinColor.ink3)
				.frame(minHeight: MaskinSpace.touchMin)
				.buttonStyle(.maskinPressed)
			}
			card(entry)
		}
		.accessibilityElement(children: .contain)
		// Rows are lazy, so a long list asks about what is on screen, not all hundred at once.
		.task(id: entry.target.key) { await store?.resolveWithRetries([entry.target]) }
	}

	/// The row's title when its target cannot be shown: one whole sentence per kind.
	private static func unavailableTitle(_ kind: LinkedTarget.Kind) -> String {
		switch kind {
		case .object: L10n.tr("Linked object")
		case .file: L10n.tr("Linked file")
		case .agent: L10n.tr("Linked agent")
		case .chat: L10n.tr("Linked chat")
		case .loop: L10n.tr("Linked loop")
		case .trigger: L10n.tr("Linked trigger")
		}
	}

	@ViewBuilder
	private func card(_ entry: LinkedEntry) -> some View {
		switch store?.state(for: entry.target) {
		case .ready(.plain(let reference))?:
			LinkedPlainRow(
				target: reference.target, title: reference.title, kindLabel: reference.kindLabel,
				symbol: reference.target.kind == .file ? "doc" : "doc.text")
		case .ready?:
			LinkedTargetCard(
				target: entry.target, onApproved: { title, body in onApproved(entry, title, body) }, editable: true)
		case .unavailable?:
			// Missing, in another workspace, or not reachable now: still a way to try it.
			LinkedPlainRow(
				target: entry.target, title: Self.unavailableTitle(entry.target.kind),
				kindLabel: L10n.tr("Couldn't show a preview"), symbol: entry.target.kind == .file ? "doc" : "doc.text")
		case .loading?, nil:
			RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
				.fill(MaskinSurface.fill)
				.frame(height: MaskinSpace.s14 + MaskinSpace.s14)
				.accessibilityLabel("Loading")
		}
	}
}

/// One thing the chat's runs made: its name and kind, one tap from opening it. Not a card that
/// edits, as on the web, where these are references.
private struct ProducedItemRow: View {
	let item: ChatProducedItem
	@Environment(\.linkedItems) private var store

	var body: some View {
		let shown = item.display(resolved: store?.item(for: item.target))
		LinkedPlainRow(
			target: item.target, title: shown.title, kindLabel: shown.kindLabel,
			symbol: item.isFile ? "doc" : "doc.text")
			.task(id: item.id) { await store?.resolveWithRetries([item.target]) }
	}
}
