import MaskinCore
import SwiftUI

extension AppEnvironment {
	/// The routes behind the access page.
	@MainActor
	func accessPageRemote() -> URLSessionAccessPage {
		URLSessionAccessPage(
			baseURL: baseURL, clientSource: clientSource, credentials: auth.credentialsProvider)
	}
}

/// The one access page: pick an agent, see every thing it may use with its rung, change a rung.
/// The web page shows the same words.
struct AccessPageView: View {
	let environment: AppEnvironment
	@State private var store: AccessPageStore?
	@State private var target: AccessThing?

	var body: some View {
		Group {
			if let store {
				content(store)
			} else {
				ProgressView()
			}
		}
		.navigationTitle("Access")
		#if os(iOS)
			.navigationBarTitleDisplayMode(.inline)
		#endif
		.task {
			guard store == nil else { return }
			let made = AccessPageStore(remote: environment.accessPageRemote())
			store = made
			await made.load()
		}
	}

	@ViewBuilder
	private func content(_ store: AccessPageStore) -> some View {
		switch store.phase {
		case .failed(let message):
			Text(message).foregroundStyle(.secondary).padding()
		case .idle, .loading:
			ProgressView()
		case .loaded:
			if store.agents.isEmpty {
				Text("No agents yet.").foregroundStyle(.secondary).padding()
			} else {
				list(store)
			}
		}
	}

	private func list(_ store: AccessPageStore) -> some View {
		List {
			Section {
				Picker(
					"Agent",
					selection: Binding(
						get: { store.selectedAgent?.id ?? "" },
						set: { store.selectedAgentId = $0 })
				) {
					ForEach(store.agents) { agent in Text(agent.name).tag(agent.id) }
				}
			}
			Section {
				if store.rows.isEmpty {
					Text("\(store.selectedAgent?.name ?? "This agent") has no connected tools to set.")
						.foregroundStyle(.secondary)
				}
				ForEach(store.rows) { thing in
					Button {
						target = thing
					} label: {
						HStack {
							VStack(alignment: .leading, spacing: 2) {
								Text(thing.name)
								if thing.hasGroupLevels {
									Text("Some actions here have their own level, set on the integration.")
										.font(.footnote).foregroundStyle(.secondary)
								}
								if store.narrowedBy(thing) > 0 {
									Text("Rules that narrow this: \(store.narrowedBy(thing))")
										.font(.footnote).foregroundStyle(.secondary)
								}
							}
							Spacer()
							Text(store.rung(of: thing).label).foregroundStyle(.secondary)
						}
					}
					.disabled(!store.canEdit)
					.accessibilityLabel(
						"Change what \(store.selectedAgent?.name ?? "the agent") may do with \(thing.name)")
					.swipeActions {
						Button("Who may") { Task { await store.openWhoMay(thing) } }
					}
					.accessibilityAction(named: "Who may use \(thing.name)") {
						Task { await store.openWhoMay(thing) }
					}
				}
			} footer: {
				Text(
					store.canEdit
						? "Applies to sessions that start after you change it."
						: "Only a person who is an admin or owner can change this.")
			}
			if let error = store.actionError {
				Section { Text(error).foregroundStyle(.red) }
			}
			Section {
				ForEach(store.floors) { floor in Text(floor.name) }
			} header: {
				Text("Always asks, whatever the rung")
			} footer: {
				Text("These stay with a person. No rung lifts them.")
			}
		}
		.settingsListStyle()
		.refreshable { await store.load() }
		.sheet(
			isPresented: Binding(
				get: { store.whoMayThing != nil }, set: { if !$0 { store.closeWhoMay() } })
		) {
			if let thing = store.whoMayThing { WhoMaySheetView(store: store, thing: thing) }
		}
		.confirmationDialog(
			target.map { "How far \(store.selectedAgent?.name ?? "the agent") goes with \($0.name)" } ?? "Access",
			isPresented: Binding(get: { target != nil }, set: { if !$0 { target = nil } }),
			titleVisibility: .visible, presenting: target
		) { thing in
			ForEach(thing.choices, id: \.self) { rung in
				Button(rung.label) { Task { await store.set(rung, for: thing) } }
			}
		} message: { thing in
			Text(thing.choices.map { "\($0.label): \($0.line)" }.joined(separator: "\n"))
		}
	}
}
