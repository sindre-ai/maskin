import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// What one list gives its search field: the @ menu catalog, the pills its own state already
/// holds, and how to change that state. Chips and pills are one state because the pills are read
/// from the list's filters, never kept apart.
struct ListSearchFilters {
	var catalog: [ListSearchSection]
	var pills: [ListSearchPill]
	/// An option was picked in the @ menu.
	var pick: (ListSearchOption) -> Void
	/// A pill's x, or Backspace on empty words.
	var remove: (ListSearchPill) -> Void
	/// The field's X: every pill goes (the words are cleared by the field).
	var clearAll: () -> Void

	func menu(for text: String) -> [ListSearchMenuSection]? {
		ListSearchMenu.make(for: text, catalog: catalog, picked: pills)
	}
}

/// A filter shown inside the field, with an x that removes it. People show their name alone.
struct ListSearchPillView: View {
	let pill: ListSearchPill
	let onRemove: () -> Void

	var body: some View {
		Button(action: onRemove) {
			HStack(spacing: MaskinSpace.s2) {
				Text(pill.title).maskinText(.subhead).lineLimit(1)
				Image(systemName: "xmark").maskinSymbol(MaskinFontSize.t12).accessibilityHidden(true)
			}
			.foregroundStyle(MaskinColor.ink)
			.padding(.horizontal, MaskinSpace.s4)
			.frame(minHeight: MaskinSpace.s14)
			.background(MaskinSurface.fill, in: Capsule())
		}
		.buttonStyle(.plain)
		.accessibilityLabel("Remove \(pill.title)")
	}
}

/// The @ menu of a list: one card per section, a tap makes the option a pill.
struct ListSearchMenuView: View {
	let sections: [ListSearchMenuSection]
	let onPick: (ListSearchOption) -> Void

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: MaskinSpace.s7) {
				ForEach(sections) { section in
					VStack(alignment: .leading, spacing: MaskinSpace.s3) {
						SearchHeader(section.title).accessibilityAddTraits(.isHeader)
						VStack(spacing: 0) {
							if let line = section.emptyLine {
								Text(line).maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
									.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin, alignment: .leading)
							}
							ForEach(Array(section.options.enumerated()), id: \.element.id) { index, option in
								if index > 0 { Divider() }
								Button { onPick(option) } label: {
									HStack(spacing: MaskinSpace.s5) {
										if let person = option.person {
											ActorAvatar(
												name: person.name, kind: person.isAgent ? .agent : .human,
												size: MaskinSpace.s11, seed: person.id)
										}
										Text(option.title).maskinText(.body).foregroundStyle(MaskinColor.ink)
											.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
									}
									.frame(minHeight: MaskinSpace.touchMin)
									.contentShape(Rectangle())
								}
								.buttonStyle(.maskinPressed)
							}
						}
						.padding(.horizontal, MaskinSpace.s7)
						.background(
							MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
					}
				}
			}
			.padding(.bottom, MaskinSpace.s9)
		}
		.frame(maxHeight: .infinity, alignment: .top)
		.background(MaskinSurface.grouped)
	}
}

/// The count line, the hand-off row and the empty block that sit under a list's search field.
struct ListSearchCountLine: View {
	let kind: ListSearchKind
	let shown: Int
	let total: Int
	let narrowed: Bool

	var body: some View {
		Text(ListSearchCopy.countLine(kind: kind, shown: shown, total: total, narrowed: narrowed))
			.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
			.frame(maxWidth: .infinity, alignment: .leading)
			.accessibilityAddTraits(.updatesFrequently)
	}
}

/// "Search everything for “words”": the last row while words or pills are on.
struct ListSearchHandoffRow: View {
	let words: String
	let onTap: () -> Void

	var body: some View {
		Button(action: onTap) {
			HStack(spacing: MaskinSpace.s5) {
				Image(systemName: "magnifyingglass").foregroundStyle(MaskinColor.ink4).accessibilityHidden(true)
				VStack(alignment: .leading, spacing: MaskinSpace.s1) {
					Text(ListSearchCopy.handoffTitle(words: words)).maskinText(.headline)
						.foregroundStyle(MaskinColor.ink).lineLimit(2)
					Text(ListSearchCopy.handoffSubtitle).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
				}
				.frame(maxWidth: .infinity, alignment: .leading)
				Image(systemName: "chevron.right").foregroundStyle(MaskinColor.ink5).accessibilityHidden(true)
			}
			.frame(minHeight: MaskinSpace.touchMin)
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
	}
}

/// "No chats match “xy”" with the next steps, the same on all four lists.
struct ListSearchEmpty: View {
	let kind: ListSearchKind
	let words: String
	let hasPills: Bool
	let onClear: () -> Void
	let onSearchEverything: () -> Void

	var body: some View {
		EmptyState(
			symbol: "magnifyingglass", title: ListSearchCopy.emptyTitle(kind: kind, words: words),
			message: ListSearchCopy.emptyMessage
		) {
			VStack(spacing: MaskinSpace.s3) {
				if hasPills {
					Button("Clear filters", action: onClear).buttonStyle(.secondaryAction)
				}
				Button("Search everything", action: onSearchEverything).buttonStyle(.secondaryAction)
			}
		}
	}
}

extension View {
	/// The system search field with the list's pills as search tokens and the @ menu as the
	/// suggestion list (Agents, whose list keeps the iOS field).
	func listSearchable(text: Binding<String>, prompt: String, filters: ListSearchFilters) -> some View {
		searchable(
			text: text,
			tokens: Binding(
				get: { filters.pills },
				set: { new in
					let kept = Set(new.map(\.id))
					for pill in filters.pills where !kept.contains(pill.id) { filters.remove(pill) }
				}),
			prompt: L10n.tr(prompt)
		) { pill in
			Text(pill.title)
		}
		.searchSuggestions {
			if let menu = filters.menu(for: text.wrappedValue) {
				ForEach(menu) { section in
					Section(section.title) {
						if let line = section.emptyLine { Text(line).foregroundStyle(MaskinColor.ink4) }
						ForEach(section.options) { option in
							Button {
								MaskinHaptics.play(.selection)
								text.wrappedValue = ListSearchMenu.textAfterPicking(text.wrappedValue)
								filters.pick(option)
							} label: {
								Text(option.title)
							}
						}
					}
				}
			}
		}
	}
}
