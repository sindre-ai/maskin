import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The Filters bottom sheet of the Search tab: Type, Status, Updated and Sort, "Show N results" and
/// Reset. It reads and writes the same store as the chips and the pills in the field, so all three
/// always show the same filters.
struct SearchFiltersSheet: View {
	let store: SearchStore
	@Environment(\.dismiss) private var dismiss

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: MaskinSpace.s9) {
				header
				typeSection
				statusSection
				updatedSection
				sortSection
				showButton
			}
			.padding(.horizontal, MaskinSpace.s9)
			.padding(.vertical, MaskinSpace.s7)
		}
		.ambientBackground(showsBottom: false)
	}

	private var header: some View {
		HStack {
			Text("Filters").maskinText(.title).foregroundStyle(MaskinColor.ink)
				.accessibilityAddTraits(.isHeader)
			Spacer()
			Button("Reset") {
				MaskinHaptics.play(.selection)
				store.resetFilters()
			}
			.maskinText(.subhead)
			.foregroundStyle(MaskinColor.ink4)
			.frame(minHeight: MaskinSpace.touchMin)
			.buttonStyle(.maskinPressed)
			.disabled(store.activeFilterCount == 0)
		}
	}

	// MARK: Sections

	/// Groups with counts. Several can be on; "All types" clears them.
	private var typeSection: some View {
		section(L10n.tr("Type")) {
			ForEach(SearchScope.chips) { scope in
				let selected = scope == .all ? store.scopes.isEmpty : store.scopes.contains(scope)
				option(
					scope == .all ? L10n.tr("All types") : scope.title,
					count: scope == .all || store.phase != .results ? nil : store.count(in: scope), selected: selected
				) { store.toggle(scope) }
			}
		}
	}

	private var statusSection: some View {
		section(L10n.tr("Status")) {
			option(L10n.tr("Any status"), count: nil, selected: store.filters.statuses.isEmpty) {
				store.filters.statuses = []
			}
			ForEach(SearchStatus.allCases) { status in
				option(
					status.title, count: store.statusCounts[status], selected: store.filters.statuses.contains(status)
				) {
					if store.filters.statuses.contains(status) {
						store.filters.statuses.remove(status)
					} else {
						store.filters.statuses.insert(status)
					}
				}
			}
		}
	}

	private var updatedSection: some View {
		section(L10n.tr("Updated")) {
			ForEach(SearchUpdated.allCases) { updated in
				option(updated.title, count: nil, selected: store.filters.updated == updated) {
					store.filters.updated = updated
				}
			}
		}
	}

	private var sortSection: some View {
		section(L10n.tr("Sort")) {
			ForEach(SearchSort.allCases) { sort in
				option(sort.title, count: nil, selected: store.filters.sort == sort) {
					store.filters.sort = sort
				}
			}
		}
	}

	/// "Show 11 results": closes the sheet on what is listed now.
	private var showButton: some View {
		Button {
			dismiss()
		} label: {
			Text(showTitle)
				.maskinText(.headline)
				.foregroundStyle(MaskinSurface.onInverse)
				.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin)
				.background(MaskinSurface.inverse, in: Capsule())
		}
		.buttonStyle(.maskinPressed(.shrink))
	}

	private var showTitle: String {
		if store.phase == .searching { return L10n.tr("Searching\u{2026}") }
		let count = store.visibleCount
		return count == 1 ? L10n.tr("Show 1 result") : L10n.tr("Show {{count}} results", ["count": String(count)])
	}

	// MARK: Pieces

	private func section<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			SearchHeader(title).accessibilityAddTraits(.isHeader)
			LazyVGrid(
				columns: [GridItem(.adaptive(minimum: 120), spacing: MaskinSpace.s3, alignment: .leading)],
				alignment: .leading, spacing: MaskinSpace.s3
			) { content() }
		}
	}

	private func option(_ title: String, count: Int?, selected: Bool, action: @escaping () -> Void) -> some View {
		Button {
			MaskinHaptics.play(.selection)
			action()
		} label: {
			HStack(spacing: MaskinSpace.s2) {
				Text(title)
				if let count { Text("\(count)").maskinText(.caption).foregroundStyle(MaskinColor.ink5) }
			}
			.maskinText(.subhead)
			.fontWeight(selected ? .semibold : .regular)
			.foregroundStyle(selected ? MaskinColor.ink : MaskinColor.ink4)
			.padding(.horizontal, MaskinSpace.s6)
			.frame(minHeight: MaskinSpace.touchMin)
			.background(selected ? MaskinSurface.fill : Color.clear, in: Capsule())
			.contentShape(Capsule())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityAddTraits(selected ? .isSelected : [])
	}
}
