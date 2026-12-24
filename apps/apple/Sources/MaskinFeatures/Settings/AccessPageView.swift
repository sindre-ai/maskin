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
	@State private var confirmResumeAll = false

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

	/// Stop and Resume. Person only: a caller who cannot edit sees the state, not the buttons.
	@ViewBuilder
	private func stopSection(_ store: AccessPageStore) -> some View {
		let agentName = store.selectedAgent?.name ?? "This agent"
		if let stop = store.workspaceStop {
			Section {
				Text("All agents are stopped. \(stop.who) stopped them on \(Self.when(stop)).")
					.fontWeight(.semibold)
				Text("They cannot write, send, spend or delete until someone presses Resume. Reading still works.")
					.font(.footnote).foregroundStyle(.secondary)
				if store.canEdit {
					Button("Resume all agents") { confirmResumeAll = true }
				}
			}
			if store.agentStop != nil {
				Section {
					Text("\(agentName) was also stopped on its own. Resume all agents first.")
						.font(.footnote).foregroundStyle(.secondary)
				}
			}
		} else {
			if let stop = store.agentStop {
				Section {
					Text("\(agentName) is stopped. \(stop.who) stopped it on \(Self.when(stop)).")
						.fontWeight(.semibold)
					Text("They cannot write, send, spend or delete until someone presses Resume. Reading still works.")
						.font(.footnote).foregroundStyle(.secondary)
					Text("Resume puts back the rungs it had before. Nothing was changed.")
						.font(.footnote).foregroundStyle(.secondary)
					if store.canResumeAgent, let agent = store.selectedAgent {
						Button("Resume \(agent.name)") { Task { await store.resume(agent: agent) } }
					}
				}
			}
			if store.canEdit {
				Section {
					if store.agentStop == nil, let agent = store.selectedAgent {
						Button("Stop \(agent.name)", role: .destructive) {
							Task { await store.stop(agent: agent) }
						}
					}
					Button("Stop all agents", role: .destructive) { Task { await store.stop(agent: nil) } }
				}
			}
		}
	}

	private static func when(_ stop: AccessStop) -> String {
		guard let date = stop.date else { return "" }
		return date.formatted(date: .abbreviated, time: .shortened)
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
					ForEach(store.agents) { agent in
						Text(store.isStopped(agent) ? "\(agent.name) (Stopped)" : agent.name).tag(agent.id)
					}
				}
			}
			stopSection(store)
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
			if !store.protections.isEmpty {
				protectionsSection(store)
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
			"Resume all agents?", isPresented: $confirmResumeAll, titleVisibility: .visible
		) {
			Button("Resume all agents") { Task { await store.resume(agent: nil) } }
			Button("Cancel", role: .cancel) {}
		} message: {
			Text(
				"Every agent goes back to the rungs it had before the Stop. Agents stopped on their own stay stopped."
			)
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

	private func protectionsSection(_ store: AccessPageStore) -> some View {
		Section {
			ForEach(store.protections) { item in
				if let words = item.words {
					Toggle(
						isOn: Binding(
							get: { item.isOn },
							set: { on in Task { await store.setProtection(item, on: on) } })
					) {
						VStack(alignment: .leading, spacing: 2) {
							Text(words.name)
							Text(words.line).font(.footnote).foregroundStyle(.secondary)
							Text(Self.status(item)).font(.footnote).foregroundStyle(.secondary)
						}
					}
					.disabled(item.locked && item.isOn)
					.accessibilityLabel("Switch \(words.name)")
				}
			}
			Button("Turn all on") { Task { await store.turnAllProtectionsOn() } }
				.disabled(store.protections.allSatisfy(\.isOn))
		} header: {
			Text("New protections")
		} footer: {
			Text("Each one starts by counting only: it stops nothing yet. Turn one on when the count looks right.")
		}
	}

	private static func status(_ item: AccessProtection) -> String {
		if item.isOn {
			return item.locked
				? "On from the start. It cannot change what runs today, so there is no switch back."
				: "On. It stops calls now."
		}
		var text = "Counting only. \(item.wouldHaveStopped30Days) calls in the last 30 days would have been stopped."
		if let date = decideByLabel(item.decideBy) { text += " Decide by \(date)." }
		return text
	}

	private static func decideByLabel(_ iso: String?) -> String? {
		guard let iso else { return nil }
		let withFraction = ISO8601DateFormatter()
		withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
		guard let date = withFraction.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else {
			return nil
		}
		return date.formatted(date: .abbreviated, time: .omitted)
	}
}
