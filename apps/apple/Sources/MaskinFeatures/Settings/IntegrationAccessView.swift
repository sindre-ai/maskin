import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// One integration's agent access (v3 GitHub page): each agent with its level. Tap an agent to
/// choose Read, Draft (where the provider has it), Full access or No access.
struct IntegrationAccessView: View {
	@State private var store: IntegrationAccessStore
	@State private var target: IntegrationAccessStore.AgentRef?
	/// The agent whose level and per-action levels are open, on a provider that has action groups.
	@State private var groupTarget: IntegrationAccessStore.AgentRef?
	@State private var chatTarget: ChatGrant?
	let title: String
	/// Granted and requested permissions above the agent list (nil hides them).
	let scopes: IntegrationScopesStore?
	let onReconnect: (() -> Void)?

	init(
		store: IntegrationAccessStore, title: String, scopes: IntegrationScopesStore? = nil,
		onReconnect: (() -> Void)? = nil
	) {
		_store = State(initialValue: store)
		self.title = title
		self.scopes = scopes
		self.onReconnect = onReconnect
	}

	var body: some View {
		WorkspacePage(title: title) {
			if let scopes { IntegrationScopesBlock(store: scopes, providerName: title, onReconnect: onReconnect) }
			switch store.phase {
			case .loaded:
				if store.agents.isEmpty {
					PageStatus(text: L10n.tr("No agents in this workspace yet."))
				} else {
					PageGroupLabel(text: L10n.tr("Agent access"))
					PageCard(rows: store.agents.map(row))
				}
				if !store.chatGrants.isEmpty {
					PageGroupLabel(text: L10n.tr("Allowed in a chat"))
					PageCard(rows: store.chatGrants.map(chatRow))
				}
				if let error = store.actionError { FormError(error) }
				PageFootnote(
					text: store.canManage
						? L10n.tr("Applies to sessions that start after you change it.")
						: L10n.tr("Only owners and admins can change agent access."))
			case .failed(let message): PageStatus(text: message)
			default: PageStatus(text: L10n.tr("Loading agent access"))
			}
		}
		.task {
			await scopes?.load()
			await store.load()
		}
		.refreshable {
			await scopes?.load()
			await store.load()
		}
		.confirmationDialog(
			target?.name ?? L10n.tr("Agent"),
			isPresented: Binding(get: { target != nil }, set: { if !$0 { target = nil } }),
			titleVisibility: .visible, presenting: target
		) { agent in
			ForEach(AgentAccess.choices(provider: store.provider), id: \.self) { level in
				Button(level.label) { Task { await store.set(level, for: agent) } }
			}
		} message: { _ in
			// One line per level, so the choice says what it does before it is made.
			Text(
				AgentAccess.choices(provider: store.provider).reversed()
					.map { "\($0.label): \($0.effect(provider: store.provider))" }.joined(separator: "\n"))
		}
		.sheet(item: $groupTarget) { agent in
			AgentActionAccessSheet(store: store, agent: agent)
		}
		.confirmationDialog(
			chatTarget.map { L10n.tr("Remove chat access for {{name}}?", ["name": agentName($0)]) }
				?? L10n.tr("Chat access"),
			isPresented: Binding(get: { chatTarget != nil }, set: { if !$0 { chatTarget = nil } }),
			titleVisibility: .visible, presenting: chatTarget
		) { grant in
			Button("Remove", role: .destructive) { Task { await store.removeChatGrant(grant) } }
		}
	}

	/// An agent on a provider with action groups opens its level and groups together; any other
	/// provider keeps the single list of levels.
	private func open(_ agent: IntegrationAccessStore.AgentRef) {
		if store.actionGroups.isEmpty { target = agent } else { groupTarget = agent }
	}

	private func agentName(_ grant: ChatGrant) -> String {
		store.agents.first { $0.id == grant.actorId }?.name ?? L10n.tr("this agent")
	}

	private func chatRow(_ grant: ChatGrant) -> PageRowModel {
		let name = store.agents.first { $0.id == grant.actorId }?.name ?? L10n.tr("An agent")
		return PageRowModel(
			id: grant.id, title: name, subtitle: grant.detail, avatar: (name, true),
			accessory: store.busyIDs.contains(grant.id)
				? .state(PageState(L10n.tr("Removing"), .muted))
					: store.canManage ? .state(PageState(L10n.tr("Remove"), .plain)) : .none,
			action: store.canManage ? { chatTarget = grant } : nil)
	}

	private func row(_ agent: IntegrationAccessStore.AgentRef) -> PageRowModel {
		let level = store.access(for: agent.id)
		return PageRowModel(
			id: agent.id, title: agent.name,
			// When an action group differs from the level, the row says so: "Posts: Full access".
			subtitle: store.groupSummary(for: agent.id), avatar: (agent.name, true),
			accessory: .state(
				store.busyIDs.contains(agent.id)
					? PageState(L10n.tr("Saving"), .muted) : PageState(level.label, level == .none ? .muted : .active)),
			action: store.canManage ? { open(agent) } : nil)
	}
}

/// An agent's level on one integration, with a row per action group under it (LinkedIn posts,
/// Slack deletes): Same as the level, Read, Draft where the group has a draft path, Full access.
/// The web shows the same under "Per action". Saves as soon as a choice is made.
private struct AgentActionAccessSheet: View {
	let store: IntegrationAccessStore
	let agent: IntegrationAccessStore.AgentRef
	@Environment(\.dismiss) private var dismiss

	private var level: AgentAccess { store.access(for: agent.id) }

	var body: some View {
		NavigationStack {
			Form {
				Section {
					Picker("Access", selection: levelBinding) {
						ForEach(AgentAccess.choices(provider: store.provider).reversed(), id: \.self) {
							Text($0.label).tag($0)
						}
					}
				} footer: {
					Text(level.effect(provider: store.provider))
				}
				if level != .none {
					Section {
						ForEach(store.actionGroups) { group in
							Picker(group.label, selection: binding(for: group)) {
								Text("Same as \(level.label)").tag(nil as AgentAccess?)
								ForEach(group.choices.reversed(), id: \.self) { Text($0.label).tag(AgentAccess?.some($0)) }
							}
						}
					} header: {
						Text("Per action")
					} footer: {
						Text("Read: \(AgentAccess.read.groupEffect). Draft: \(AgentAccess.draft.groupEffect). Full access: \(AgentAccess.readWrite.groupEffect).")
					}
				}
				if let error = store.actionError { Section { Text(error).foregroundStyle(MaskinColor.ink3) } }
			}
			.disabled(!store.canManage)
			.navigationTitle(agent.name)
			#if os(iOS)
			.navigationBarTitleDisplayMode(.inline)
			#endif
			.toolbar {
				ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
			}
		}
	}

	private var levelBinding: Binding<AgentAccess> {
		Binding(
			get: { level },
			set: { next in Task { await store.set(next, for: agent) } })
	}

	private func binding(for group: ActionGroup) -> Binding<AgentAccess?> {
		Binding(
			get: { store.groupLevels(for: agent.id)[group.key] },
			set: { next in Task { await store.setGroup(group.key, to: next, for: agent) } })
	}
}
