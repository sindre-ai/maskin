import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The Flows list, with loading, empty, error and offline states. The header is the title alone;
/// when a running flow needs the viewer a "{n} need you ›" pill appears under it and filters the
/// list to those flows (handoff `7-Chat.md` §10). Flows carry no tags, so there is no filter bar.
struct LoopsListView: View {
	@Environment(\.horizontalSizeClass) private var sizeClass
	let store: LoopsStore
	@Binding var selection: String?
	let search: String
	var isLive = true
	/// Regular width: cards in a 2-3 across grid that pushes the detail, instead of a sidebar list.
	var isGrid = false
	var zoomNamespace: Namespace.ID?
	var onNew: () -> Void = {}
	/// The server's best-match order while words are typed. Nil keeps the chosen order.
	var rank: PageSearchRank?
	/// "Search everything" on the last row: hands the words and the group to the Search tab.
	var onSearchEverything: (String) -> Void = { _ in }

	/// Words or a pill are narrowing the list.
	private var narrowed: Bool { !search.isEmpty || store.filter != .everything || store.tagFilter != nil }

	@ViewBuilder private func countLine(_ shown: Int) -> some View {
		if narrowed {
			ListSearchCountLine(kind: .flows, shown: shown, total: store.loops.count, narrowed: true)
		}
	}

	@ViewBuilder private func handoff(_ shown: Int) -> some View {
		if narrowed, shown > 0 {
			ListSearchHandoffRow(words: search) { onSearchEverything(search) }
		}
	}

	var body: some View {
		let loops = store.filtered(query: ListSearchMenu.textAfterPicking(search), rank: rank?.order)
		Group {
			if isGrid { grid(loops) } else { list(loops) }
		}
		.ambientBackground()
		.overlay { overlay(isEmpty: loops.isEmpty) }
	}

	private func card(_ loop: LoopSummary) -> LoopCard {
		LoopCard(
			loop: loop, needsYou: store.needsYou(loop),
			hasUpdate: store.installs[loop.id]?.hasUpdate == true,
			update: store.display.showsSummary ? store.latestUpdate(for: loop) : nil)
	}

	/// The one-line summary and the tag chips above the cards.
	@ViewBuilder
	private var header: some View {
		if search.isEmpty {
			if let line = FlowsOverview.needsYouLine(store.loops) {
				Text(line)
					.font(MaskinTypeface.sans(MaskinFontSize.t24, weight: .semibold, relativeTo: .title2))
					.tracking(-0.02 * MaskinFontSize.t24)
					.foregroundStyle(MaskinColor.ink)
					.frame(maxWidth: .infinity, alignment: .leading)
			}
			FlowTagChips(tags: store.tags, selection: Binding(get: { store.tagFilter }, set: { store.tagFilter = $0 }))
		}
	}

	/// 2-3 cards across (adaptive columns); a card pushes the flow's detail full width.
	private func grid(_ loops: [LoopSummary]) -> some View {
		ScrollView {
			VStack(alignment: .leading, spacing: MaskinSpace.s9) {
				if !isLive {
					OfflineBanner(message: L10n.tr("Live updates paused. Reconnecting…"))
				}
				if let notice = store.notice {
					FormError(notice).onTapGesture { store.notice = nil }
				}
				header
				countLine(loops.count)
				LazyVGrid(
					columns: sizeClass == .regular
						? Array(repeating: GridItem(.flexible(), spacing: MaskinSpace.s9, alignment: .top), count: 2)
						: [GridItem(.adaptive(minimum: 340, maximum: 520), spacing: MaskinSpace.s9, alignment: .top)],
					alignment: .leading, spacing: MaskinSpace.s9
				) {
					ForEach(loops) { loop in
						Button { selection = loop.id } label: { card(loop) }
							.buttonStyle(.plain)
							.zoomSource(id: loop.id, in: zoomNamespace)
					}
				}
				handoff(loops.count)
			}
			.padding(.horizontal, MaskinSpace.s14)
			.padding(.vertical, MaskinSpace.s9)
		}
	}

	private func list(_ loops: [LoopSummary]) -> some View {
		List(selection: $selection) {
			if !isLive {
				OfflineBanner(message: L10n.tr("Live updates paused. Reconnecting…"))
					.listRowInsets(EdgeInsets())
					.listRowBackground(Color.clear)
					.listRowSeparator(.hidden)
			}
			if let notice = store.notice {
				FormError(notice)
					.listRowBackground(Color.clear)
					.onTapGesture { store.notice = nil }
			}
			header
				.listRowInsets(EdgeInsets(top: 0, leading: MaskinSpace.s9, bottom: MaskinSpace.s4, trailing: MaskinSpace.s9))
				.listRowSeparator(.hidden)
				.listRowBackground(Color.clear)
			if narrowed {
				countLine(loops.count)
					.listRowInsets(EdgeInsets(top: 0, leading: MaskinSpace.s9, bottom: 0, trailing: MaskinSpace.s9))
					.listRowSeparator(.hidden)
					.listRowBackground(Color.clear)
			}
			ForEach(loops) { loop in
				card(loop)
				.tag(loop.id)
				.zoomSource(id: loop.id, in: zoomNamespace)
				.listRowSeparator(.hidden)
				.listRowBackground(Color.clear)
				.listRowInsets(
					EdgeInsets(
						top: MaskinSpace.s3, leading: MaskinSpace.s9, bottom: MaskinSpace.s3,
						trailing: MaskinSpace.s9))
				.swipeActions(edge: .trailing, allowsFullSwipe: true) {
					if loop.status != .draft {
						Button {
							Task { await store.togglePause(loop.id) }
						} label: {
							Label(loop.isPaused ? L10n.tr("Resume") : L10n.tr("Pause"), systemImage: loop.isPaused ? "play.fill" : "pause.fill")
						}
						.tint(MaskinColor.ink3)
					}
				}
			}
			if narrowed, !loops.isEmpty {
				handoff(loops.count)
					.listRowInsets(EdgeInsets(top: 0, leading: MaskinSpace.s9, bottom: 0, trailing: MaskinSpace.s9))
					.listRowBackground(Color.clear)
			}
		}
		.listStyle(.plain)
	}

	@ViewBuilder
	private func overlay(isEmpty: Bool) -> some View {
		switch store.phase {
		case .idle, .loading:
			if store.loops.isEmpty { LoadingSkeleton(rows: 4).padding(MaskinSpace.s9) }
		case .failed(let message):
			EmptyState(symbol: "wifi.exclamationmark", title: L10n.tr("Couldn't load flows"), message: message) {
				Button("Try again") { Task { await store.refresh() } }.buttonStyle(.secondaryAction)
			}
		case .loaded:
			if isEmpty {
				if narrowed {
					ListSearchEmpty(
						kind: .flows, words: search, hasPills: store.filter != .everything || store.tagFilter != nil,
						onClear: { store.filter = .everything; store.tagFilter = nil },
						onSearchEverything: { onSearchEverything(search) })
				} else if search.isEmpty {
					EmptyState(
						symbol: "arrow.triangle.2.circlepath", title: L10n.tr("No flows running"),
						message: L10n.tr("Ask the Chief of Staff to set one up. Nothing runs until you approve it.")
					) {
						Button("Build a flow in chat", action: onNew).buttonStyle(.primaryAction)
					}
				}
			}
		}
	}
}

/// "All" and one chip per tag on any flow; hidden when no flow has a tag.
struct FlowTagChips: View {
	let tags: [String]
	@Binding var selection: String?

	var body: some View {
		if !tags.isEmpty {
			ScrollView(.horizontal, showsIndicators: false) {
				HStack(spacing: MaskinSpace.s4) {
					AgentFilterChip(label: L10n.tr("All"), selected: selection == nil) { selection = nil }
					ForEach(tags, id: \.self) { tag in
						AgentFilterChip(label: tag, selected: selection?.lowercased() == tag.lowercased()) {
							selection = tag
						}
					}
				}
			}
		}
	}
}
