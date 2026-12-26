import MaskinCore
import MaskinDesign
import SwiftUI

/// The Agents Display sheet (handoff v15), one design with Items, Flows and Chats: Sort by and Order,
/// Group by, the Status and Team filters, and the Team and Latest properties. It reads and writes the
/// same `AgentsDisplay` the chips above the list do, so there is one state.
///
/// Present it from the Agents screen with `.sheet(isPresented:) { AgentsDisplaySheet(store: store,
/// display: $display) }` and make `AgentsScreen.displayAction` return a closure that sets that flag.
struct AgentsDisplaySheet: View {
	let store: AgentsStore
	@Binding var display: AgentsDisplay

	var body: some View {
		DisplaySheet(canReset: display.isCustomized, onReset: { display.reset() }) {
			DisplaySection(title: L10n.tr("Ordering"), showsDivider: false) {
				DisplayChoice(
					label: L10n.tr("Sort by"), options: AgentsSort.allCases.map { ($0, $0.title) }, selection: $display.sort)
				DisplayChoice(
					label: L10n.tr("Order"),
					options: [(false, Self.orderLabels(for: display.sort).natural), (true, Self.orderLabels(for: display.sort).reversed)],
					selection: $display.reversed)
			}
			DisplaySection(title: L10n.tr("Grouping")) {
				DisplayChoice(
					label: L10n.tr("Group by"), options: AgentsGrouping.allCases.map { ($0, $0.title) },
					selection: $display.grouping)
			}
			DisplaySection(title: L10n.tr("Filters")) {
				DisplayChoice(
					label: L10n.tr("Status"), options: Self.statusOptions, selection: $display.status)
				let teams = store.teamChips()
				if teams.count > 1 || (teams.first.map { $0.id != AgentTeams.none } ?? false) {
					DisplayChoice(
						label: L10n.tr("Team"),
						options: [(String?.none, L10n.tr("All teams"))] + teams.map { (Optional($0.id), $0.label) },
						selection: $display.team)
				}
			}
			DisplaySection(title: L10n.tr("Properties")) {
				DisplayToggles(
					label: L10n.tr("Show"),
					items: [
						.init(id: "team", title: L10n.tr("Team"), isOn: $display.showsTeam),
						.init(id: "latest", title: L10n.tr("Latest"), isOn: $display.showsLatest),
					])
			}
		}
	}

	/// The Status filter's chips: every status, then the three the list tells apart.
	static var statusOptions: [(value: AgentStatus?, title: String)] {
		[
			(nil, L10n.tr("All")), (.running, L10n.tr("Working")), (.idle, L10n.tr("Idle")),
			(.failed, L10n.tr("Failed")),
		]
	}

	/// The two Order chips for a sort.
	static func orderLabels(for sort: AgentsSort) -> (natural: String, reversed: String) {
		switch sort {
		case .status: (L10n.tr("Needs attention first"), L10n.tr("Idle first"))
		case .name: (L10n.tr("A to Z"), L10n.tr("Z to A"))
		case .sessions: (L10n.tr("Most first"), L10n.tr("Fewest first"))
		}
	}
}
