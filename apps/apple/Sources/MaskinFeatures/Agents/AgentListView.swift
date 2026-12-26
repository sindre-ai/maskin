import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The sidebar column: search, status and team chips, then the agents grouped as the person
/// chose in Display, with loading, empty and offline states.
struct AgentListView: View {
	let store: AgentsStore
	@Binding var selection: String?
	@Binding var search: String
	/// The person's Display choices; the chips write the status and team filters of it.
	@Binding var display: AgentsDisplay
	var isLive = true
	/// Set on iPhone, where selecting a row pushes its detail with a zoom.
	var zoomNamespace: Namespace.ID?
	/// Opens the Display sheet. Nil hides the Display chip.
	var onDisplay: (() -> Void)?
	/// Rows show a chevron when tapping pushes the detail (iPhone), not in a split sidebar.
	var showsChevron = true
	/// The server's best-match order while words are typed. Nil keeps the Display order.
	var rank: PageSearchRank?
	/// "Search everything" on the last row: hands the words and the pills to the Search tab.
	var onSearchEverything: (String, Set<SearchScope>) -> Void = { _, _ in }

	/// The pills are the status and team filters the chips already write.
	private var filters: ListSearchFilters {
		let status = ListSearchSection(
			id: "status", title: "Status",
			values: [AgentStatus.running, .idle, .failed].map { ($0.rawValue, $0.label) })
		let teams = store.teamChips().filter { $0.id != AgentTeams.none }.map { ($0.id, $0.label) }
		var catalog = [status]
		if !teams.isEmpty { catalog.append(ListSearchSection(id: "team", title: "Team", values: teams)) }
		var pills: [ListSearchPill] = []
		if let current = display.status {
			pills.append(ListSearchPill(sectionID: "status", valueID: current.rawValue, title: "Status: \(current.label)"))
		}
		if let team = display.team, team != AgentTeams.none {
			pills.append(ListSearchPill(sectionID: "team", valueID: team, title: "Team: \(team)"))
		}
		return ListSearchFilters(
			catalog: catalog, pills: pills,
			pick: { option in
				if option.sectionID == "status" { display.status = AgentStatus(rawValue: option.valueID) }
				if option.sectionID == "team" { display.team = option.valueID }
			},
			remove: { pill in
				if pill.sectionID == "status" { display.status = nil }
				if pill.sectionID == "team" { display.team = nil }
			},
			clearAll: { display.status = nil; display.team = nil })
	}

	var body: some View {
		let sections = store.sections(query: ListSearchMenu.textAfterPicking(search), display: display, rank: rank?.order)
		List(selection: $selection) {
			if !isLive {
				OfflineBanner(message: L10n.tr("Live updates paused. Reconnecting…"))
					.listRowInsets(EdgeInsets())
					.listRowBackground(Color.clear)
					.listRowSeparator(.hidden)
			}
			if !store.agents.isEmpty {
				AgentChipRows(store: store, display: $display, onDisplay: onDisplay)
					.listRowInsets(EdgeInsets())
					.listRowBackground(Color.clear)
					.listRowSeparator(.hidden)
			}
			if !search.isEmpty || display.status != nil || display.team != nil, !store.agents.isEmpty {
				ListSearchCountLine(
					kind: .agents, shown: sections.reduce(0) { $0 + $1.items.count }, total: store.agents.count, narrowed: true
				)
				.listRowInsets(EdgeInsets(top: 0, leading: MaskinSpace.s9, bottom: 0, trailing: MaskinSpace.s9))
				.listRowBackground(Color.clear)
				.listRowSeparator(.hidden)
			}
			ForEach(sections) { section in
				Section {
					ForEach(section.items) { agent in
						AgentRow(
							agent: agent, team: display.rowShowsTeam ? store.team(of: agent.id) : nil,
							showsLatest: display.showsLatest, showsChevron: showsChevron
						)
						.tag(agent.id).zoomSource(id: agent.id, in: zoomNamespace)
					}
				} header: {
					if let title = section.title {
						HStack(spacing: MaskinSpace.s3) {
							Text(title)
							Text("\(section.items.count)").foregroundStyle(MaskinColor.ink5)
						}
						.maskinText(.subhead).fontWeight(.semibold)
						.foregroundStyle(MaskinColor.ink3)
						.textCase(nil)
					}
				}
			}
			if (!search.isEmpty || display.status != nil || display.team != nil), !sections.isEmpty {
				ListSearchHandoffRow(words: search) { onSearchEverything(search, [.agents]) }
					.listRowBackground(Color.clear)
			}
		}
		.listStyle(.plain)
		.overlay { overlay(isEmpty: sections.isEmpty) }
		.refreshable { await store.refresh() }
		.listSearchable(text: $search, prompt: ListSearchKind.agents.placeholder, filters: filters)
		#if os(iOS)
		.modifier(WorkingSubtitle(count: store.workingCount))
		#endif
	}

	@ViewBuilder
	private func overlay(isEmpty: Bool) -> some View {
		switch store.phase {
		case .idle, .loading:
			if store.agents.isEmpty { LoadingSkeleton(rows: 4).padding(MaskinSpace.s9) }
		case .failed(let message):
			EmptyState(symbol: "wifi.exclamationmark", title: L10n.tr("Couldn't load agents"), message: message) {
				Button("Try again") { Task { await store.refresh() } }.buttonStyle(.secondaryAction)
			}
		case .loaded:
			if isEmpty {
				if store.agents.isEmpty {
					EmptyState(
						symbol: "person.2", title: L10n.tr("No agents yet"),
						message: L10n.tr("Each agent takes one job and gets on with it."))
				} else {
					ListSearchEmpty(
						kind: .agents, words: search, hasPills: display.status != nil || display.team != nil,
						onClear: { display.status = nil; display.team = nil },
						onSearchEverything: { onSearchEverything(search, [.agents]) })
				}
			}
		}
	}
}

/// "4 working" under the large title, when anything is.
private struct WorkingSubtitle: ViewModifier {
	let count: Int

	func body(content: Content) -> some View {
		if #available(iOS 26.0, *), count > 0 {
			content.navigationSubtitle("\(count) working")
		} else {
			content
		}
	}
}

/// The two chip rows above the list: Display and the status filter, then the team filter.
private struct AgentChipRows: View {
	let store: AgentsStore
	@Binding var display: AgentsDisplay
	var onDisplay: (() -> Void)?

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			ScrollView(.horizontal, showsIndicators: false) {
				HStack(spacing: MaskinSpace.s4) {
					if let onDisplay {
						Button(action: onDisplay) {
							Label("Display", systemImage: "slider.horizontal.3")
								.maskinText(.subhead).fontWeight(.semibold)
								.foregroundStyle(MaskinColor.ink)
								.padding(.horizontal, MaskinSpace.s8)
								.frame(minHeight: MaskinSpace.touchMin)
								.background(MaskinSurface.fill, in: Capsule())
						}
						.buttonStyle(.maskinPressed(.shrink))
					}
					ForEach(store.statusChips(team: display.team)) { chip in
						let selected = (display.status?.rawValue ?? "all") == chip.id
						AgentFilterChip(label: chip.label, count: chip.count, selected: selected, outlined: false) {
							display.status = AgentStatus(rawValue: chip.id)
						}
					}
				}
				.padding(.horizontal, MaskinSpace.s9)
			}
			let teams = store.teamChips()
			if teams.count > 1 || (teams.first.map { $0.id != AgentTeams.none } ?? false) {
				ScrollView(.horizontal, showsIndicators: false) {
					HStack(spacing: MaskinSpace.s4) {
						ForEach(teams) { chip in
							let selected = display.team == chip.id
							AgentFilterChip(label: chip.label, count: chip.count, selected: selected, outlined: true) {
								display.team = selected ? nil : chip.id
							}
						}
					}
					.padding(.horizontal, MaskinSpace.s9)
				}
			}
		}
		.padding(.vertical, MaskinSpace.s3)
		.accessibilityElement(children: .contain)
	}
}

/// A pill with a label and a count: ink-filled when chosen (status), outlined (team).
struct AgentFilterChip: View {
	let label: String
	var count: Int?
	let selected: Bool
	var outlined = false
	let action: () -> Void

	var body: some View {
		Button {
			MaskinHaptics.play(.selection)
			action()
		} label: {
			HStack(spacing: MaskinSpace.s2) {
				Text(label).fontWeight(.semibold)
				if let count {
					Text("\(count)").foregroundStyle(selected && !outlined ? MaskinSurface.card : MaskinColor.ink5)
				}
			}
			.maskinText(.subhead)
			.lineLimit(1)
			.foregroundStyle(foreground)
			.padding(.horizontal, MaskinSpace.s8)
			.frame(minHeight: MaskinSpace.touchMin)
			.background(fill, in: Capsule())
			.overlay { if outlined { Capsule().strokeBorder(selected ? MaskinColor.ink : MaskinSurface.line) } }
		}
		.buttonStyle(.maskinPressed(.shrink))
		.accessibilityLabel(count.map { "\(label), \($0)" } ?? label)
		.accessibilityAddTraits(selected ? .isSelected : [])
	}

	private var foreground: Color {
		if outlined { return selected ? MaskinColor.ink : MaskinColor.ink4 }
		return selected ? MaskinSurface.card : MaskinColor.ink
	}

	private var fill: Color {
		if outlined { return selected ? MaskinSurface.fill : .clear }
		return selected ? MaskinColor.ink : MaskinSurface.fill
	}
}

/// One agent in the list: avatar (ringed while working), name, role, and optionally its team
/// and latest activity, the state on the right and a chevron when it opens the agent.
struct AgentRow: View {
	let agent: AgentSummary
	var team: String?
	var showsLatest = false
	var showsChevron = true

	var body: some View {
		HStack(alignment: .center, spacing: MaskinSpace.s7) {
			ActorAvatar(
				name: agent.name, kind: .agent, size: MaskinSpace.s14 + MaskinSpace.s4, seed: agent.id,
				mood: AgentMood(agent.status))
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				Text(agent.name)
					.maskinText(.headline)
					.foregroundStyle(MaskinColor.ink)
					.lineLimit(1)
				Text(agent.role)
					.maskinText(.subhead)
					.foregroundStyle(MaskinColor.ink4)
					.lineLimit(1)
				if let team {
					Text(team).maskinText(.caption).foregroundStyle(MaskinColor.ink5).lineLimit(1)
				}
				if showsLatest {
					Text(agent.latestLine()).maskinText(.caption).foregroundStyle(MaskinColor.ink5).lineLimit(1)
				}
			}
			Spacer(minLength: MaskinSpace.s3)
			AgentStatusLabel(status: agent.status)
			if showsChevron {
				Image(systemName: "chevron.right")
					.font(.footnote.weight(.semibold))
					.foregroundStyle(MaskinColor.ink5)
					.accessibilityHidden(true)
			}
		}
		.padding(.vertical, MaskinSpace.s2)
		.contentShape(Rectangle())
		.maskinHover()
		.accessibilityElement(children: .combine)
		.accessibilityLabel(accessibilityLabel)
	}

	private var accessibilityLabel: String {
		var parts = [agent.name, agent.status.label, agent.role]
		if let team { parts.append(team) }
		if showsLatest { parts.append(agent.latestLine()) }
		return parts.joined(separator: ", ")
	}
}

/// Dot + word for an agent's state ("Working", "Paused", …). `StatusBadge` titles by raw status
/// string, which doesn't fit an agent's "running" → "Working"; colours still come from the same
/// status palette.
struct AgentStatusLabel: View {
	let status: AgentStatus

	var body: some View {
		let colors = MaskinStatus.colors(for: status.badgeKey)
		HStack(spacing: MaskinSpace.s2) {
			Circle().fill(colors.fg).frame(width: MaskinSpace.s3, height: MaskinSpace.s3)
			Text(status.label).maskinText(.caption).foregroundStyle(colors.fg)
		}
		.lineLimit(1)
		.fixedSize()
		.accessibilityElement(children: .ignore)
		.accessibilityLabel("Status \(status.label)")
	}
}
