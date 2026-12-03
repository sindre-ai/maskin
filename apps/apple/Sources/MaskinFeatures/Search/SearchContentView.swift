import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// One thing waiting on the person, shown above the recents while the field is empty.
struct SearchNeedsYou: Identifiable, Equatable {
	/// The object the card is about.
	let id: String
	let title: String
	/// The object type (`bet`, `task`...), shown as a mono label.
	let type: String?
}

/// A results group heading in the v3 style: sentence case, semibold, like the Chats list.
struct SearchHeader: View {
	let text: String
	init(_ text: String) { self.text = text }

	var body: some View {
		Text(text).maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.ink3)
	}
}

/// What the Create rows under the results can start.
enum SearchCreate: CaseIterable {
	case item, flow, chat

	var title: String {
		switch self {
		case .item: "New item"
		case .flow: "New flow"
		case .chat: "New chat"
		}
	}

	var symbol: String {
		switch self {
		case .item: "square.stack.3d.up"
		case .flow: "arrow.triangle.2.circlepath"
		case .chat: "bubble.left"
		}
	}
}

/// The search tab's content for a given store state, in a scroll view.
struct SearchContentView: View {
	let store: SearchStore
	var needsYou: [SearchNeedsYou] = []
	var onOpenNeedsYou: (String) -> Void = { _ in }
	var onAskChiefOfStaff: (String) -> Void = { _ in }
	/// The Create rows under the results; nil hides that row.
	var onCreate: (SearchCreate, String) -> Void = { _, _ in }
	var createKinds: [SearchCreate] = [.flow, .chat]
	/// The long-press menu of a result; empty for a kind with no menu.
	var rowMenu: (SearchResult) -> AnyView = { _ in AnyView(EmptyView()) }
	let onSelect: (SearchResult) -> Void

	var body: some View {
		ScrollView {
			SearchContentBody(
				store: store, onSelect: onSelect, showsChips: true, needsYou: needsYou,
				onOpenNeedsYou: onOpenNeedsYou, onAskChiefOfStaff: onAskChiefOfStaff, onCreate: onCreate, createKinds: createKinds,
				rowMenu: rowMenu)
				.padding(.horizontal, MaskinSpace.s9)
				.padding(.vertical, MaskinSpace.s5)
				.frame(maxWidth: 760)
				.frame(maxWidth: .infinity)
		}
		.scrollDismissesKeyboard(.interactively)
		.ambientBackground()
	}
}

/// Recents, skeleton, error, empty and ordered results as plain stacks (no scroll view), so it
/// also renders in `ImageRenderer` snapshots.
struct SearchContentBody: View {
	let store: SearchStore
	let onSelect: (SearchResult) -> Void
	var showsChips = false
	var needsYou: [SearchNeedsYou] = []
	var onOpenNeedsYou: (String) -> Void = { _ in }
	var onAskChiefOfStaff: (String) -> Void = { _ in }
	var onCreate: ((SearchCreate, String) -> Void)?
	/// The Create rows to offer; New item only when the shell can start one.
	var createKinds: [SearchCreate] = [.flow, .chat]
	var rowMenu: (SearchResult) -> AnyView = { _ in AnyView(EmptyView()) }

	private var typed: String { store.query.trimmingCharacters(in: .whitespacesAndNewlines) }

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s9) {
			if showsChips { SearchScopeChips(store: store) }
			SearchParticipantPills(store: store)
			let suggestions = store.mentionSuggestions
			if suggestions.isEmpty {
				if !typed.isEmpty, askRowShows { askRow }
				phaseContent
				if !typed.isEmpty, onCreate != nil, store.phase == .results { createSection }
			} else {
				mentionMenu(suggestions)
			}
		}
	}

	@ViewBuilder private var phaseContent: some View {
		switch store.phase {
		case .idle:
			needsYouSection
			recents
		case .searching where store.allResults.isEmpty:
			LoadingSkeleton(rows: 5)
		case .failed(let message):
			EmptyState(
				symbol: store.isOffline ? "wifi.slash" : "exclamationmark.triangle",
				title: "Search did not work",
				message: store.isOffline ? message : "Your words and filters are kept. Check your connection and try again."
			) {
				Button("Try again") { Task { await store.retry() } }
					.buttonStyle(SecondaryActionButtonStyle())
			}
		case .searching, .results:
			results
		}
	}

	private var askRowShows: Bool {
		switch store.phase {
		case .searching, .results: true
		default: false
		}
	}

	/// "Ask Chief of Staff" over the results: hands the typed words to a chat (v3 card 1c).
	private var askRow: some View {
		Button { onAskChiefOfStaff(typed) } label: {
			HStack(spacing: MaskinSpace.s5) {
				Image(systemName: "sparkles")
					.maskinSymbol(MaskinFontSize.t16)
					.foregroundStyle(MaskinColor.ink)
					.frame(width: MaskinSpace.s13, height: MaskinSpace.s13)
					.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.input, style: .continuous))
					.accessibilityHidden(true)
				VStack(alignment: .leading, spacing: MaskinSpace.s1) {
					Text("Ask Chief of Staff").maskinText(.headline).foregroundStyle(MaskinColor.ink)
					Text("\u{201C}\(typed)\u{201D} \u{00B7} opens a new chat, nothing is sent").maskinText(.subhead).foregroundStyle(MaskinColor.ink4).lineLimit(2)
				}
				.frame(maxWidth: .infinity, alignment: .leading)
				Image(systemName: "chevron.right").foregroundStyle(MaskinColor.ink5).accessibilityHidden(true)
			}
			.padding(.horizontal, MaskinSpace.s7)
			.padding(.vertical, MaskinSpace.s5)
			.frame(minHeight: MaskinSpace.touchMin)
			.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
			.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
	}

	/// New item, New flow and New chat, carrying what was typed, under the results.
	private var createSection: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			SearchHeader("Create").accessibilityAddTraits(.isHeader)
			card {
				ForEach(Array(createKinds.enumerated()), id: \.element) { index, create in
					if index > 0 { Divider() }
					Button { onCreate?(create, typed) } label: {
						Label(create.title, systemImage: create.symbol)
							.maskinText(.body).foregroundStyle(MaskinColor.ink)
							.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin, alignment: .leading)
							.contentShape(Rectangle())
					}
					.buttonStyle(.maskinPressed)
				}
			}
		}
	}

	/// The "@" menu: people and agents that match what was typed after the "@". Tapping one makes it
	/// a pill. When nobody matches, this is not shown and the text is searched as it is.
	private func mentionMenu(_ suggestions: [SearchPerson]) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			SearchHeader("People and agents").accessibilityAddTraits(.isHeader)
			card {
				ForEach(Array(suggestions.enumerated()), id: \.element.id) { index, person in
					if index > 0 { Divider() }
					Button { store.pick(person) } label: {
						HStack(spacing: MaskinSpace.s5) {
							ActorAvatar(
								name: person.name, kind: person.isAgent ? .agent : .human, size: MaskinSpace.s11,
								seed: person.id)
							Text(person.name).maskinText(.body).foregroundStyle(MaskinColor.ink).lineLimit(1)
								.frame(maxWidth: .infinity, alignment: .leading)
							Text(person.isAgent ? "Agent" : "Person").maskinText(.caption)
								.foregroundStyle(MaskinColor.ink5)
						}
						.padding(.vertical, MaskinSpace.s3)
						.frame(minHeight: MaskinSpace.touchMin)
						.contentShape(Rectangle())
					}
					.buttonStyle(.maskinPressed)
				}
			}
		}
	}

	/// Live items waiting on the person (the open decisions of For you), most pressing first.
	@ViewBuilder private var needsYouSection: some View {
		if !needsYou.isEmpty {
			VStack(alignment: .leading, spacing: MaskinSpace.s4) {
				SearchHeader("Needs you").accessibilityAddTraits(.isHeader)
				card {
					ForEach(Array(needsYou.enumerated()), id: \.element.id) { index, item in
						if index > 0 { Divider() }
						Button { onOpenNeedsYou(item.id) } label: {
							HStack(spacing: MaskinSpace.s5) {
								RoundedRectangle(cornerRadius: MaskinRadius.tag2, style: .continuous)
									.fill(MaskinColor.sigInk)
									.frame(width: MaskinSpace.s4, height: MaskinSpace.s4)
									.accessibilityHidden(true)
								VStack(alignment: .leading, spacing: MaskinSpace.s1) {
									Text(item.title).maskinText(.headline).foregroundStyle(MaskinColor.ink)
										.lineLimit(2)
									if let type = item.type {
										Text(type).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
									}
								}
								.frame(maxWidth: .infinity, alignment: .leading)
								Image(systemName: "chevron.right").foregroundStyle(MaskinColor.ink5)
									.accessibilityHidden(true)
							}
							.padding(.vertical, MaskinSpace.s5)
							.frame(minHeight: MaskinSpace.touchMin)
							.contentShape(Rectangle())
						}
						.buttonStyle(.maskinPressed)
					}
				}
			}
		}
	}

	@ViewBuilder private var recents: some View {
		if store.recents.isEmpty && needsYou.isEmpty {
			EmptyState(
				symbol: "magnifyingglass", title: "Search everything",
				message: "Chats, flows, agents, people, items, automations and files in this workspace.")
		} else if store.recents.isEmpty {
			EmptyView()
		} else {
			VStack(alignment: .leading, spacing: MaskinSpace.s4) {
				HStack {
					SearchHeader("Recent")
					Spacer()
					Button("Clear") { store.clearRecents() }
						.maskinText(.caption)
						.foregroundStyle(MaskinColor.ink4)
						.buttonStyle(.maskinPressed)
				}
				card {
					ForEach(Array(store.recents.enumerated()), id: \.element) { index, recent in
						if index > 0 { Divider() }
						HStack {
							Button { store.setQuery(recent) } label: {
								Label(recent, systemImage: "clock.arrow.circlepath")
									.maskinText(.body)
									.foregroundStyle(MaskinColor.ink)
									.frame(maxWidth: .infinity, alignment: .leading)
									.contentShape(Rectangle())
							}
							.buttonStyle(.maskinPressed)
							Button { store.removeRecent(recent) } label: {
								Image(systemName: "xmark").foregroundStyle(MaskinColor.ink5)
									.frame(minWidth: MaskinSpace.touchMin, minHeight: MaskinSpace.touchMin)
									.contentShape(Rectangle())
							}
							.buttonStyle(.maskinPressed)
							.accessibilityLabel("Remove \(recent)")
						}
						.padding(.vertical, MaskinSpace.s5)
					}
				}
			}
		}
	}

	/// "11 results for “words”", "1 result for …" or "Searching…", as on the web.
	private var countLine: String {
		if store.phase == .searching { return "Searching\u{2026}" }
		let count = store.visibleCount
		let noun = count == 1 ? "result" : "results"
		return typed.isEmpty ? "\(count) \(noun)" : "\(count) \(noun) for \u{201C}\(typed)\u{201D}"
	}

	/// The groups in the web's order (Chats, Flows, Agents, People, Items, Automations, Files), each with
	/// its count and Show only. Inside a group the server's order is kept. Narrowed to one group, the
	/// rows come as one list.
	@ViewBuilder private var results: some View {
		let rows = store.rows
		if rows.isEmpty {
			noMatch
		} else {
			Text(countLine).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
				.accessibilityAddTraits(.updatesFrequently)
			if store.scopes.isEmpty {
				ForEach(store.sections) { section in
					VStack(alignment: .leading, spacing: MaskinSpace.s4) {
						groupHeader(section)
						card { resultRows(section.results) }
					}
				}
			} else {
				card { resultRows(rows) }
			}
			if store.isPartial {
				Label("Some results couldn't be loaded.", systemImage: "exclamationmark.circle")
					.maskinText(.caption)
					.foregroundStyle(MaskinColor.ink4)
			}
		}
	}

	/// "Chats 4" with "Show only chats" at the right. Items has no Show only.
	private func groupHeader(_ section: SearchSection) -> some View {
		HStack {
			SearchHeader("\(section.group.title) \(section.results.count)")
				.accessibilityAddTraits(.isHeader)
			Spacer()
			if let word = section.group.showOnlyWord,
				let scope = SearchScope.allCases.first(where: { $0.group == section.group })
			{
				Button("Show only \(word)") {
					MaskinHaptics.play(.selection)
					store.scope = scope
				}
				.maskinText(.caption)
				.foregroundStyle(MaskinColor.ink4)
				.frame(minHeight: MaskinSpace.touchMin)
				.buttonStyle(.maskinPressed)
			}
		}
	}

	@ViewBuilder private func resultRows(_ rows: [SearchResult]) -> some View {
		ForEach(Array(rows.enumerated()), id: \.element.id) { index, result in
			if index > 0 { Divider() }
			Button { onSelect(result) } label: {
				SearchResultRow(result: result, query: store.query)
					.padding(.vertical, MaskinSpace.s3)
			}
			.buttonStyle(.maskinPressed)
			.maskinHover()
			.contextMenu { rowMenu(result) }
		}
	}

	/// Nothing in the chosen scope: offer to hand the question to Chief of Staff.
	private var noMatch: some View {
		VStack(spacing: MaskinSpace.s3) {
			Text(typed.isEmpty ? "Nothing matches these filters" : "Nothing matches \u{201C}\(typed)\u{201D}")
				.maskinText(.title).foregroundStyle(MaskinColor.ink)
			Text("Check the spelling, use fewer words or clear the filters. An agent can look further than the index does.")
				.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
				.multilineTextAlignment(.center)
			Button { onAskChiefOfStaff(store.query) } label: {
				Text("Ask Chief of Staff")
					.maskinText(.headline)
					.foregroundStyle(MaskinSurface.onInverse)
					.padding(.horizontal, MaskinSpace.s8)
					.frame(minHeight: MaskinSpace.touchMin)
					.background(MaskinSurface.inverse, in: Capsule())
			}
			.buttonStyle(.maskinPressed(.shrink))
			.padding(.top, MaskinSpace.s5)
		}
		.frame(maxWidth: .infinity)
		.padding(.vertical, MaskinSpace.s13)
		.padding(.horizontal, MaskinSpace.s9)
		.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.tile, style: .continuous))
	}

	private func card<C: View>(@ViewBuilder _ content: () -> C) -> some View {
		VStack(spacing: 0) { content() }
			.padding(.horizontal, MaskinSpace.s7)
			.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
	}
}

/// One chip per group with counts, in the web order, plus the type sub-chips under Items. Narrows
/// the results without searching again.
struct SearchScopeChips: View {
	let store: SearchStore

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s5) {
			ScrollView(.horizontal, showsIndicators: false) {
				HStack(spacing: MaskinSpace.s2) {
					ForEach(SearchScope.chips) { scope in chip(scope) }
				}
			}
			let types = store.objectTypes
			if store.scopes == [.objects], types.count > 1 {
				ScrollView(.horizontal, showsIndicators: false) {
					HStack(spacing: MaskinSpace.s8) {
						subChip(nil, label: "All types")
						ForEach(types, id: \.self) { type in subChip(type, label: type.replacingOccurrences(of: "_", with: " ").capitalized) }
					}
					.padding(.horizontal, MaskinSpace.s5)
				}
			}
		}
	}

	private func chip(_ scope: SearchScope) -> some View {
		let selected = scope == .all ? store.scopes.isEmpty : store.scopes.contains(scope)
		return Button {
			MaskinHaptics.play(.selection)
			store.toggle(scope)
		} label: {
			HStack(spacing: MaskinSpace.s2) {
				Text(scope.title)
				if store.phase == .results {
					Text("\(store.count(in: scope))").maskinText(.caption).foregroundStyle(MaskinColor.ink5)
				}
			}
			.maskinText(.subhead)
			.fontWeight(selected ? .semibold : .regular)
			.foregroundStyle(selected ? MaskinColor.ink : MaskinColor.ink4)
			.padding(.horizontal, MaskinSpace.s6)
			.frame(minHeight: MaskinSpace.s14)
			.background(selected ? MaskinSurface.fill : Color.clear, in: Capsule())
			.contentShape(Capsule())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityAddTraits(selected ? .isSelected : [])
	}

	private func subChip(_ type: String?, label: String) -> some View {
		let selected = store.objectType == type
		return Button {
			MaskinHaptics.play(.selection)
			store.objectType = type
		} label: {
			Text(label).maskinText(.subhead)
				.fontWeight(selected ? .semibold : .regular)
				.foregroundStyle(selected ? MaskinColor.ink : MaskinColor.ink4)
				.frame(minHeight: MaskinSpace.touchMin)
				.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityAddTraits(selected ? .isSelected : [])
	}
}

/// The people and agents picked with "@", as removable pills, with a line saying what is shown.
struct SearchParticipantPills: View {
	let store: SearchStore

	var body: some View {
		if !store.participants.isEmpty {
			VStack(alignment: .leading, spacing: MaskinSpace.s3) {
				ScrollView(.horizontal, showsIndicators: false) {
					HStack(spacing: MaskinSpace.s3) {
						ForEach(store.participants) { person in pill(person) }
					}
				}
				Text("Only chats with everyone picked are shown.")
					.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
			}
		}
	}

	private func pill(_ person: SearchPerson) -> some View {
		HStack(spacing: MaskinSpace.s3) {
			ActorAvatar(
				name: person.name, kind: person.isAgent ? .agent : .human, size: MaskinSpace.s11, seed: person.id)
			Text(person.name).maskinText(.subhead).foregroundStyle(MaskinColor.ink).lineLimit(1)
			Button { store.removeParticipant(person) } label: {
				Image(systemName: "xmark").foregroundStyle(MaskinColor.ink5)
					.frame(minWidth: MaskinSpace.touchMin, minHeight: MaskinSpace.touchMin)
					.contentShape(Rectangle())
			}
			.buttonStyle(.maskinPressed)
			.accessibilityLabel("Remove \(person.name)")
		}
		.padding(.leading, MaskinSpace.s5)
		.background(MaskinSurface.fill, in: Capsule())
	}
}
