import MaskinCore
import MaskinDesign
import SwiftUI

/// Recent gate decisions, each opening its Why page. The Nobody watching filter keeps the runs no
/// person started: routine, agent and unknown. Unknown is never shown as a person.
struct WhyListScreen: View {
	let environment: AppEnvironment
	@State private var store: WhyListStore?

	var body: some View {
		Group {
			if let store {
				WhyListContent(environment: environment, store: store)
			} else {
				ProgressView()
			}
		}
		.navigationTitle("Why did this go out")
		#if os(iOS)
			.navigationBarTitleDisplayMode(.inline)
		#endif
		.task {
			guard store == nil else { return }
			let client = environment.client
			let workspaceID = environment.workspaceId ?? ""
			let made = WhyListStore(
				remote: environment.gateRecordRemote(),
				names: {
					let actors = try? await APITriggersSource(client: client, workspaceID: workspaceID).actors()
					return ActorDirectory(actors ?? [])
				})
			store = made
			await made.load()
		}
	}
}

private struct WhyListContent: View {
	let environment: AppEnvironment
	let store: WhyListStore

	var body: some View {
		List {
			Section {
				Toggle(
					"Nobody watching",
					isOn: Binding(
						get: { store.nobodyWatching },
						set: { on in Task { await store.setNobodyWatching(on) } }))
					.frame(minHeight: MaskinSpace.touchMin)
			} footer: {
				Text("Runs started by a routine, another agent or something unknown.")
			}
			switch store.phase {
			case .idle, .loading:
				Section { ProgressView() }
			case .failed(let message):
				Section {
					Text(message).foregroundStyle(MaskinColor.ink4)
					Button("Try again") { Task { await store.load() } }
				}
			case .loaded:
				if store.items.isEmpty {
					Section {
						Text(
							store.nobodyWatching
								? L10n.tr("Nothing ran with nobody watching") : L10n.tr("No decisions recorded yet"))
							.foregroundStyle(MaskinColor.ink4)
					}
				} else {
					Section {
						ForEach(store.items) { item in
							NavigationLink {
								WhyScreen(environment: environment, entityId: item.entityId)
							} label: {
								WhyListRow(item: item, agent: store.agentName(item))
							}
						}
						if store.hasMore {
							Button("Load more") { Task { await store.loadMore() } }
								.disabled(store.isLoadingMore)
						}
					}
				}
			}
		}
	}
}

private struct WhyListRow: View {
	let item: GateRecordItem
	let agent: String

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s1) {
			Text(item.outcome.map(WhyWording.outcome) ?? WhyWording.notRecorded).maskinText(.headline)
			Text(detail).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
		}
		.accessibilityElement(children: .combine)
	}

	private var detail: String {
		var parts = [agent, WhyWording.initiator(item.initiator)]
		if item.rehearsed { parts.append(L10n.tr("Rehearsed")) }
		parts.append(WhyWording.time(item.at))
		return parts.joined(separator: " · ")
	}
}
